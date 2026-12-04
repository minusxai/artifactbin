/**
 * FOLLOWS, WRITTEN: the one module that sets `artifacts.leader_id` on an existing row, and the seam every creation of
 * a follower goes through. The rule itself (a follower's access is its leader's) is lib/artifact-access `accessOf` and
 * the scopes; this module keeps the shape it relies on:
 *
 *  - ONE leader (rule 1): following another leader moves the row, it never adds one.
 *  - FLAT (rule 2): a leader follows nothing and a follower leads nothing. Refused: following itself, following a row
 *    that follows something (`leader_follows`).
 *  - RE-POINT (rule 3): when a row with followers starts following, its followers move to the new leader in the same
 *    transaction, so no chain ever forms. A creation naming a follower as its leader follows that follower's leader.
 *  - OWN SETTINGS KEPT (rule 5): nothing here touches a row's own owner, visibility, link role or shares; stopping
 *    following (`leaderId` null) makes them decide again. Following and unfollowing need the actor to own the row both
 *    through its leader and by its own stored columns, so a change of leader never hands a row to another account.
 *
 * Enforced here under row locks, not by a trigger (a "has no followers" check races under READ COMMITTED): every row
 * whose `leader_id` a statement here reads or writes is locked FOR UPDATE first, in one statement ordered
 * `id COLLATE "C"` (lib/artifact-access lock order), and a creation holds its leader FOR SHARE until it commits, so
 * the leader cannot start following meanwhile (and a re-point that waited for it sees the new row).
 * `__tests__/follows-race-postgres.test.ts` runs the races on two connections.
 */
import type { Queryable } from '@artifactbin/contracts/db';
import type { AccessActor } from '@/lib/accounts';
import { editorScope, ownerPredicate, replaceNamedShares, storedOwnerPredicate } from '@/lib/artifact-access';
import { getDb, retryOnConflict } from '@/lib/platform';
import { notifyArtifactSql } from './table';

export type FollowRefusal = 'not_found' | 'self' | 'leader_follows' | 'owners_differ';
/** A follow or unfollow this actor may not make; `not_found` is the uniform 404 (no existence oracle). */
export class FollowRefused extends Error {
  constructor(readonly code: FollowRefusal) { super(`follow refused: ${code}`); }
}

interface Locked { id: string; leader_id: string | null; owned: boolean; stored_owned: boolean }

/**
 * `followerId` follows `leaderId`, or stops following (`null`). Answers the ids whose access changed (the row and the
 * followers it re-pointed): their sharing revision moved and their streams were woken, so a live reader re-decides.
 */
export async function setLeader(actor: AccessActor, followerId: string, leaderId: string | null): Promise<{ changed: string[] }> {
  const db = await getDb();
  // Rows outside the one order (a re-point's followers) can meet another writer's: a deadlock retries the whole write.
  return retryOnConflict(() => db.transaction(async (tx) => {
    const owner = ownerPredicate(actor), stored = storedOwnerPredicate(actor);
    const ids = [...new Set([followerId, ...(leaderId ? [leaderId] : [])])];
    // The follower, the leader and the follower's own followers (rule 3), locked in one statement, in the one order.
    const rows = (await tx.query<Locked>(
      `SELECT id, leader_id, (${owner.where('$3')}) AS owned, (${stored.where('$4')}) AS stored_owned FROM artifacts
        WHERE (id = ANY($1::text[]) OR leader_id = $2) AND deleted_at IS NULL ORDER BY id COLLATE "C" FOR UPDATE`,
      [ids, followerId, owner.val, stored.val])).rows;
    const follower = rows.find((row) => row.id === followerId);
    if (!follower?.owned) throw new FollowRefused('not_found');
    if (!follower.stored_owned) throw new FollowRefused('owners_differ');
    if (leaderId === null) {
      if (follower.leader_id === null) return { changed: [] };
      return { changed: await moveTo(tx, [followerId], null) };
    }
    if (leaderId === followerId) throw new FollowRefused('self');
    const leader = rows.find((row) => row.id === leaderId);
    if (!leader?.owned) throw new FollowRefused('not_found');
    if (leader.leader_id !== null) throw new FollowRefused('leader_follows');
    if (follower.leader_id === leaderId) return { changed: [] };
    // Rule 3: its followers move with it, in this transaction. Asked in a statement of its own, after the locks: a
    // follower created or attached while this transaction waited for them committed first and is seen here.
    const followers = (await tx.query<{ id: string }>('SELECT id FROM artifacts WHERE leader_id = $1 ORDER BY id COLLATE "C" FOR UPDATE', [followerId])).rows.map((row) => row.id);
    return { changed: await moveTo(tx, [followerId, ...followers], leaderId) };
  }));
}

/** Point `ids` at `leaderId` (null: follow nothing), move their sharing revision and wake their readers. */
async function moveTo(tx: Queryable, ids: string[], leaderId: string | null): Promise<string[]> {
  await tx.query('UPDATE artifacts SET leader_id = $2, sharing_revision = sharing_revision + 1 WHERE id = ANY($1::text[])', [ids, leaderId]);
  await tx.query(`SELECT ${notifyArtifactSql('id', 'edit_id')} FROM artifacts WHERE id = ANY($1::text[])`, [ids]);
  return ids;
}

/** The owner a follower is created under: its leader's (the columns the new row stores as its own). */
export interface CreationLeader { id: string; token_id: string | null; user_id: string | null; group_id: string | null }

