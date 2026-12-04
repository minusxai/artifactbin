/**
 * FOLLOWS FOR WORK PUBLISHED BEFORE IT (operator migrations; lib/artifact-access leader). Two steps, in this order,
 * each one row (or one page) per transaction, dry by default, each applied change recorded in
 * `page_file_follow_migrations`, and idempotent (a recorded or already-satisfied row is skipped):
 *
 *  1. SPLIT (`applyPageFileSplit`, planned by lib/publish `splitSharedPageFiles`): a file named by the CURRENT receipts
 *     of more than one live page, or stored under another owner than a page naming it (a fork's image, before forks
 *     copied every file), gets a copy per page that is not its keeper: a new row naming the same stored object (no
 *     put), the page's private follower, and the page's head is re-pointed at its copies (a new version; archived
 *     versions keep their receipts).
 *  2. FOLLOW (`followPageFile`): a file named by exactly one live page's current receipts, stored under that page's
 *     own owner, follows that page. Its own settings are kept (rule 0), so stopping following restores today's access
 *     exactly; that is also the rollback (`leader_id = NULL` for the recorded rows). A file named only by archived
 *     versions or trashed pages, a shared or cross-owner file, a dataset, or a row with followers stays standalone.
 *
 * The receipt map is built in ONE pass over the live pages' current receipts (`meta.htmlPublicationDependencies`):
 * never a scan of page sources, never a count per file.
 */
import type { Queryable } from '@artifactbin/contracts/db';
import { LEADER_ACCESS_SQL, writerFor, type ArtifactRow } from '@/lib/artifact-access';
import { getDb } from '@/lib/platform';
import { createArtifact, lockPageForMaintenance } from './store';
import { notifyArtifactSql } from './table';

const RECEIPTS = `jsonb_array_elements(CASE WHEN jsonb_typeof(p.meta->'htmlPublicationDependencies')='array' THEN p.meta->'htmlPublicationDependencies' ELSE '[]'::jsonb END) r`;

/** A file a live page's current receipts name, with every live page that names it (oldest first). */
export interface PageFile { file_id: string; pages: string[] }

/** Every file the live pages' current receipts name as an asset: one statement over the receipts, none over sources. */
export async function pageFiles(q?: Queryable): Promise<PageFile[]> {
  const db = q ?? await getDb();
  return (await db.query<PageFile>(
    `SELECT r->>'id' AS file_id, array_agg(DISTINCT p.id ORDER BY p.id) AS pages
       FROM artifacts p, ${RECEIPTS}
      WHERE p.format = 'html' AND p.deleted_at IS NULL AND r->>'kind' = 'asset' AND r->>'id' IS NOT NULL
      GROUP BY r->>'id' ORDER BY r->>'id'`)).rows;
}

export type PageFileFollow = 'would_follow' | 'followed' | 'already_follows' | 'skipped_shared' | 'skipped_cross_owner'
  | 'skipped_not_a_file' | 'skipped_has_followers' | 'skipped_gone' | 'skipped_page_follows' | 'skipped_page_changed';

