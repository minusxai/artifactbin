/**
 * WHAT THE ACCESS DECISIONS READ, apart from the row itself: the actor's group roles, user kinds,
 * named shares and editor groups. `effectiveRole` and `readThrough` decide from these facts and
 * nothing else, so the same decision runs over either source:
 *
 *  - `liveAccessFacts` asks the database one fact at a time, lazily — the default, and right for a
 *    single row, where ownership short-circuits most lookups.
 *  - `preloadAccessFacts` reads them for a whole set of rows in a fixed number of statements, for
 *    readers deciding many rows at once (the notification inbox). Share resolution, the one write a
 *    role read performs, is deferred to `settle()` and applied in one statement.
 */
import { maxRole, type ArtifactRole } from '@artifactbin/contracts/sharing';
import type { GroupRole } from '@artifactbin/contracts/groups';
import type { Queryable } from '@artifactbin/contracts/db';
import type { UserKind } from '@artifactbin/contracts/testusers';
import { actingRoleOn, getGroupRole, groupReachSql, reachedGroupsSql, subtreeSql } from '@/lib/groups';
import { userKindOf } from '@/lib/user-kinds';
import { getDb } from '@/lib/platform';
import { actingKey, noteActingDecision, type AccessActor, type GroupPrincipal } from '@/lib/accounts';
import { resolveSharesSql } from './shares';

/**
 * THE FACTS FOR A GROUP'S SIGN-IN (lib/accounts `GroupPrincipal`), the one rule for it: exactly a person whose ONLY
 * relationship to anything is a direct membership of the principal's group at its level. Its role is that level on
 * that group alone (no role flows down); its audience and its group shares
 * reach that group and its ancestors (lib/groups `groupReachSql`, the person rule's `reachedGroupsSql` seeded with the
 * one group); it has no account, address, named share or user kind. `lock`: inside a write's transaction, the group
 * shares it reads are locked FOR SHARE, as `transactionAccessFacts` locks a person's.
 */
function groupPrincipalFacts(principal: Pick<GroupPrincipal, 'id' | 'role'>, db: () => Promise<Queryable>, lock = false): AccessFacts {
  const live = async (groupId: string) => !!(await (await db()).query('SELECT 1 FROM groups WHERE id=$1 AND deleted_at IS NULL', [groupId])).rows.length;
  return {
    async groupShareRole(artifactId) {
      const rows = await (await db()).query<{ role: ArtifactRole }>(`SELECT s.role FROM artifact_group_shares s WHERE s.artifact_id=$1 AND s.group_id IN (${groupReachSql('$2')})${lock ? ' FOR SHARE OF s' : ''}`, [artifactId, principal.id]);
      return maxRole(...rows.rows.map((row) => row.role));
    },
    async groupRole(groupId) { return groupId === principal.id && await live(groupId) ? principal.role : null; },
    async groupAudience(groupId) {
      return (await (await db()).query<{ reached: boolean }>(`SELECT EXISTS (SELECT 1 FROM (${groupReachSql('$2')}) reached WHERE reached.id=$1) AS reached`, [groupId, principal.id])).rows[0]?.reached === true;
    },
    userKind: async (userId) => userId ? userKindOf(userId, await db()) : null,
    sharedWith: async () => false,
    namedRole: async () => 'none',
    async editorGroupIds() { return (principal.role === 'editor' || principal.role === 'admin') && await live(principal.id) ? [principal.id] : []; },
  };
}

/**
 * THE FACTS FOR A PERSON ACTING IN ONE GROUP (lib/accounts `ActingGrant`, contracts acting): `person`'s facts for what
 * is the person's own (their kind, the shares that name them), and for every group fact a direct seat on that one group
 * at the acting role: its role where that seat reaches (lib/groups `actingRoleOn`: a Member's on the group alone, an
 * Admin's on it and every group below it) and nowhere else, its audience through that group and its ancestors, its
 * editor groups those it administers (none for a Member). A group share reaches only an account, and only one the
 * person's own memberships reach as well (`ACTING_GROUP_SHARE_ROLES_SQL`): an Admin through an ancestor is no member of
 * the group below, so a share to it never reached them, and acting never raises. The mirror of ./scopes `actingScope`.
 * `lock` as `groupPrincipalFacts`'s, inside a write's transaction.
 */
