/**
 * THE TRASH'S WRITES, for lib/workspace's trash (which owns the delete/restore acts, their authorization
 * reads, events and wakeups). Each is scoped by `ownerPredicate(actor)` — the one scope that reads past the
 * trash gate — so a subtree is only ever the actor's own rows.
 */
import type { AccessActor } from '@/lib/accounts';
import type { Queryable } from '@artifactbin/contracts/db';
import { ancestorsForMove } from './placement';
import { LIVE_ARTIFACT_SQL, ownerPredicate } from '@/lib/artifact-access';

/** The row and everything under it — a document matches only itself. */
const PLACED = 'id = $1 OR ancestor_ids @> ARRAY[$1]';
/**
 * …and the FOLLOWERS of each (lib/artifact-access leader, rule 4): deleting a leader moves its followers to the trash
 * with it, at its stamp, so restoring it brings them back together. Owned through their leader, so the owner predicate
 * takes them even when an uploader's account stored them.
 */
const SUBTREE = `(${PLACED} OR leader_id IN (SELECT st.id FROM artifacts st WHERE st.id = $1 OR st.ancestor_ids @> ARRAY[$1]))`;

/** The stamp the row `$1` was trashed with, read in the same statement that compares it. */
export const TRASH_STAMP_SQL = '(SELECT stamped.deleted_at FROM artifacts stamped WHERE stamped.id = $1)';

interface TrashedRow { id: string; format: string; ancestor_ids: string[]; newly_deleted: boolean }

/**
 * Stamp one `now()` on the live rows of `id`'s subtree, in one statement, unless `id` is already in the trash:
 * then answer the rows that its deletion stamped, `newly_deleted` false. Empty when `id` is not the actor's.
 */
export async function trashSubtree(q: Queryable, actor: AccessActor, id: string): Promise<TrashedRow[]> {
  const owner = ownerPredicate(actor);
  return (await q.query<TrashedRow>(
    `WITH target AS (
      SELECT deleted_at AS stamp FROM artifacts WHERE id=$1 AND (${owner.where('$2')})
    ), removed AS (
      UPDATE artifacts SET deleted_at=now()
      WHERE ${SUBTREE} AND ${LIVE_ARTIFACT_SQL} AND (${owner.where('$2')})
        AND EXISTS (SELECT 1 FROM target WHERE stamp IS NULL)
      RETURNING id,format,ancestor_ids
    )
    SELECT id,format,ancestor_ids,true AS newly_deleted FROM removed
    UNION ALL
    SELECT id,format,ancestor_ids,false AS newly_deleted FROM artifacts,target
    WHERE ${SUBTREE} AND (${owner.where('$2')}) AND target.stamp IS NOT NULL AND deleted_at=target.stamp`,
    [id, owner.val],
  )).rows;
}

/**
 * Clear the trash stamp on `id` and on the descendants and followers its deletion stamped, never on rows trashed by
 * another act. The stamp is compared IN SQL (`TRASH_STAMP_SQL`): a timestamptz keeps microseconds a JavaScript Date
 * would drop, so a stamp read into the app and sent back would match nothing (lib/workspace trash-restore-postgres).
 */
export async function restoreTrashedSubtree(tx: Queryable, actor: AccessActor, id: string): Promise<void> {
  const owner = ownerPredicate(actor);
  await tx.query(
    `UPDATE artifacts SET deleted_at = NULL
      WHERE (id = $1 OR ((ancestor_ids @> ARRAY[$1] OR leader_id IN (SELECT st.id FROM artifacts st WHERE st.id = $1 OR st.ancestor_ids @> ARRAY[$1])) AND deleted_at = ${TRASH_STAMP_SQL}))
        AND deleted_at IS NOT NULL AND (${owner.where('$2')}) RETURNING id`,
    [id, owner.val],
  );
}

/** File `row` (and, by the same prefix swap a move runs, everything under it) at the root. */
export async function rerootArtifact(tx: Queryable, row: { id: string; ancestor_ids: string[] }): Promise<void> {
  // The descendants FIRST, while they still carry the old prefix, so the trail invariant holds all the way down.
  const swap = ancestorsForMove(row, []);
  await tx.query(swap.sql, swap.params);
  await tx.query(`UPDATE artifacts SET ancestor_ids = '{}'::text[] WHERE id = $1`, [row.id]);
}
