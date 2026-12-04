/**
 * THE TRASH — deleting an artifact stamps `deleted_at` and nothing else, and
 * that is the END of it. NOTHING IN THIS PRODUCT ERASES A ROW: there is no
 * retention, no purge and no sweep, so `deleted_at` set is a terminal state
 * that only `restoreArtifactFor` clears. The consequences are stated rather
 * than hidden — a deleted document still counts against its owner's quota
 * (lib/asset-quota, `artifactQuotaExceeded`), and erasing something for a
 * legal request is an administrative act on the database, outside the product.
 *
 * The whole design is ONE GATE and one exception to it. The gate is
 * `LIVE_ARTIFACT_SQL`, composed into the row-loading seam (lib/artifacts: the
 * `Scope` constructors and the unscoped row reads) and imported by name in the
 * few readers that do not come through it, so a trashed row is the uniform 404
 * everywhere without a single caller remembering to say so. The exception is
 * THIS MODULE, which reads past the gate through `ownerPredicate`, because the
 * trash listing and restore are the readers the rows are kept for.
 *
 * A delete acts on a SUBTREE in one statement (placement is `ancestor_ids`), and restore reverses
 * the ACT rather than the containment: one delete stamps one `now()`, and restore takes back only
 * the rows carrying that stamp. The queries below state the rest.
 */
import { trackEvent } from '@/lib/analytics';
import { artifactQuery } from '@/lib/artifacts/table';
import { LIVE_ARTIFACT_SQL, ownerPredicate } from '@/lib/artifact-access';
import type { AccessActor } from '@/lib/accounts';
import { getDb, actorSubject, emit } from '@/lib/platform';
import { FollowsLeader, TRASH_STAMP_SQL, rerootArtifact, restoreTrashedSubtree, servableDocument, trashSubtree } from '@/lib/artifacts';
import { notifyParent, parentOf } from '@/lib/artifacts';
import { endQueryApprovals } from '@/lib/query-approvals';
import { dropKeptReads } from '@/lib/query-results';

/**
 * The pre-read that authorizes a delete or a restore BEFORE an idempotency
 * receipt is claimed — the third reader these trashed rows are kept for.
 *
 * It reads past `LIVE_ARTIFACT_SQL` for the same reason the trash listing does:
 * the state an authorization check sees flips as the operation runs (delete
 * makes the row trashed, restore makes it live), so a check that only saw live
 * rows would refuse exactly the retry it exists to let through. Ownership, not
 * liveness, is the question; null means unknown or foreign.
 */
export async function ownedArtifactState(actor: AccessActor, id: string): Promise<{ deleted: boolean } | null> {
  const db = await getDb();
  const scope = ownerPredicate(actor);
  const found = await db.query<{ deleted_at: string | null }>(
    `SELECT deleted_at FROM artifacts WHERE id = $1 AND (${scope.where('$2')})`,
    [id, scope.val],
  );
  const row = found.rows[0];
  return row ? { deleted: row.deleted_at !== null } : null;
}

/**
 * `SET deleted_at = now()` on the row — and, for a folder, over its whole
 * subtree in ONE statement, which is what makes deleting a folder full of
 * documents an ordinary write rather than a refusal to be forced past.
 *
 * The owner predicate is in the same WHERE as the containment, so the subtree
 * this takes is only ever the caller's own; null means the NAMED row is unknown or foreign. Repeating an owned delete
 * returns its still-deleted identities without stamping another deletion.
 */
export async function trashArtifactFor(actor: AccessActor, id: string): Promise<string[] | null> {
  const db = await getDb();
  // A page's approved queries end with its deletion, in the same act: restoring it brings none back (lib/query-approvals).
  const rows = await db.transaction(async (tx) => {
    const trashed = await trashSubtree(tx, actor, id);
    const pages = trashed.filter((row) => row.newly_deleted && row.format === 'html').map((row) => row.id);
    if (pages.length) await endQueryApprovals(tx, actor, pages, 'deleted');
    // A deleted live dataset's kept reads go with it (lib/query-results); restoring it reads them afresh.
    await dropKeptReads(tx, trashed.filter((row) => row.newly_deleted && row.format === 'dataset').map((row) => row.id));
    return trashed;
  });
  const named = rows.find((row) => row.id === id);
  if (!named) return null;
  /*
   * `deleted`, said HERE, because this is the only delete there is. The count
   * is what the statement above actually took, so a folder's sentence says how
   * much went with it and a document's says nothing went. trackEvent writes
   * only the canonical event and isolates telemetry failure from this delete.
   *
   * Fire-and-forget, and never inside a transaction (PGLite deadlock).
   */
  if(named.newly_deleted){
    void trackEvent('delete', id, { userId: actor.userId, format: named.format, subtree: rows.length - 1 });
    await notifyParent(parentOf(named));
  }
  return rows.map(row=>row.id);
}