function actingFacts(actor: AccessActor, person: AccessFacts, db: () => Promise<Queryable>, lock = false): AccessFacts {
  const acting = actor.acting!;
  const group = groupPrincipalFacts({ id: acting.groupId, role: acting.role }, db, lock);
  // Each group and artifact asked about is noted for the request (lib/accounts acting): a refusal compares them.
  return {
    ...person,
    async groupShareRole(artifactId) {
      noteActingDecision('artifact', artifactId);
      if (await person.userKind(actor.userId) !== 'account') return 'none';
      const rows = await (await db()).query<{ role: ArtifactRole }>(`${ACTING_GROUP_SHARE_ROLES_SQL}${lock ? ' FOR SHARE OF s' : ''}`, [artifactId, acting.groupId, actor.userId]);
      return maxRole(...rows.rows.map((row) => row.role));
    },
    async groupRole(groupId) { noteActingDecision('group', groupId); return actingRoleOn(acting, groupId, await db()); },
    groupAudience(groupId) { noteActingDecision('group', groupId); return group.groupAudience(groupId); },
    async editorGroupIds() {
      return acting.role === 'admin' ? (await (await db()).query<{ id: string }>(subtreeSql('$1'), [acting.groupId])).rows.map((row) => row.id) : [];
    },
  };
}
/** The roles of the group shares reaching an acting reader: `$2` the acting group's chain, and `$3` the person's own reach. */
const ACTING_GROUP_SHARE_ROLES_SQL = `SELECT s.role FROM artifact_group_shares s WHERE s.artifact_id=$1 AND s.group_id IN (${groupReachSql('$2')}) AND s.group_id IN (${reachedGroupsSql('$3')})`;
const actingPerson = (actor: AccessActor): boolean => !!actor.acting && !!actor.userId && !actor.principalGroup;

export interface AccessFacts {
  /** The actor's role in a live group, or null (always null without an account). */
  groupShareRole(artifactId:string):Promise<ArtifactRole>;
  /**
   * The actor's role in a live group (lib/groups `getGroupRole`): `admin` when they administer it directly or through
   * an ancestor (identity's `group_admins`), else their direct membership's role. Only administration flows down.
   */
  groupRole(groupId: string): Promise<GroupRole | 'editor' | null>;
  /**
   * Is the actor in this live group's AUDIENCE: a direct member of it or of any descendant (lib/groups hierarchy)?
   * What a group-owned artifact's member-read rule and a group share both reach; never an administrative role.
   */
  groupAudience(groupId: string): Promise<boolean>;
  /** What a user is; null for no id or no row. */
  userKind(userId: string | null | undefined): Promise<UserKind | null>;
  /** Does a share name the actor's account here — by resolved id, or by its account email while unresolved? */
  sharedWith(artifactId: string): Promise<boolean>;
  /**
   * The best role the share list names the actor with (resolved id, or while unresolved the session's or
   * the account's email), after stamping unresolved invitations to the account's email with its id.
   */
  namedRole(artifactId: string): Promise<ArtifactRole>;
  /** Live groups the actor edits: a direct editor or admin row, or administration through an ancestor. */
  editorGroupIds(): Promise<string[]>;
}

const SHARED_WITH_SQL = 'SELECT 1 FROM artifact_shares s WHERE s.artifact_id=$1 AND (s.user_id=$2 OR(s.user_id IS NULL AND s.email=(SELECT email FROM users WHERE id=$2)))';
const NAMES_READER_SQL = '(s.user_id = $2 OR (s.user_id IS NULL AND (s.email = $3 OR s.email = (SELECT email FROM users WHERE id = $2))))';
const UNRESOLVED_ACCOUNT_SHARE_SQL = '(s.user_id IS NULL AND s.email = (SELECT email FROM users WHERE id = $2))';
export const EDITOR_GROUPS_SQL = "SELECT ga.group_id FROM group_admins ga WHERE ga.user_id=$1";
/** The best role a group share reaching the actor names: a share to any group the actor's memberships climb to. */
const GROUP_SHARE_ROLES_SQL = `SELECT s.role FROM artifact_group_shares s JOIN users u ON u.id=$2 WHERE s.artifact_id=$1 AND u.kind='account' AND s.group_id IN (${reachedGroupsSql('$2')})`;
const AUDIENCE_SQL = `SELECT EXISTS (SELECT 1 FROM (${reachedGroupsSql('$2')}) reached WHERE reached.id=$1) AS reached`;
/** The address an unresolved share may still match from this session (empty when it carries none). */
const sessionEmail = (actor: AccessActor) => actor.email?.toLowerCase().trim() ?? '';

