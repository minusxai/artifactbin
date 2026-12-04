/**
 * THE CURRENT PAGE: what every read of an HTML page serves (its raw document and the frame's own re-fetch, the app page,
 * the API GETs, agents' region reads, the title): the saved source with each region's unsaved live text composed in
 * by the same pure compaction a save runs (./regions composeLiveRegions), and a doc's name following its heading as a
 * save would name it (./doc-title). Nothing is committed: versions are checkpoints in history, the live state is the
 * document. Whoever may read the page reads its current page; access is the caller's, decided before this is asked.
 *
 *  - `live` is the page's live revision (./regions liveRevisionOf): (version, live) orders every state a reader can be
 *    served, so the frame's version checks (lib/html-runtime/live-morph) and the stream's pings hold for live text.
 *  - `unsavedIds`: the ids the composition gave blocks typed since the last save. They are provisional (the next save
 *    may give them to other blocks), so they are never offered as comment anchors (lib/html-runtime assembly).
 *  - Composing is Yjs to HTML for the dirty regions only, at most FOLD_EVERY logged updates per region past its folded
 *    state (lib/region-sessions), and cached per page by its version, edit, title and each dirty region's sequence: readers
 *    following typing share one composition per live revision.
 */
import { getDb, type Queryable } from '../platform';
import { LEADER_ACCESS_SQL, LIVE_ARTIFACT_SQL, type ArtifactRow } from '@/lib/artifact-access';
import { composeLiveRegions, liveRevisionOf, revisionOf, type LiveRevision } from './regions';
import { artifactQuery } from './document';
import { ARTIFACT_HEADER_COLUMNS, type ArtifactHeader } from './rows';
import { docTitleAfterSave } from './doc-title';

export type PageRow = Pick<ArtifactRow, 'id' | 'format' | 'version' | 'edit_id' | 'source' | 'title' | 'meta'>;

export interface CurrentPage<R extends PageRow> {
  /** The row as it reads now: its source and title with the live text composed in (the row itself when nothing is unsaved). */
  row: R;
  live: number;
  /** True when some region's unsaved text is composed in. */
  composed: boolean;
  unsavedIds: ReadonlySet<string>;
}

interface Composed { source: string; title: string | null; unsavedIds: ReadonlySet<string> }
const NONE: ReadonlySet<string> = new Set();

/** Least recently used first; bounded by entries and by the characters held. */
const MAX_ENTRIES = 64;
const MAX_CHARS = 16_000_000;
const cache = new Map<string, Composed>();
let held = 0;
/** A rename (metadata, no new version) changes whether the name follows the heading: the title is in the key. */
const keyOf = (row: PageRow, revision: LiveRevision) => `${row.id}\u0000${row.version}\u0000${row.edit_id}\u0000${row.title ?? ''}\u0000${revision.dirty.map((region) => `${region.regionId}@${region.seq}`).join(',')}`;
function remember(key: string, value: Composed): void {
  const previous = cache.get(key);
  if (previous) { held -= previous.source.length; cache.delete(key); }
  cache.set(key, value);
  held += value.source.length;
  while (cache.size > MAX_ENTRIES || held > MAX_CHARS) {
    const [oldest, entry] = cache.entries().next().value!;
    cache.delete(oldest);
    held -= entry.source.length;
  }
}
function recall(key: string): Composed | undefined {
  const hit = cache.get(key);
  if (hit) { cache.delete(key); cache.set(key, hit); }
  return hit;
}

/** The region rows' sequences, as one column of the row's own read (no statement of its own). */
const LIVE_REGIONS_SQL = `(SELECT COALESCE(json_agg(json_build_object('region_id', r.region_id, 'last_seq', r.last_seq, 'dirty', r.dirty_since IS NOT NULL) ORDER BY r.region_id), '[]'::json)
  FROM region_states r WHERE r.artifact_id = artifacts.id AND r.region_id NOT LIKE 'cell:%')`;

/**
 * A PAGE VIEW'S ONE ROW READ: the live artifact row (as getArtifactById reads it) with its live revision in the same
 * statement, for `currentPage(row, { revision })`, so serving the current page costs a view no statement of its own.
 */