/**
 * `SET deleted_at = NULL` over the act this row was trashed in (see the header
 * for why the stamp and not the containment), re-rooting the row when the
 * parent it names is not there to go back to.
 *
 * Answers the row's placement AFTER the restore, so a caller can say where it
 * landed; null when the id is unknown, foreign, or not in the trash. A document
 * it would bring back in a stored shape the current code no longer serves
 * refuses the whole restore (UnservableDocument, lib/artifacts/servable): it
 * would come back live and unreadable.
 */
export async function restoreArtifactFor(actor: AccessActor, id: string): Promise<{ id: string; ancestor_ids: string[] } | null> {
  const db = await getDb();
  const scope = ownerPredicate(actor);
  const placement = await db.transaction(async (tx) => {
    const found = await tx.query<{ ancestor_ids: string[]; deleted_at: string; leader_id: string | null; leader_trashed: boolean; leader_title: string | null }>(
      `SELECT a.ancestor_ids, a.deleted_at, a.leader_id, l.deleted_at IS NOT NULL AS leader_trashed, l.title AS leader_title FROM artifacts a
        LEFT JOIN artifacts l ON l.id = a.leader_id
        WHERE a.id = $1 AND a.deleted_at IS NOT NULL AND EXISTS (SELECT 1 FROM artifacts artifacts WHERE artifacts.id = a.id AND (${scope.where('$2')}))`,
      [id, scope.val],
    );
    const row = found.rows[0];
    if (!row) return null;
    // A follower comes back with its leader, never alone into a trash its access still lives in (rule 4).
    if (row.leader_id && row.leader_trashed) throw new FollowsLeader({ id: row.leader_id, title: row.leader_title });
    const documents = await artifactQuery<{ format: string; version: number; meta: unknown; source: string | null; document: unknown }>(tx,
      `SELECT format, version, meta, source, document FROM artifacts
        WHERE (id = $1 OR ((ancestor_ids @> ARRAY[$1] OR leader_id IN (SELECT st.id FROM artifacts st WHERE st.id = $1 OR st.ancestor_ids @> ARRAY[$1])) AND deleted_at = ${TRASH_STAMP_SQL}))
          AND format = 'html' AND deleted_at IS NOT NULL AND (${scope.where('$2')})`,
      [id, scope.val],
    );
    documents.rows.forEach((document) => servableDocument(document));
    // A deleted owning group cannot be resurrected by trash restore (its liveness, read at decision time).
    const groups=(await tx.query<{group_id:string}>('SELECT DISTINCT group_id FROM artifacts WHERE (id=$1 OR ancestor_ids @> ARRAY[$1]) AND group_id IS NOT NULL ORDER BY group_id',[id])).rows;
    for(const group of groups)if(!(await tx.query('SELECT id FROM groups WHERE id=$1 AND deleted_at IS NULL',[group.group_id])).rows.length)return null;
    await restoreTrashedSubtree(tx, actor, id);
    const trail = row.ancestor_ids ?? [];
    if (!trail.length) return trail;
    // A trail is only a placement while every id in it is still there to hold
    // it: an ancestor still in the trash makes this row's address a chain of
    // nothing, so it comes back at the root.
    const live = await tx.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM artifacts WHERE id = ANY($1::text[]) AND ${LIVE_ARTIFACT_SQL}`,
      [trail],
    );
    if ((live.rows[0]?.n ?? 0) === trail.length) return trail;
    await rerootArtifact(tx, { id, ancestor_ids: trail });
    return [] as string[];
  });
  if (!placement) return null;
  await notifyParent(placement.length ? placement[placement.length - 1] : null);
  // Where it LANDED, which is the one thing a restore can surprise someone
  // with: a row whose folder is still in the trash comes back at the root.
  void emit(actorSubject(actor), 'restored', { kind: 'artifact', id }, { landed_at_root: placement.length === 0 });
  return { id, ancestor_ids: placement };
}

/** One row of the owner's trash. */
interface TrashEntry {
  id: string;
  title: string | null;
  format: string;
  version: number;
  deleted_at: string;
  /** Its followers in the trash with it (lib/artifact-access leader): they come back when it does. */
  followers: number;
}

/** The owner's trash, newest first — what the trash page lists. */
export async function listTrashFor(actor: AccessActor): Promise<TrashEntry[]> {
  const db = await getDb();
  const scope = ownerPredicate(actor);
  // A follower trashed with its leader is listed under it (`followers`), never beside it: restoring the leader brings
  // it back. One trashed alone (its leader live) is listed on its own.
  const r = await db.query<TrashEntry>(
    `SELECT id, title, format, version, deleted_at,
            (SELECT count(*)::int FROM artifacts f WHERE f.leader_id = artifacts.id AND f.deleted_at = artifacts.deleted_at) AS followers
       FROM artifacts
      WHERE deleted_at IS NOT NULL AND (${scope.where('$1')})
        AND NOT EXISTS (SELECT 1 FROM artifacts l WHERE l.id = artifacts.leader_id AND l.deleted_at IS NOT NULL)
      ORDER BY deleted_at DESC, updated_at DESC LIMIT 200`,
    [scope.val],
  );
  return r.rows;
}