/** One statement per fact asked, on `query` (or the shared database when omitted). */
export function liveAccessFacts(actor: AccessActor, query?: Queryable): AccessFacts {
  const db = async () => query ?? await getDb();
  if (actor.principalGroup) return groupPrincipalFacts(actor.principalGroup, db);
  return actingPerson(actor) ? actingFacts(actor, personLiveFacts(actor, db, query), db) : personLiveFacts(actor, db, query);
}

function personLiveFacts(actor: AccessActor, db: () => Promise<Queryable>, query?: Queryable): AccessFacts {
  return {
    async groupShareRole(artifactId){
      if(!actor.userId)return 'none';
      const rows=await (await db()).query<{role:ArtifactRole}>(GROUP_SHARE_ROLES_SQL,[artifactId,actor.userId]);
      return maxRole(...rows.rows.map(row=>row.role));
    },
    groupRole: (groupId) => getGroupRole(actor.userId, groupId, query),
    async groupAudience(groupId) {
      if (!actor.userId) return false;
      return (await (await db()).query<{ reached: boolean }>(AUDIENCE_SQL, [groupId, actor.userId])).rows[0]?.reached === true;
    },
    userKind: (userId) => userKindOf(userId, query),
    async sharedWith(artifactId) {
      return !!(await (await db()).query(SHARED_WITH_SQL, [artifactId, actor.userId])).rows.length;
    },
    async namedRole(artifactId) {
      const q = await db();
      // The shares naming this actor, read first. `unresolved` marks an invitation still addressed only by the
      // account's own email: those are stamped with the account's id — the moment of RESOLUTION — and only then,
      // so a role read that finds every share already resolved (nearly all of them) writes nothing.
      const r = await q.query<{ role: ArtifactRole; unresolved: boolean }>(
        `SELECT s.role, ${UNRESOLVED_ACCOUNT_SHARE_SQL} AS unresolved FROM artifact_shares s WHERE s.artifact_id = $1 AND ${NAMES_READER_SQL}`,
        [artifactId, actor.userId, sessionEmail(actor)],
      );
      if (r.rows.some((x) => x.unresolved)) await q.query(resolveSharesSql('= $1'), [artifactId, actor.userId]);
      return maxRole(...r.rows.map((x) => x.role));
    },
    async editorGroupIds() {
      if (!actor.userId) return [];
      return (await (await db()).query<{ group_id: string }>(EDITOR_GROUPS_SQL, [actor.userId])).rows.map((r) => r.group_id);
    },
  };
}

/**
 * FACTS FOR A DECISION INSIDE A WRITE'S TRANSACTION (a commit's re-decision, a page write's guard). Two differences
 * from `liveAccessFacts`:
 *  - READ-ONLY: an unresolved invitation is matched by the account's email but never stamped here (the UPDATE
 *    would upgrade this transaction's share lock and deadlock two readers of one page); ordinary reads stamp it.
 *  - THE APP'S OWN FACTS LOCKED ON READ: named shares and group shares lock the rows they read, FOR SHARE, so a
 *    revocation of one waits for this commit; their inserts happen under the artifact's row lock, which the write
 *    holds (./locks). IDENTITY FACTS (accounts, groups, memberships, the tree) are read at decision time inside this
 *    transaction and never locked: they are the identity module's rows (a split-role database gives the app SELECT
 *    only), so a membership change neither waits for nor blocks this decision, and takes effect from the next one.
 */