/**
 * THE CREATION SEAM: the leader a new row will follow, held FOR SHARE until the creating transaction commits. Rule 3
 * at creation: naming a follower gives its leader. `may`: `'edit'` — the actor must edit the leader (`POST
 * /api/artifacts` with `leader_id`, a page's bundle files); `'door'` — the creating door already decided (a dataset
 * file upload by someone its rules let write rows), so only the leader's existence is asked here.
 */
export async function leaderForCreation(tx: Queryable, actor: AccessActor, leaderId: string, may: 'edit' | 'door'): Promise<CreationLeader> {
  const scope = editorScope(actor);
  const named = (await tx.query<CreationLeader & { leader_id: string | null }>(
    `SELECT id, token_id, user_id, group_id, leader_id FROM artifacts WHERE id = $1 AND deleted_at IS NULL${may === 'edit' ? ` AND ${scope.where('$2')}` : ' AND $2::text IS NOT NULL'} FOR SHARE`,
    [leaderId, may === 'edit' ? scope.val : ''])).rows[0];
  if (!named) throw new FollowRefused('not_found');
  if (named.leader_id === null) return { id: named.id, token_id: named.token_id, user_id: named.user_id, group_id: named.group_id ?? null };
  // Its leader leads (flat): held FOR SHARE as well, so it cannot start following before this creation commits.
  const leader = (await tx.query<CreationLeader & { leader_id: string | null }>(
    'SELECT id, token_id, user_id, group_id, leader_id FROM artifacts WHERE id = $1 AND deleted_at IS NULL FOR SHARE', [named.leader_id])).rows[0];
  if (!leader || leader.leader_id !== null) throw new FollowRefused('not_found');
  return { id: leader.id, token_id: leader.token_id, user_id: leader.user_id, group_id: leader.group_id ?? null };
}

/** A leader's live followers, oldest first: what its access panel and delete warning list. */
export async function followersOf(leaderId: string, q?: Queryable): Promise<Array<{ id: string; title: string | null; format: string }>> {
  const db = q ?? await getDb();
  return (await db.query<{ id: string; title: string | null; format: string }>(
    'SELECT id, title, format FROM artifacts WHERE leader_id = $1 AND deleted_at IS NULL ORDER BY created_at, id', [leaderId])).rows;
}

/**
 * A change of WHO REACHES a follower (its visibility, link role, named or group shares) is refused while it follows:
 * those settings are superseded by its leader's, and changing them would change nothing anyone sees. A dataset's own
 * write ACL and policy stay its own and are not refused. The leader is named, so the caller can change it instead or
 * stop following first.
 */
export class FollowsLeader extends Error {
  constructor(readonly leader: { id: string; title: string | null }) { super('artifact_follows_leader'); }
}
/**
 * The refusal's body: the machine code (`artifact_follows_leader`) and the leader for code; for a person, one plain
 * sentence (`message`, also `hint`), which a page may show as it is: no route, no JSON. `act`: what was refused.
 */
export const followsLeaderBody = (leader: { id: string; title: string | null }, act: 'sharing' | 'restore' = 'sharing') => {
  const name = leader.title?.trim() || 'another page';
  const message = act === 'restore'
    ? `This follows ${name}, which is in the trash: restore ${name} and this comes back with it.`
    : `This follows ${name}: its access is that page's. Stop following to set its own.`;
  return { error: 'artifact_follows_leader', leader, message, hint: message };
};
/** Throw `FollowsLeader` when `row` follows a leader: called by every audience writer, under its row lock. */
export function refuseAudienceChangeWhileFollowing(row: { leader_id: string | null; leader?: { id: string; title: string | null } | null }): void {
  if (row.leader_id) throw new FollowsLeader({ id: row.leader_id, title: row.leader?.title ?? null });
}

/**
 * A NEW PAGE'S OWN FILES become its followers, in the page's creating transaction: the files (and datasets) its bundle
 * wrote for it before the page row existed. Only rows that are live, follow and lead nothing, and are stored under the
 * page's own owner are taken; each is made private by its own settings (rule 5: its named and group shares, copies of
 * the page's at publish, are dropped). Anything else stays as it was (standalone), so a mismatch never widens access.
 */
export async function adoptFollowers(tx: Queryable, leader: Pick<CreationLeader, 'id' | 'user_id' | 'group_id'>, ids: readonly string[]): Promise<string[]> {
  const wanted = [...new Set(ids)].filter((id) => id !== leader.id);
  if (!wanted.length) return [];
  const taken = (await tx.query<{ id: string }>(
    `SELECT a.id FROM artifacts a WHERE a.id = ANY($1::text[]) AND a.deleted_at IS NULL AND a.leader_id IS NULL
       AND a.user_id IS NOT DISTINCT FROM $2::text AND a.group_id IS NOT DISTINCT FROM $3::text
       AND NOT EXISTS (SELECT 1 FROM artifacts f WHERE f.leader_id = a.id)
     ORDER BY a.id COLLATE "C" FOR UPDATE`, [wanted, leader.group_id ? null : leader.user_id, leader.group_id])).rows.map((row) => row.id);
  if (!taken.length) return [];
  for (const id of taken) await replaceNamedShares(tx, id, []);
  await tx.query('DELETE FROM artifact_group_shares WHERE artifact_id = ANY($1::text[])', [taken]);
  await tx.query(`UPDATE artifacts SET leader_id = $2, visibility = 'private', link_role = NULL, sharing_revision = sharing_revision + 1 WHERE id = ANY($1::text[])`, [taken, leader.id]);
  await tx.query(`SELECT ${notifyArtifactSql('id', 'edit_id')} FROM artifacts WHERE id = ANY($1::text[])`, [taken]);
  return taken;
}
