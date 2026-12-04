import {groupQuota,mailGroupChanges,recordGroupMutation,GroupError,actingRoleOn,actorGroupRole,groupPublicationRole,subtreeMemberIds} from '../groups';
import { LEADER_ACCESS_SQL, managesSharing, ownerPredicate, ownerScope, sharingScope, storedOwnerPredicate, type ArtifactRow } from '@/lib/artifact-access';
import type { Queryable } from '@artifactbin/contracts/db';
import { notifyArtifactSql } from './table';
import { refuseAudienceChangeWhileFollowing } from './follows';
import type { AccessActor } from '@/lib/accounts';
import { getArtifactFor } from './rows';
import { writeShares } from './store';
import { assertAudienceChange } from '@/lib/query-approvals';
import { artifactQuery } from './document';
import { ALLOW_PUBLIC_VISIBILITY, getDb, actorSubject, emit } from '../platform';
import { maxRole, type DatasetAccess, type ShareEntry, type ShareRole, type SharingPatch, type Visibility } from '@artifactbin/contracts/sharing';
import type { GroupShareRole } from '@artifactbin/contracts/groups';
import type { GroupSummary } from '@artifactbin/contracts/groups';

interface GroupShare {group:GroupSummary;role:GroupShareRole;}

// ── Sharing (the private tier's ACL surface) ─────────────────────────────────

export interface SharingState {
  visibility: Visibility;
  /** Deployment policy: public listing is an operator opt-in. */
  canPublic: boolean;
  /** What the link grants — the general-access role beside the general-access tier. */
  linkRole: ShareRole;
  /** The named people, by email, with their role — sorted by email. */
  shares: ShareEntry[];
  groupShares?:GroupShare[];
  /** Datasets: the write ACL, and the documents that would stop working if it were closed. */
  access?: DatasetAccess;
  writtenBy?: Array<{ id: string; title: string | null; mutations: string[] }>;
  /** False for an anonymous owner: `private` has no ACL to anchor without an account. */
  canPrivate?: boolean;
  /** A page owned by a group the viewer is an Admin of: only then may they approve its queries (lib/query-approvals), and the dialog asks for them. */
  canApproveQueries?: boolean;
  /** The viewer may change all of this (lib/artifact-access `managesSharing`): false for an editor by link alone, who reads it only. */
  canManageSharing: boolean;
  /**
   * FOLLOWS (lib/artifact-access leader): the leader whose access this artifact takes, or null. While it is set,
   * everything above is the artifact's OWN stored setting, superseded: what it reverts to when it stops following (the
   * dialog's preview), and no change to it is accepted (`artifact_follows_leader`).
   */
  leader_id: string | null;
  leader: { id: string; title: string | null } | null;
  /** The viewer owns it, through its leader and by its own columns: they may stop it following (PUT .../leader). */
  canStopFollowing?: boolean;
  /** A leader's live followers, counted (the delete warning says how many go to the trash with it). */
  followers: number;
}

/**
 * Editor-access read of an artifact's ACL. Null = unknown/foreign (uniform 404). Changing it takes more than edit
 * access (`updateSharingFor`): `canManageSharing` says whether this viewer has it.
 *
 * Scoped by ACTOR, not by account: an ANONYMOUS owner has an ACL to manage
 * too, now that `access` lives here — writes anchor on the creating token, not
 * on an account. (`private` still needs one, and `canPrivate` says so, which
 * is what keeps the UI from offering a tier the door would refuse.)
 */
export async function getSharingFor(actor: AccessActor, id: string): Promise<SharingState | null> {
  const db = await getDb();
  const row = await getArtifactFor(actor, id);
  if (!row) return null;
  const shares = await db.query<ShareEntry>(
    'SELECT email, role FROM artifact_shares WHERE artifact_id = $1 ORDER BY email',
    [id],
  );
  return {
    visibility: row.visibility,
    canPublic: ALLOW_PUBLIC_VISIBILITY,
    linkRole: (row.link_role ?? 'viewer') as ShareRole,
    shares: shares.rows,
    groupShares:(await db.query<GroupShare>("SELECT jsonb_build_object('id',g.id,'handle',g.handle,'name',g.name,'description',g.description,'role',CASE m.role WHEN 'editor' THEN 'member' ELSE m.role END) AS group,s.role FROM artifact_group_shares s JOIN groups g ON g.id=s.group_id LEFT JOIN group_members m ON m.group_id=g.id AND m.user_id=$2 AND $3::text IS NULL WHERE s.artifact_id=$1 AND g.deleted_at IS NULL ORDER BY g.handle",[id,actor.userId,actor.acting?.groupId??null])).rows
      // Acting in one group (lib/accounts `ActingGrant`): the reader's seat is that group's alone (a direct seat, never one below it).
      .map(share=>actor.acting?{...share,group:{...share.group,role:share.group.id===actor.acting.groupId?actor.acting.role:null}}:share),
    canPrivate: !!(row.user_id||row.group_id),
    canManageSharing: await managesSharing(row, actor),
    // Acting, only as an Admin of the owning group or a group above it within the acting one (lib/groups `actingRoleOn`).
    canApproveQueries: row.format==='html'&&!!row.group_id&&!!actor.userId&&!actor.principalGroup&&(!actor.acting||await actingRoleOn(actor.acting,row.group_id,db)==='admin')
      &&(await db.query('SELECT 1 FROM group_admins WHERE group_id=$1 AND user_id=$2',[row.group_id,actor.userId])).rows.length>0,
    ...(row.format === 'dataset'
      ? { access: row.access, writtenBy: [] }
      : {}),
    ...await followsOf(db, actor, row),
  };
}