export function transactionAccessFacts(actor: AccessActor, tx: Queryable): AccessFacts {
  if (actor.principalGroup) return groupPrincipalFacts(actor.principalGroup, async () => tx, true);
  return actingPerson(actor) ? actingFacts(actor, personTransactionFacts(actor, tx), async () => tx, true) : personTransactionFacts(actor, tx);
}

function personTransactionFacts(actor: AccessActor, tx: Queryable): AccessFacts {
  const account = async () => actor.userId ? (await tx.query<{ email: string | null; kind: string | null }>('SELECT email, kind FROM users WHERE id=$1', [actor.userId])).rows[0] ?? null : null;
  // As liveAccessFacts: `sharedWith` matches the account's id or (unresolved) its email; `namedRole` the session's too.
  const shares = async (artifactId: string, session: boolean) => {
    const email = (await account())?.email ?? null;
    return (await tx.query<{ role: ArtifactRole }>(
      `SELECT s.role FROM artifact_shares s WHERE s.artifact_id = $1 AND (s.user_id = $2 OR (s.user_id IS NULL AND (s.email = $3 OR s.email = $4))) FOR SHARE OF s`,
      [artifactId, actor.userId, session ? sessionEmail(actor) : email, email],
    )).rows;
  };
  return {
    async groupShareRole(artifactId) {
      if (!actor.userId) return 'none';
      // The artifact's group shares, locked as they are read (inserted under the artifact's row lock, which the write
      // holds). A share reaches the direct members of its group and of every live descendant, read now, unlocked.
      await tx.query('SELECT 1 FROM artifact_group_shares WHERE artifact_id=$1 FOR SHARE', [artifactId]);
      const rows = await tx.query<{ role: ArtifactRole }>(`WITH RECURSIVE below(share_group,id) AS (SELECT gs.group_id,gs.group_id FROM artifact_group_shares gs WHERE gs.artifact_id=$1
        UNION SELECT b.share_group,c.id FROM below b JOIN groups c ON c.parent_id=b.id WHERE c.deleted_at IS NULL)
        SELECT s.role FROM artifact_group_shares s JOIN group_members m ON m.group_id IN (SELECT id FROM below WHERE share_group=s.group_id) JOIN groups g ON g.id=s.group_id JOIN users u ON u.id=m.user_id
        WHERE s.artifact_id=$1 AND m.user_id=$2 AND g.deleted_at IS NULL AND u.kind='account' FOR SHARE OF s`, [artifactId, actor.userId]);
      return maxRole(...rows.rows.map((row) => row.role));
    },
    async groupAudience(groupId) {
      if (!actor.userId) return false;
      return (await tx.query(`SELECT 1 FROM group_members m WHERE m.user_id=$2 AND m.group_id IN (${subtreeSql('$1')}) LIMIT 1`, [groupId, actor.userId])).rows.length > 0;
    },
    groupRole: (groupId) => getGroupRole(actor.userId, groupId, tx),
    async userKind(userId) {
      if (!userId) return null;
      return (await tx.query<{ kind: UserKind }>('SELECT kind FROM users WHERE id=$1', [userId])).rows[0]?.kind ?? null;
    },
    async sharedWith(artifactId) { return (await shares(artifactId, false)).length > 0; },
    async namedRole(artifactId) { return maxRole(...(await shares(artifactId, true)).map((x) => x.role)); },
    async editorGroupIds() {
      if (!actor.userId) return [];
      return (await tx.query<{ group_id: string }>(EDITOR_GROUPS_SQL, [actor.userId])).rows.map((r) => r.group_id);
    },
  };
}

interface PageShareFacts {
  kind: UserKind | null;
  named_roles: ArtifactRole[];
  group_roles: ArtifactRole[];
  unresolved: boolean;
}

/** The signed-in, non-owner page path needs these three facts together. Use the same predicates as the live
 * getters over a single snapshot, leaving direct ownership, other artifacts, and write locks on their old paths. */