/** Step 2 for one file of `pageFiles`: follow its one live page when every rule holds (see the header). */
export async function followPageFile(file: PageFile, { apply }: { apply: boolean }): Promise<PageFileFollow> {
  if (file.pages.length !== 1) return 'skipped_shared';
  const pageId = file.pages[0]!;
  return (await getDb()).transaction(async (tx) => {
    // Both rows in the one order (lib/artifact-access locks), as the writer of leader_id takes them (./follows).
    const rows = (await tx.query<Pick<ArtifactRow, 'id' | 'format' | 'user_id' | 'group_id' | 'leader_id' | 'deleted_at'> & { meta: Record<string, unknown> }>(
      'SELECT id, format, user_id, group_id, leader_id, deleted_at, meta FROM artifacts WHERE id = ANY($1::text[]) ORDER BY id COLLATE "C" FOR UPDATE', [[file.file_id, pageId]])).rows;
    const row = rows.find((candidate) => candidate.id === file.file_id), page = rows.find((candidate) => candidate.id === pageId);
    if (!row || !page || row.deleted_at || page.deleted_at || page.format !== 'html') return 'skipped_gone';
    if (row.leader_id === pageId) return 'already_follows';
    if (row.leader_id) return 'skipped_shared';
    if (page.leader_id) return 'skipped_page_follows';
    if (!['image', 'pdf', 'file'].includes(row.format)) return 'skipped_not_a_file';
    if ((row.user_id ?? null) !== (page.group_id ? row.user_id ?? null : page.user_id ?? null) || (row.group_id ?? null) !== (page.group_id ?? null)) return 'skipped_cross_owner';
    // The page still names it now (a receipt read under its lock), and nothing follows the file.
    const receipts = (page.meta.htmlPublicationDependencies ?? []) as Array<{ kind?: string; id?: string }>;
    if (!Array.isArray(receipts) || !receipts.some((receipt) => receipt.kind === 'asset' && receipt.id === file.file_id)) return 'skipped_page_changed';
    if ((await tx.query('SELECT 1 FROM artifacts WHERE leader_id = $1 LIMIT 1', [file.file_id])).rows.length) return 'skipped_has_followers';
    if (!apply) return 'would_follow';
    await tx.query('UPDATE artifacts SET leader_id = $2, sharing_revision = sharing_revision + 1 WHERE id = $1', [file.file_id, pageId]);
    await tx.query(`SELECT ${notifyArtifactSql('id', 'edit_id')} FROM artifacts WHERE id = $1`, [file.file_id]);
    await tx.query("INSERT INTO page_file_follow_migrations (page_id, file_id, kind) VALUES ($1, $2, 'followed') ON CONFLICT DO NOTHING", [pageId, file.file_id]);
    return 'followed';
  });
}

/** One copy a split makes: the reserved id, the file and revision it replaces, and the row it is stored as. */
export interface SplitCopy { id: string; from: { id: string; revision: string }; format: ArtifactRow['format']; title: string; meta: Record<string, unknown> }
export type PageFileSplit = 'split' | 'skipped_page_changed' | 'skipped_page_follows' | 'skipped_live_regions';

/**
 * Step 1 for one page, planned by lib/publish: in ONE transaction, the page held as a maintenance write at the version
 * the plan read, its copies created as its private followers (under its owner, the reserved ids), and its head
 * re-pointed at them (`source`, `receipts`) as a new version. Recorded per copied file.
 */
export async function applyPageFileSplit(pageId: string, plan: { version: number; source: string; receipts: unknown[]; copies: SplitCopy[] }): Promise<PageFileSplit> {
  return (await getDb()).transaction(async (tx) => {
    const write = await lockPageForMaintenance(tx, pageId);
    if (!write || write.current.version !== plan.version || write.current.format !== 'html') return 'skipped_page_changed';
    if (write.current.leader_id) return 'skipped_page_follows';
    // Live text regions hold state the head does not: such a page is left for its owner's next save (never rewritten here).
    if ((await tx.query("SELECT 1 FROM region_states WHERE artifact_id = $1 AND region_id NOT LIKE 'cell:%' LIMIT 1", [pageId])).rows.length) return 'skipped_live_regions';
    const owner = writerFor(write.current);
    for (const copy of plan.copies) {
      await createArtifact(owner.tokenId, owner.userId, { format: copy.format, source: null, meta: { ...copy.meta }, title: copy.title, description: null },
        { tx, reservedId: copy.id, leader: { id: pageId, may: 'door' } });
      await tx.query("INSERT INTO page_file_follow_migrations (page_id, file_id, kind, copy_id) VALUES ($1, $2, 'split', $3) ON CONFLICT DO NOTHING", [pageId, copy.from.id, copy.id]);
    }
    await write.republish(plan.source, plan.receipts);
    return 'split';
  });
}

/** The page rows a split reads to plan: live html pages, their owner, version, source and receipts. */
export async function pagesForSplit(ids: readonly string[]): Promise<Array<ArtifactRow>> {
  if (!ids.length) return [];
  return (await (await getDb()).query<ArtifactRow>(`SELECT *, ${LEADER_ACCESS_SQL} FROM artifacts WHERE id = ANY($1::text[]) AND format = 'html' AND deleted_at IS NULL ORDER BY created_at, id`, [[...ids]])).rows;
}