/** The follows half of a sharing state: the leader (and whether the viewer may stop following), or the followers. */
async function followsOf(db: Queryable, actor: AccessActor, row: ArtifactRow): Promise<Pick<SharingState, 'leader_id' | 'leader' | 'canStopFollowing' | 'followers'>> {
  if (!row.leader_id) {
    const followers = Number((await db.query<{ n: number }>('SELECT count(*)::int AS n FROM artifacts WHERE leader_id=$1 AND deleted_at IS NULL', [row.id])).rows[0]?.n ?? 0);
    return { leader_id: null, leader: null, followers };
  }
  const owner = ownerPredicate(actor), stored = storedOwnerPredicate(actor);
  const canStop = (await db.query(`SELECT 1 FROM artifacts WHERE id=$1 AND deleted_at IS NULL AND (${owner.where('$2')}) AND (${stored.where('$3')})`, [row.id, owner.val, stored.val])).rows.length > 0;
  return { leader_id: row.leader_id, leader: { id: row.leader_id, title: row.leader?.title ?? null }, canStopFollowing: canStop, followers: 0 };
}

/**
 * Update of an artifact's ACL by someone who manages its sharing (lib/artifact-access `sharingScope`: the owner, a
 * named or group editor; never an editor link, which could otherwise name its holder an editor for good, and never
 * the host's document-editor grant); anyone else gets null, the uniform 404. `shares` is FULL-REPLACE (the UI
 * always sends the whole list — idempotent, no add/remove protocol). Emails
 * are normalized to lowercase and collapsed — the LAST role given for an
 * address wins; the route validates shape and role names upstream.
 */
export async function updateSharingFor(actor: AccessActor, id: string, patch: SharingPatch): Promise<SharingState | null> {
  const db = await getDb();
  const scope = sharingScope(actor);
  const done = await db.transaction(async (tx) => {
    const owned = await artifactQuery<ArtifactRow>(tx,`SELECT *, ${LEADER_ACCESS_SQL} FROM artifacts WHERE id = $1 AND ${scope.where('$2')} FOR UPDATE`, [id, scope.val]);
    if (owned.rows.length === 0) return false;
    // A follower's audience is its leader's (lib/artifact-access leader): only a dataset's own write ACL may change.
    if (patch.visibility || patch.linkRole || patch.shares !== undefined) refuseAudienceChangeWhileFollowing(owned.rows[0]);
    // A page with a live approved query: only an Admin of its group changes who can open it (lib/query-approvals).
    await assertAudienceChange(tx, actor, owned.rows[0], { visibility: patch.visibility, link_role: patch.linkRole, shares: patch.shares });
    if (patch.visibility) {
      await tx.query(`UPDATE artifacts SET visibility = $2 WHERE id = $1 `, [id, patch.visibility]);
    }
    if (patch.linkRole) {
      await tx.query(`UPDATE artifacts SET link_role = $2 WHERE id = $1 `, [id, patch.linkRole]);
    }
    if (patch.access) {
      // Datasets only — the SQL says so rather than the caller, so a document
      // can never acquire a write ACL by way of this surface.
      await tx.query(`UPDATE artifacts SET access = $2 WHERE id = $1 AND format = 'dataset'`, [id, patch.access]);
    }
    // Visibility, link role and access are fenced by the sharing revision (lib/artifacts state), so a change moves it.
    const before = owned.rows[0];
    if (patch.visibility && patch.visibility !== before.visibility || patch.linkRole && patch.linkRole !== (before.link_role ?? 'viewer') || patch.access && before.format === 'dataset' && patch.access !== before.access) {
      await tx.query('UPDATE artifacts SET sharing_revision=$2 WHERE id=$1', [id, (before.sharing_revision ?? 0) + 1]);
    }
    if(patch.shares!==undefined)await writeShares(tx,id,patch.shares,before.sharing_revision??0);
    // Dataset subscribers must re-read capabilities even when rows/version
    // have not changed. The existing data wakeup already refreshes queries.
    // Its followers take their access from it (lib/artifact-access leader): their readers re-decide too.
    await tx.query(`SELECT ${notifyArtifactSql('id', 'edit_id')} FROM artifacts WHERE id = $1 OR (leader_id = $1 AND deleted_at IS NULL)`, [id]);
    const row = owned.rows[0];
    const shares = await tx.query<ShareEntry>('SELECT email, role FROM artifact_shares WHERE artifact_id=$1 ORDER BY email',[id]);
    return {
      visibility: patch.visibility ?? row.visibility,
      canPublic: ALLOW_PUBLIC_VISIBILITY,
      linkRole: patch.linkRole ?? row.link_role ?? 'viewer',
      shares: shares.rows,
      canPrivate: !!(row.user_id||row.group_id),
      canManageSharing: true,
      ...(row.format === 'dataset' ? {access:patch.access ?? row.access} : {}),
      leader_id: row.leader_id, leader: row.leader_id ? { id: row.leader_id, title: row.leader?.title ?? null } : null, followers: 0,
    } satisfies SharingState;
  });
  if (!done) return null;
  /*
   * AFTER the transaction, and only when the ACL actually moved. The payload
   * carries the two axes a change can name and nothing else: the share list is
   * email addresses, which never travel to the log — an operator reading
   * "sharing_changed" learns the tier, not who is on it.
   */
  await emit(actorSubject(actor), 'sharing_changed', { kind: 'artifact', id }, {
    visibility: patch.visibility ?? null,
    link_role: patch.linkRole ?? null,
  });
  return (await getSharingFor(actor, id)) ?? done;
}