const PAGE_SHARE_FACTS_SQL = `WITH named AS (
  SELECT s.role, ${UNRESOLVED_ACCOUNT_SHARE_SQL} AS unresolved FROM artifact_shares s WHERE s.artifact_id = $1 AND ${NAMES_READER_SQL}
)
SELECT
  (SELECT kind FROM users WHERE id = $2) AS kind,
  ARRAY(SELECT role::text FROM named) AS named_roles,
  ARRAY(SELECT role::text FROM (${GROUP_SHARE_ROLES_SQL}) AS group_shares) AS group_roles,
  EXISTS (SELECT 1 FROM named WHERE unresolved) AS unresolved`;

function pageAccessFacts(actor: AccessActor, artifactId: string): AccessFacts {
  const live = liveAccessFacts(actor);
  const userId = actor.userId;
  // Acting, the snapshot's group shares would be the person's own: the live facts decide (./access-facts `actingFacts`).
  if (!userId || actor.principalGroup || actor.acting) return live;
  let pending: Promise<PageShareFacts> | undefined;
  const read = () => pending ??= (async () => {
    const result = await (await getDb()).query<PageShareFacts>(PAGE_SHARE_FACTS_SQL, [artifactId, userId, sessionEmail(actor)]);
    return result.rows[0]!;
  })().catch((error) => { pending = undefined; throw error; });
  return {
    ...live,
    async userKind(id) { return id === userId ? (await read()).kind : live.userKind(id); },
    async groupShareRole(id) { return id === artifactId ? maxRole(...(await read()).group_roles) : live.groupShareRole(id); },
    async namedRole(id) {
      if (id !== artifactId) return live.namedRole(id);
      const facts = await read();
      if (facts.unresolved) await (await getDb()).query(resolveSharesSql('= $1'), [id, userId]);
      return maxRole(...facts.named_roles);
    },
  };
}

/**
 * The facts a read decision asks of a user-owned row, as one SQL expression to embed in the statement that reads the row
 * (`$1` the artifact id, `$2` the reader's account id, `$3` the session address): the reader's kind and the roles its
 * named shares and group shares give, by the same predicates as `liveAccessFacts`. Read with `snapshotAccessFacts`.
 */
export const READER_FACTS_SQL = `json_build_object('kind',(SELECT kind FROM users WHERE id = $2),
  'named',ARRAY(SELECT s.role::text FROM artifact_shares s WHERE s.artifact_id = $1 AND ${NAMES_READER_SQL}),
  'group',ARRAY(SELECT role::text FROM (${GROUP_SHARE_ROLES_SQL}) AS group_shares))`;
/** What `READER_FACTS_SQL` read. */
export interface ReaderFacts { kind: UserKind | null; named: ArtifactRole[]; group: ArtifactRole[] }
/**
 * The facts for `actor` deciding `artifactId` from a `READER_FACTS_SQL` snapshot read with the row: those three answered
 * from it, any other (a group-owned row's group role and audience) asked live. Read-only: an unresolved invitation it
 * matches is stamped by the page view, never here. Without a snapshot, or for a group's sign-in, the live facts.
 */
export function snapshotAccessFacts(actor: AccessActor, artifactId: string, snapshot: ReaderFacts | null): AccessFacts {
  const live = liveAccessFacts(actor);
  if (!snapshot || !actor.userId || actor.principalGroup || actor.acting) return live;
  return {
    ...live,
    userKind: async (id) => id === actor.userId ? snapshot.kind : live.userKind(id),
    namedRole: async (id) => id === artifactId ? maxRole(...snapshot.named) : live.namedRole(id),
    groupShareRole: async (id) => id === artifactId ? maxRole(...snapshot.group) : live.groupShareRole(id),
  };
}

/**
 * THE PAGE VIEW'S FACTS, asked once each per request: a page view decides the same row more than once — admission
 * (lib/artifacts canReadArtifact, in server/document-address admitDocumentAddress and lib/document-serving artifact-page) and the
 * chrome's role (effectiveRole) — and each decision would ask the actor's kind, named shares and group shares again.
 * The memo holds each fact's PROMISE (decisions run concurrently), for this request and this actor only; the next
 * request asks the database again, so a share revoked between two requests is refused on the second. Only page-view
 * reads use it: a request that writes shares or memberships decides on live facts.
 */