interface PageOwner { handle: string | null; canPublish: boolean }
export interface PageRead { row: ArtifactRow; revision: LiveRevision; personalOwner?: PageOwner | null }
export async function readPageRow(id: string, { includePersonalOwner = false } = {}): Promise<PageRead | null> {
  const owner = includePersonalOwner ? `, (
    SELECT json_build_object('handle', username, 'canPublish', kind = 'account' AND merged_into_user_id IS NULL)
    FROM users WHERE users.id = CASE WHEN artifacts.leader_id IS NULL THEN artifacts.user_id ELSE (SELECT l.user_id FROM artifacts l WHERE l.id = artifacts.leader_id) END
  ) AS af_personal_owner` : '';
  const found = (await artifactQuery<ArtifactRow & { af_live_regions: unknown; af_personal_owner?: PageOwner | null }>(await getDb(),
    `SELECT artifacts.*, ${LEADER_ACCESS_SQL}, ${LIVE_REGIONS_SQL} AS af_live_regions${owner} FROM artifacts WHERE id = $1 AND ${LIVE_ARTIFACT_SQL}`, [id])).rows[0];
  if (!found) return null;
  const { af_live_regions: regions, af_personal_owner: personalOwner, ...row } = found;
  return { row: row as ArtifactRow, revision: storedRevision(regions), ...(includePersonalOwner ? { personalOwner } : {}) };
}

/** One metadata-only snapshot for admission, validators and cached frames. */
export async function readPageHeader(id: string): Promise<{ row: ArtifactHeader; live: number } | null> {
  const columns = `${ARTIFACT_HEADER_COLUMNS.join(', ')}, ${LEADER_ACCESS_SQL}`;
  const found = (await (await getDb()).query<ArtifactHeader & { af_live_regions: unknown }>(
    `SELECT ${columns}, CASE WHEN format = 'html' THEN ${LIVE_REGIONS_SQL} END AS af_live_regions FROM artifacts WHERE id = $1 AND ${LIVE_ARTIFACT_SQL}`, [id])).rows[0];
  if (!found) return null;
  const { af_live_regions: regions, ...row } = found;
  return { row, live: storedRevision(regions).live };
}

function storedRevision(regions: unknown): LiveRevision {
  const parsed = (typeof regions === 'string' ? JSON.parse(regions) : regions) as { region_id: string; last_seq: number; dirty: boolean }[] | null;
  return revisionOf(parsed ?? []);
}

/** The header without its metadata body: the identity and access columns, and a digest standing for `meta`. */
export type ArtifactIdentity = Omit<ArtifactHeader, 'meta'> & { meta_digest: string };
const IDENTITY_SELECT = ARTIFACT_HEADER_COLUMNS.filter((column) => column !== 'meta').join(', ') + `, md5(meta::text) AS meta_digest, ${LEADER_ACCESS_SQL}`;

/** A cached shell admits the identity and keys the render by its live revision from the same snapshot. */
export async function readPageIdentity(id: string): Promise<{ row: ArtifactIdentity; live: number } | null> {
  const found = (await (await getDb()).query<ArtifactIdentity & { af_live_regions: unknown }>(
    `SELECT ${IDENTITY_SELECT}, ${LIVE_REGIONS_SQL} AS af_live_regions FROM artifacts WHERE id = $1 AND ${LIVE_ARTIFACT_SQL}`, [id])).rows[0];
  if (!found) return null;
  const { af_live_regions: regions, ...row } = found;
  return { row, live: storedRevision(regions).live };
}

/**
 * The current page of a row read at its head (never an archived version: those are history, served as stored).
 * `revision`: the live revision read with the row (readPageRow), so it is not read again.
 */
export async function currentPage<R extends PageRow>(row: R, options: { q?: Queryable; revision?: LiveRevision } = {}): Promise<CurrentPage<R>> {
  if (row.format !== 'html') return { row, live: 0, composed: false, unsavedIds: NONE };
  const db = options.q ?? await getDb();
  const revision = options.revision ?? await liveRevisionOf(db, row.id);
  if (!revision.dirty.length) return { row, live: revision.live, composed: false, unsavedIds: NONE };
  let key = keyOf(row, revision);
  let hit = recall(key), live = revision.live;
  if (!hit) {
    const composition = await composeLiveRegions(db, row);
    if (!composition) return { row, live: revision.live, composed: false, unsavedIds: NONE };
    // Keyed by what was composed: an update landing between the two reads is in it.
    key = keyOf(row, composition.revision);
    live = composition.revision.live;
    const before = new Set(composition.base.allocatedIds);
    const named = docTitleAfterSave(row, composition.html);
    hit = { source: named?.html ?? composition.html, title: named?.title ?? row.title, unsavedIds: new Set(composition.ledger.allocatedIds.filter((id) => !before.has(id))) };
    remember(key, hit);
  }
  return { row: { ...row, source: hit.source, title: hit.title }, live, composed: true, unsavedIds: hit.unsavedIds };
}