/** Separate group ACL: full-replace email edits never erase these rows. Governance, not shared edit access. */
export async function setArtifactGroupShare(actor:AccessActor,id:string,groupId:string,role:GroupShareRole|null):Promise<{changed:boolean}|null>{
 if(!actor.userId) return null;
 if(role!==null&&!['viewer','commenter','editor'].includes(role))throw new GroupError('invalid_role');
 const db=await getDb();
 return db.transaction(async tx=>{
  // The global lock order (lib/artifact-access locks.ts): the artifact, then its group share, then the groups (the
  // target membership and the governing one), so a page write's guard and this edit never wait on each other.
  const observed=(await tx.query<{group_id:string|null}>('SELECT group_id FROM artifacts WHERE id=$1 AND deleted_at IS NULL FOR UPDATE NOWAIT',[id])).rows[0];
  if(!observed)return null;
  const previous=(await tx.query<{role:GroupShareRole}>('SELECT role FROM artifact_group_shares WHERE artifact_id=$1 AND group_id=$2 FOR UPDATE',[id,groupId])).rows[0]?.role??null;
  // Membership read at decision time, unlocked (the identity module's rows); a deleted group is no member's.
  if(!await actorGroupRole(actor,groupId,tx))throw new GroupError('share_refused',403);
  const scope=ownerScope(actor);
  const row=(await tx.query<ArtifactRow>(`SELECT *, ${LEADER_ACCESS_SQL} FROM artifacts WHERE id=$1 AND ${scope.where('$2')}`,[id,scope.val])).rows[0];
  if(!row)return null;
  refuseAudienceChangeWhileFollowing(row);
  if(previous===role)return {changed:false};
  // A new or stronger page grant to the company root needs the same authority as publishing there.
  // Keep existing grants usable and let their owners reduce or remove them.
  if(row.format==='html'&&role!==null&&maxRole(previous??'none',role)===role
     &&!await groupPublicationRole(actor,groupId,tx))throw new GroupError('share_refused',403);
  await assertAudienceChange(tx,actor,row,{grant:true});
  await groupQuota(tx,actor.userId!,'share');
  if(role===null)await tx.query('DELETE FROM artifact_group_shares WHERE artifact_id=$1 AND group_id=$2',[id,groupId]);
  else await tx.query('INSERT INTO artifact_group_shares(artifact_id,group_id,role,created_by) VALUES($1,$2,$3,$4) ON CONFLICT(artifact_id,group_id) DO UPDATE SET role=EXCLUDED.role',[id,groupId,role,actor.userId]);
  await tx.query('UPDATE artifacts SET sharing_revision=sharing_revision+1 WHERE id=$1',[id]);
  await tx.query(`SELECT ${notifyArtifactSql('id','edit_id')} FROM artifacts WHERE id=$1 OR (leader_id=$1 AND deleted_at IS NULL)`,[id]);
  // The share's audience: direct members of the group and of every subgroup (lib/groups hierarchy).
  const members=await subtreeMemberIds(tx,groupId);
  return {changed:true,change:await recordGroupMutation(tx,actor.userId!,groupId,role===null?'unshared':'shared',{artifact_id:id,previous_role:previous,role},members,actor)};
 }).then(async result=>{if(result&&'change' in result&&result.change){await mailGroupChanges([result.change]);return {changed:true};}return result?{changed:false}:null;}).catch(error=>{if(error&&typeof error==='object'&&'code' in error&&error.code==='55P03')throw new GroupError('share_refused',409);throw error;});
}