const pageViewFacts = new WeakMap<Request, Map<string, AccessFacts>>();
export function requestAccessFacts(request: Request, actor: AccessActor, artifactId: string): AccessFacts {
  // Every fact reads the actor's account id and session address (or its group principal), its acting grant, and nothing else of it.
  const key = `${artifactId}\u0000${actor.userId ?? ''}\u0000${sessionEmail(actor)}\u0000${actor.principalGroup ? `${actor.principalGroup.id}:${actor.principalGroup.role}` : ''}\u0000${actingKey(actor)}`;
  let byActor = pageViewFacts.get(request);
  if (!byActor) pageViewFacts.set(request, byActor = new Map());
  let facts = byActor.get(key);
  if (!facts) byActor.set(key, facts = memoAccessFacts(pageAccessFacts(actor, artifactId)));
  return facts;
}

/**
 * The facts asked once each, for one decision's span (a request's page view above, a dataset GraphQL request's one
 * authorization): each fact's PROMISE is held, a failed read is asked again. A check that must see revocations made
 * since (a final fence, a commit under lock) never reads through one it did not create itself.
 */
export function memoAccessFacts(facts: AccessFacts): AccessFacts {
  const memo = new Map<string, Promise<unknown>>();
  const once = <T>(name: string, arg: string | null | undefined, ask: () => Promise<T>): Promise<T> => {
    const key = `${name}\u0000${arg ?? ''}`;
    let found = memo.get(key) as Promise<T> | undefined;
    if (!found) {
      memo.set(key, found = ask());
      // A failed read is not remembered: the next decision asks again.
      found.catch(() => memo.delete(key));
    }
    return found;
  };
  return {
    groupShareRole: (artifactId) => once('groupShareRole', artifactId, () => facts.groupShareRole(artifactId)),
    groupRole: (groupId) => once('groupRole', groupId, () => facts.groupRole(groupId)),
    groupAudience: (groupId) => once('groupAudience', groupId, () => facts.groupAudience(groupId)),
    userKind: (userId) => once('userKind', userId, () => facts.userKind(userId)),
    sharedWith: (artifactId) => once('sharedWith', artifactId, () => facts.sharedWith(artifactId)),
    namedRole: (artifactId) => once('namedRole', artifactId, () => facts.namedRole(artifactId)),
    editorGroupIds: () => once('editorGroupIds', null, () => facts.editorGroupIds()),
  };
}

export interface PreloadedAccessFacts extends AccessFacts {
  /** Apply the share resolutions the decisions asked for (one statement, or none). */
  settle(): Promise<void>;
}

interface ShareFact { artifact_id: string; user_id: string | null; email: string; role: ArtifactRole }

/**
 * The facts for deciding `rows` for `actor`, in at most six statements however many rows there
 * are. A fact about anything outside `rows` falls back to the live query, so a decision is never
 * answered from a partial preload.
 */
