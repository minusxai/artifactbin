/**
 * A PAGE'S FILE, READ IN ONE STATEMENT: what the page file door (lib/html-publication-bundle serveBundleAsset) decides
 * on, without the page's document or the file's source. The page's access columns and recorded receipts; the file's
 * access columns and its metadata at the revision asked (or recorded); and, for a private page and a signed-in reader,
 * the facts the read rule asks (lib/artifact-access READER_FACTS_SQL). Every decision is the caller's, made with the
 * access rule over these rows; both rows carry the trash gate. A door with a further rule on the page (a publishing
 * site's owner and folders, lib/user-pages) adds it to the same statement as a `PageFileScope`: no page, no row.
 */
import { LIVE_ARTIFACT_SQL, READER_FACTS_SQL, leaderAccessSql, type ArtifactRow, type ReaderFacts } from '@/lib/artifact-access';
import type { AccessActor } from '@/lib/accounts';
import { getDb } from '@/lib/platform';

/** `row`: the alias the access columns are read from; a follower's leader rides along (lib/artifact-access leader). */
const ACCESS = (row: string) => `${row}.id, ${row}.token_id, ${row}.user_id, ${row}.group_id, ${row}.visibility, ${row}.link_role, ${row}.format, ${row}.version, ${row}.leader_id, ${leaderAccessSql(row)}`;
/** The access columns of a row, as the read rule (lib/artifacts canReadArtifact) and ownership read them. */
type PageFileAccess = Pick<ArtifactRow, 'id' | 'token_id' | 'user_id' | 'group_id' | 'visibility' | 'link_role' | 'format' | 'version' | 'leader_id' | 'leader'>;
export interface PageFileRead {
  page: PageFileAccess & { receipts: unknown };
  /** The live file the dependency names (an image, file or PDF), or null. */
  file: (PageFileAccess & { meta: Record<string, unknown> }) | null;
  /** The file's metadata at `revision` when that is not its current version (artifact_versions), else null. */
  archivedMeta: Record<string, unknown> | null;
  /** The revision read: the one asked, else the page's current receipt's. */
  revision: string | null;
  facts: ReaderFacts | null;
}

/** A further rule on the page row `a`: `where`, over the common tables `with` (none named page, wanted or file), with
 * its `params` numbered from `$<first>`. */
interface PageFileScope { with: string; where: string; params: unknown[] }
type PageFileScopeAt = (first: number) => PageFileScope;

const pageFileSql = (scope?: PageFileScope) => `WITH ${scope ? `${scope.with},` : ''} page AS (
  SELECT ${ACCESS('a')}, a.meta->'htmlPublicationDependencies' AS receipts FROM artifacts a WHERE a.id = $1 AND ${LIVE_ARTIFACT_SQL}${scope ? ` AND ${scope.where}` : ''}
), wanted AS (
  SELECT COALESCE($5::text, (SELECT r->>'revision' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(page.receipts) = 'array' THEN page.receipts ELSE '[]'::jsonb END) r
    WHERE r->>'kind' = 'asset' AND r->>'id' = $4 LIMIT 1)) AS revision FROM page
)
SELECT row_to_json(page) AS page, row_to_json(file) AS file, wanted.revision,
  CASE WHEN file.version::text IS DISTINCT FROM wanted.revision THEN (SELECT v.meta FROM artifact_versions v
    WHERE v.artifact_id = $4 AND v.version::text = wanted.revision AND v.format IN ('file', 'image', 'pdf')) END AS archived_meta,
  CASE WHEN page.visibility = 'private' AND $2::text IS NOT NULL THEN ${READER_FACTS_SQL} END AS facts
FROM page CROSS JOIN wanted
LEFT JOIN LATERAL (SELECT ${ACCESS('f')}, f.meta FROM artifacts f WHERE f.id = $4 AND f.${LIVE_ARTIFACT_SQL} AND f.format IN ('file', 'image', 'pdf')) file ON true`;

/** The page `pageId` and its file `dependencyId` at `revision` (null: the page's current receipt's), for `reader`; with
 * `scope`, only a page that also meets it. */
export async function readPageFile(pageId: string, dependencyId: string, revision: string | null, reader: AccessActor, scope?: PageFileScopeAt): Promise<PageFileRead | null> {
  const parse = <T,>(value: unknown): T => (typeof value === 'string' ? JSON.parse(value) : value) as T;
  const within = scope?.(6);
  const row = (await (await getDb()).query<{ page: unknown; file: unknown; archived_meta: unknown; revision: string | null; facts: unknown }>(pageFileSql(within),
    [pageId, reader.principalGroup ? null : reader.userId ?? null, reader.email?.toLowerCase().trim() ?? '', dependencyId, revision, ...within?.params ?? []])).rows[0];
  if (!row?.page) return null;
  return { page: parse(row.page), file: parse(row.file) ?? null, archivedMeta: parse(row.archived_meta) ?? null, revision: row.revision, facts: parse(row.facts) ?? null };
}