export async function preloadAccessFacts(db: Queryable, actor: AccessActor, given: ReadonlyArray<{ id: string; user_id: string | null; leader_id?: string | null; leader?: { id: string; user_id: string | null } | null }>): Promise<PreloadedAccessFacts> {
  // A follower is decided by its leader's facts (./leader): preload the leader's id and owner in its place.
  const rows = given.map((row) => row.leader_id ? { id: row.leader?.id ?? row.leader_id, user_id: row.leader?.user_id ?? null } : row);
  // A group's sign-in has one membership to read and no share to resolve: its live facts are already few.
  if (actor.principalGroup) return { ...groupPrincipalFacts(actor.principalGroup, async () => db), settle: async () => {} };
  if (actingPerson(actor)) {
    // Acting: the person's own facts preloaded, every group fact the acting one's (few: one group's chain), each asked once.
    const person = await preloadAccessFacts(db, { ...actor, acting: null }, rows);
    return { ...memoAccessFacts(actingFacts(actor, person, async () => db)), settle: person.settle };
  }
  const live = liveAccessFacts(actor, db);
  const ids = [...new Set(rows.map((row) => row.id))], preloaded = new Set(ids);
  const userIds = new Set([actor.userId, ...rows.map((row) => row.user_id)].filter((id): id is string => !!id));
  const users = new Map<string, { kind: UserKind; email: string | null }>();
  if (userIds.size) for (const u of (await db.query<{ id: string; kind: UserKind; email: string | null }>('SELECT id,kind,email FROM users WHERE id=ANY($1::text[])', [[...userIds]])).rows) users.set(u.id, u);
  const groups = new Map<string, GroupRole>();
  const reached = new Set<string>();
  const shares = new Map<string, ShareFact[]>();
  if (actor.userId) {
    for (const g of (await db.query<{ group_id: string; role: GroupRole }>("SELECT m.group_id,CASE m.role WHEN 'editor' THEN 'member' ELSE m.role END AS role FROM group_members m JOIN groups g ON g.id=m.group_id WHERE m.user_id=$1 AND g.deleted_at IS NULL UNION ALL SELECT ga.group_id,'admin' FROM group_admins ga WHERE ga.user_id=$1", [actor.userId])).rows) if (groups.get(g.group_id) !== 'admin') groups.set(g.group_id, g.role);
    for (const g of (await db.query<{ id: string }>(reachedGroupsSql('$1'), [actor.userId])).rows) reached.add(g.id);
    if (ids.length) {
      const found = await db.query<ShareFact>(
        'SELECT s.artifact_id,s.user_id,s.email,s.role FROM artifact_shares s WHERE s.artifact_id=ANY($1::text[]) AND (s.user_id=$2 OR (s.user_id IS NULL AND (s.email=$3 OR s.email=(SELECT email FROM users WHERE id=$2))))',
        [ids, actor.userId, sessionEmail(actor)],
      );
      for (const share of found.rows) shares.set(share.artifact_id, [...shares.get(share.artifact_id) ?? [], share]);
    }
  }
  const groupShares=new Map<string,ArtifactRole>();
  if(actor.userId&&ids.length)for(const share of (await db.query<{artifact_id:string;role:ArtifactRole}>(`SELECT s.artifact_id,s.role FROM artifact_group_shares s JOIN users u ON u.id=$2 WHERE s.artifact_id=ANY($1::text[]) AND u.kind='account' AND s.group_id IN (${reachedGroupsSql('$2')})`,[ids,actor.userId])).rows)groupShares.set(share.artifact_id,maxRole(groupShares.get(share.artifact_id)??'none',share.role));
  const accountEmail = actor.userId ? users.get(actor.userId)?.email ?? null : null;
  const namesAccount = (share: ShareFact) => share.user_id === actor.userId || (share.user_id === null && accountEmail !== null && share.email === accountEmail);
  const resolving = new Set<string>();
  let editorGroups: Promise<string[]> | undefined;
  return {
    async groupShareRole(id){return preloaded.has(id)?groupShares.get(id)??'none':live.groupShareRole(id);},
    async groupRole(groupId) { return actor.userId ? groups.get(groupId) ?? null : null; },
    async groupAudience(groupId) { return !!actor.userId && reached.has(groupId); },
    async userKind(userId) {
      if (!userId) return null;
      if (userIds.has(userId)) return users.get(userId)?.kind ?? null;
      return live.userKind(userId);
    },
    async sharedWith(artifactId) {
      if (!preloaded.has(artifactId)) return live.sharedWith(artifactId);
      return !!actor.userId && (shares.get(artifactId) ?? []).some(namesAccount);
    },
    async namedRole(artifactId) {
      if (!preloaded.has(artifactId)) return live.namedRole(artifactId);
      const named = shares.get(artifactId) ?? [];
      if (named.some((share) => share.user_id === null && accountEmail !== null && share.email === accountEmail)) resolving.add(artifactId);
      return maxRole(...named.filter((share) => namesAccount(share) || (share.user_id === null && share.email === sessionEmail(actor))).map((share) => share.role));
    },
    editorGroupIds() { return editorGroups ??= live.editorGroupIds(); },
    async settle() {
      if (resolving.size) await db.query(resolveSharesSql('= ANY($1::text[])'), [[...resolving], actor.userId]);
      resolving.clear();
    },
  };
}
