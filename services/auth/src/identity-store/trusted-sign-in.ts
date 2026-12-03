/**
 * TRUSTED-ISSUER SIGN-IN, THE IDENTITY WRITES (the token is verified first, ../identity/trusted-issuers): in ONE
 * transaction, the person the subject names, the group bound to (issuer, group handle) and the membership.
 *
 *  - A signed email selects the account by address. A requested handle is only a username suggestion for
 *    a new account. Conflicting projections must be repaired without transferring either account's data.
 *  - A handle-only subject uses the issuer's existing provider binding or legacy alias. A new handle-only
 *    account gets a synthetic address and an issuer binding only when the handle is free.
 *  - The group is found by handle. A new one records the issuer and the tenancy (`groups.trusted_issuer`,
 *    `groups.tenancy_id`, exposed by the identity view) and refreshes its tenancy at each admitted sign-in. An existing group
 *    created manually or by another issuer is refused. The verified path is resolved under the configured ceiling.
 *    An existing group must still have the signed direct parent.
 *  - Each listed group gains a direct Member seat unless the person already holds a role there. Other seats and
 *    roles are retained. An empty list signs the person in without granting seats or selecting a group.
 * One advisory lock serializes these sign-ins, so a double-submitted form never meets its own half-created rows.
 */
import {hashToken} from '@artifactbin/utils';
import {isValidHandle} from '@artifactbin/contracts/handles';
import type {Queryable} from '@artifactbin/contracts/db';
import type {TransactionalQueryable} from '@artifactbin/contracts/identity-module';
import {trustedEmailOf,type TrustedClaims,type TrustedGroup} from '../identity/trusted-issuers';
import {EMAIL_LINK_TTL_SECONDS} from '../auth/email-verification-owner';
import {companySignInRoot} from './company-group';
import {assignAvailableUsername,reserveHandle,writeDisplayName} from './accounts';
import {identityTables,internalId,isUniqueViolation} from './tables';

interface TrustedPerson {
  issuer: string;
  jti: string;
  exp: number;
  subject: string;
  email: string;
  name?: string;
  previousHandle?: string;
  username?: string;
  joinCompanyRoot?: boolean;
  parentGroup: string;
}
type TrustedSignInInput = TrustedPerson & Pick<TrustedClaims,'groups'|'activeGroup'>;
type TrustedSignInRefusal = 'replayed_token' | 'handle_unavailable' | 'identity_projection_conflict' | 'group_conflict' | 'deployment_admission_required' | 'parent_group_missing' | 'invalid_claims';
export type TrustedSignInResult =
  | {ok: true; userId: string; email: string; groupId: string | null; created: {user: boolean; group: boolean}}
  | {ok: false; refusal: TrustedSignInRefusal};

class Refused extends Error { constructor(public refusal: TrustedSignInRefusal) { super(refusal); } }

const trustedProviderId = (issuer: string): string => `trusted:${issuer}`;

/** The address an email subject names, normalized; null for a subject that is not one (or a reserved `.invalid` one). */
function trustedSubjectEmail(subject: string): string | null {
  const address = subject.trim().toLowerCase(), at = address.lastIndexOf('@');
  if (at < 1 || address.length > 254 || at > 64) return null;
  const domain = address.slice(at + 1);
  if (!/^[^\s@"(),:;<>[\\\]]+$/.test(address.slice(0, at)) || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) return null;
  return domain === 'invalid' || domain.endsWith('.invalid') ? null : address;
}

export async function trustedSignIn(db: TransactionalQueryable, input: TrustedSignInInput, authSchema = 'auth', appSchema?: string,
  admit?: (person: {userId: string; email: string}, tx: Queryable) => Promise<boolean>): Promise<TrustedSignInResult> {
  const isEmail = input.subject.includes('@'), address = isEmail ? trustedSubjectEmail(input.subject) : null;
  const {groups,activeGroup} = input;
  const subjectOk = isEmail ? address !== null : isValidHandle(input.subject);
  if (!subjectOk || groups.some(g => !isValidHandle(g.handle) || g.handle === input.subject) ||
    [input.username,input.previousHandle].some(handle => handle !== undefined && (!address || !isValidHandle(handle)))) return {ok:false, refusal:'invalid_claims'};
  const t = identityTables(authSchema), better = (table: string) => `${authSchema}."${table}"`;
  try {
    const result = await db.transaction(async tx => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext('artifactbin.identity.trusted-sign-in'))");
      // A verifier's in-memory replay check cannot see an admission by another process.
      const receipt = hashToken(JSON.stringify([input.issuer,input.jti]));
      await tx.query(`DELETE FROM ${better('credentials')} WHERE kind='trusted_sign_in' AND expires_at<=clock_timestamp()`);
      const spent = await tx.query(`INSERT INTO ${better('credentials')}(kind,credential_hash,expires_at)
        SELECT 'trusted_sign_in',$1,to_timestamp($2) WHERE to_timestamp($2)>clock_timestamp()
        ON CONFLICT DO NOTHING RETURNING 1`, [receipt,input.exp]);
      if (!spent.rows.length) throw new Refused('replayed_token');
      const emailPerson = address ? await ensureEmailPerson(tx, address, t, better) : null;
      const person = emailPerson ?? await ensurePerson(tx, input, t, better);
      const company = await companySignInRoot(tx, t.groups, appSchema);
      if (company && (await tx.query(`SELECT 1 FROM ${t.users} WHERE id=$1 AND deployment_admission_revoked`, [person.userId])).rows.length)
        throw new Refused('deployment_admission_required');
      const enrollRoot = input.joinCompanyRoot && groups.length > 0;
      if (enrollRoot && company && !company.rootId) throw new Refused('parent_group_missing');
      const rootId = enrollRoot ? company?.rootId ?? null : null;
      let active: {groupId:string; created:boolean} | undefined;
      for (const claim of groups) {
        const group = await ensureGroup(tx,input,claim,person.userId,t);
        if (claim.name !== undefined) await tx.query(`UPDATE ${t.groups} SET name=$2 WHERE id=$1 AND name IS DISTINCT FROM $2`,[group.groupId,claim.name]);
        if (claim.handle === activeGroup) active=group;
        await tx.query(`INSERT INTO ${t.group_members}(group_id,user_id,role)
          VALUES($1,$2,'member') ON CONFLICT(group_id,user_id) DO NOTHING`,[group.groupId,person.userId]);
      }
      if (!active && (groups.length || activeGroup !== undefined)) throw new Refused('invalid_claims');
      if (admit && !await admit(person, tx)) throw new Refused('deployment_admission_required');
      if (rootId) await tx.query(`INSERT INTO ${t.group_members}(group_id,user_id,role) VALUES($1,$2,'member') ON CONFLICT (group_id,user_id) DO NOTHING`, [rootId, person.userId]);
      await tx.query(`UPDATE ${t.users} SET trusted_sign_in_group=COALESCE($2,trusted_sign_in_group),trusted_sign_in_at=now(),
        trusted_root_granted=COALESCE($3,trusted_root_granted) WHERE id=$1`, [person.userId, active?.groupId ?? null, rootId]);
      if (input.name !== undefined && (emailPerson ? emailPerson.canFillName : person.email === input.email)) await writeDisplayName(tx, t, authSchema, person.userId, input.name);
      if (address && emailPerson && !emailPerson.username) {
        const requested = person.created ? input.username ?? input.previousHandle : undefined;
        const occupied = requested && (await tx.query(`
          SELECT 1 FROM ${t.groups} WHERE handle=$1
          UNION ALL SELECT 1 FROM ${better('account')} WHERE "accountId"=$1 AND "providerId" LIKE 'trusted:%'`, [requested])).rows.length;
        await assignAvailableUsername(t, tx, person.userId, address, occupied ? undefined : requested);
      }
      return {ok: true as const, userId: person.userId, email: person.email, groupId: active?.groupId ?? null, created: {user: person.created, group: active?.created ?? false}};
    });
    return result;
  } catch (error) {
    if (error instanceof Refused) return {ok: false, refusal: error.refusal};
    throw error;
  }
}

type Tables = ReturnType<typeof identityTables>;

async function ensurePerson(tx: Queryable, input: TrustedPerson, t: Tables, better: (table: string) => string) {
  try {
    const person = await findOrCreateHandlePerson(tx, input, t, better);
    const matches = await tx.query(`SELECT 1 FROM ${t.users} u JOIN ${better('user')} a USING (id)
      WHERE u.id=$1 AND u.kind='account' AND u.email=a.email AND a."emailVerified" FOR UPDATE OF u,a`, [person.userId]);
    if (!matches.rows.length) throw new Refused('identity_projection_conflict');
    return person;
  }
  catch (error) {
    if (isUniqueViolation(error)) throw new Refused('handle_unavailable');
    throw error;
  }
}

async function findOrCreateHandlePerson(tx: Queryable, input: TrustedPerson, t: Tables, better: (table: string) => string) {
  const provider = trustedProviderId(input.issuer);
  const owner = (await tx.query<{id:string; email:string; bound:boolean}>(`
    SELECT u.id,u.email,EXISTS(SELECT 1 FROM ${better('account')} a
      WHERE a."userId"=u.id AND a."providerId"=$2 AND a."accountId"=$1) AS bound
    FROM ${t.users} u WHERE u.username=$1 FOR UPDATE`, [input.subject,provider])).rows[0];
  if (owner) {
    if (!owner.bound) throw new Refused('handle_unavailable');
    return {userId:owner.id,email:owner.email,created:false};
  }
  // A person who first authenticated by email keeps their own public username. This issuer's reserved alias
  // authenticates the same verified person even when a later token names only the stable handle.
  const alias = (await tx.query<{id:string;email:string}>(`SELECT u.id,u.email FROM ${t.handle_reservations} r
    JOIN ${t.users} u ON u.id=r.subject_id AND u.kind='account'
    JOIN ${better('user')} auth ON auth.id=u.id AND auth.email=u.email AND auth."emailVerified"
    WHERE r.handle=$1 AND r.kind=$2 FOR UPDATE OF u,auth`,[input.subject,provider])).rows[0];
  if (alias) return {userId:alias.id,email:alias.email,created:false};
  // Before host handles were fixed the person could release this name. Recover only their original binding.
  const legacy = (await tx.query<{id:string; email:string; provider:string}>(`
    SELECT u.id,u.email,a."providerId" AS provider FROM ${better('account')} a JOIN ${t.users} u ON u.id=a."userId"
    WHERE a."accountId"=$1 AND a."providerId" LIKE 'trusted:%' FOR UPDATE OF u`, [input.subject])).rows;
  if (legacy.length) {
    const person = legacy[0]!;
    if (legacy.length !== 1 || person.provider !== provider) throw new Refused('handle_unavailable');
    await reserveHandle(t,tx,input.subject,'user',person.id);
    await tx.query(`UPDATE ${t.users} SET username=$2 WHERE id=$1`,[person.id,input.subject]);
    return {userId:person.id,email:person.email,created:false};
  }
  // Nobody else may hold the handle or the address: the subject names this issuer's person, never an existing one.
  const heldAddress = (await tx.query(`SELECT 1 FROM ${better('user')} WHERE email=$1 UNION ALL SELECT 1 FROM ${t.users} WHERE email=$1`, [input.email])).rows.length > 0;
  if (heldAddress) throw new Refused('handle_unavailable');
  const userId = 'usr_' + internalId(), name = input.subject;
  await reserveHandle(t, tx, input.subject, 'user', userId);
  await tx.query(`INSERT INTO ${better('user')}(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,true,now(),now())`, [userId, name, input.email]);
  await tx.query(`INSERT INTO ${better('account')}(id,"accountId","providerId","userId","createdAt","updatedAt") VALUES($1,$2,$3,$4,now(),now())`, ['acc_' + internalId(), input.subject, provider, userId]);
  await tx.query(`INSERT INTO ${t.users}(id,email,name,username,welcome_pending) VALUES($1,$2,$3,$4,false)`, [userId, input.email, name, input.subject]);
  return {userId, email: input.email, created: true};
}

async function hasStandingHumanCredentials(tx: Queryable, better: (table: string) => string, userId: string): Promise<boolean> {
  return (await tx.query(`SELECT 1 FROM ${better('account')} WHERE "userId"=$1
    UNION ALL SELECT 1 FROM ${better('session')} WHERE "userId"=$1 AND "expiresAt">now() LIMIT 1`, [userId])).rows.length > 0;
}

/** Keep each account ID and its relationships. A verified email may select only its app owner. */
async function ensureEmailPerson(tx: Queryable, address: string, t: Tables, better: (table: string) => string) {
  type AppPerson = {id:string; kind:string; name:string|null; email:string|null; username:string|null};
  type AuthPerson = {id:string; name:string; email:string; emailVerified:boolean};
  // Profile edits also lock the app row before the Better Auth row.
  const profiles = (await tx.query<AppPerson>(`SELECT id,kind,name,email,username FROM ${t.users}
    WHERE lower(email)=$1 OR id IN (SELECT id FROM ${better('user')} WHERE lower(email)=$1)
    ORDER BY id FOR UPDATE`, [address])).rows;
  const appMatches = profiles.filter(row => row.email?.toLowerCase() === address);
  const appOwner = appMatches[0];
  const authRows = (await tx.query<AuthPerson>(`SELECT id,name,email,"emailVerified" FROM ${better('user')}
    WHERE lower(email)=$1 OR id=$2 ORDER BY id FOR UPDATE`, [address,appOwner?.id ?? null])).rows;
  const authMatches = authRows.filter(row => row.email.toLowerCase() === address);
  const authOwner = authMatches[0];
  const canonicalAuth = appOwner ? authRows.find(row => row.id === appOwner.id) : authOwner;
  const profile = appOwner ?? profiles.find(row => row.id === authOwner?.id);
  if (appMatches.length > 1 || authMatches.length > 1 ||
    (profile && (profile.kind !== 'account' || (profile.email !== null && profile.email.toLowerCase() !== address))) ||
    (canonicalAuth && canonicalAuth.email.toLowerCase() !== address)) throw new Refused('identity_projection_conflict');

  const userId = profile?.id ?? canonicalAuth?.id ?? 'usr_' + internalId();
  if (authOwner && authOwner.id !== userId) {
    const displaced = profiles.find(row => row.id === authOwner.id);
    if (displaced && displaced.kind !== 'account') throw new Refused('identity_projection_conflict');
    let replacement = internalId() + '@detached.trusted-issuer.invalid';
    let verified = false;
    if (displaced?.email) {
      // An issuer binding proves its own synthetic address. A second real address on the other profile
      // gives no evidence that the other account's existing credentials control that mailbox.
      const bindings = (await tx.query<{issuer:string; subject:string}>(`SELECT substring("providerId" FROM 9) AS issuer, "accountId" AS subject
        FROM ${better('account')} WHERE "userId"=$1 AND "providerId" LIKE 'trusted:%'`, [authOwner.id])).rows;
      const issuerAddress = bindings.some(binding => isValidHandle(binding.subject) && trustedEmailOf(binding.issuer,binding.subject) === displaced.email);
      const alternateAddress = issuerAddress ? displaced.email : trustedSubjectEmail(displaced.email);
      if (!alternateAddress || (!issuerAddress && await hasStandingHumanCredentials(tx, better, authOwner.id)) ||
        (await tx.query(`SELECT 1 FROM ${better('user')} WHERE lower(email)=$1
          UNION ALL SELECT 1 FROM ${t.users} WHERE lower(email)=$1 AND id<>$2 LIMIT 1`, [alternateAddress,authOwner.id])).rows.length)
        throw new Refused('identity_projection_conflict');
      replacement = alternateAddress;
      verified = issuerAddress && authOwner.emailVerified;
    }
    await tx.query(`UPDATE ${better('user')} SET email=$2,"emailVerified"=$3,"updatedAt"=now() WHERE id=$1`,
      [authOwner.id,replacement,verified]);
    // Better Auth's mailed change links identify their source by email. A link issued for the former
    // holder must expire without ever operating on the new holder of that address.
    await tx.query(`INSERT INTO ${better('credentials')}(kind,credential_hash,created_at,expires_at)
      VALUES('trusted_email_rebound',$1,clock_timestamp(),clock_timestamp()+$2*interval '1 second')
      ON CONFLICT(kind,credential_hash) DO UPDATE SET created_at=EXCLUDED.created_at,expires_at=EXCLUDED.expires_at`, [hashToken(address),EMAIL_LINK_TTL_SECONDS+1]);
  }
  if (!canonicalAuth) await tx.query(`INSERT INTO ${better('user')}(id,name,email,"emailVerified","createdAt","updatedAt")
    VALUES($1,$2,$3,true,now(),now())`, [userId,profile?.name ?? '',address]);
  else {
    // A signed mailbox proof cannot vouch for provider links or sessions created before it was verified.
    if (!canonicalAuth.emailVerified && await hasStandingHumanCredentials(tx, better, userId))
      throw new Refused('identity_projection_conflict');
    if (!canonicalAuth.emailVerified || canonicalAuth.email !== address) await tx.query(
      `UPDATE ${better('user')} SET email=$2,"emailVerified"=true,"updatedAt"=now() WHERE id=$1`, [userId,address]);
  }
  if (!profile) await tx.query(`INSERT INTO ${t.users}(id,email,name,welcome_pending)
    VALUES($1,$2,$3,false)`, [userId,address,canonicalAuth?.name || null]);
  else if (profile.email !== address) await tx.query(`UPDATE ${t.users} SET email=$2 WHERE id=$1`, [userId,address]);
  return {userId, email:address, username:profile?.username, created:!canonicalAuth && !profile, canFillName:!profile?.name?.trim() && !canonicalAuth?.name.trim()};
}

/** Read the live ancestry under the same hierarchy lock that serializes group moves. */
async function signedParent(tx: Queryable, t: Tables, path: string[], ceiling: string) {
  if (!ceiling || !path.length) throw new Refused('group_conflict');
  await tx.query(`INSERT INTO ${t.group_hierarchy}(id,revision) VALUES('installation',0) ON CONFLICT DO NOTHING`);
  await tx.query(`SELECT id FROM ${t.group_hierarchy} WHERE id='installation' FOR UPDATE`);
  const bounds = (await tx.query<{id:string}>(`SELECT id FROM ${t.groups}
    WHERE (id=$1 OR handle=$1) AND deleted_at IS NULL`, [ceiling])).rows;
  if (bounds.length !== 1) throw new Refused('parent_group_missing');
  const chain = (await tx.query<{id:string;handle:string}>(`WITH RECURSIVE ancestors AS (
    SELECT id,handle,parent_id,0 AS depth FROM ${t.groups} WHERE handle=$1 AND deleted_at IS NULL
    UNION ALL SELECT g.id,g.handle,g.parent_id,a.depth+1 FROM ancestors a
    JOIN ${t.groups} g ON g.id=a.parent_id WHERE g.deleted_at IS NULL AND a.depth<10000
  ) SELECT id,handle FROM ancestors ORDER BY depth`, [path.at(-1)])).rows;
  const top = chain.findIndex(group => group.id === bounds[0]!.id);
  if (top < path.length-1 || path.some((handle,i) => handle !== chain[path.length-1-i]?.handle)) throw new Refused('group_conflict');
  return chain[0]!.id;
}

async function ensureGroup(tx: Queryable, input: TrustedPerson, claim: TrustedGroup, userId: string, t: Tables) {
  const parentId = await signedParent(tx,t,claim.parentHandles,input.parentGroup);
  const existing = (await tx.query<{id: string; parent_id:string|null; deleted_at: string | null; trusted_issuer: string | null; tenancy_id: string | null}>(
    `SELECT id,parent_id,deleted_at,trusted_issuer,tenancy_id FROM ${t.groups} WHERE handle=$1 FOR UPDATE`, [claim.handle])).rows[0];
  if (existing) {
    if (existing.deleted_at || existing.trusted_issuer !== input.issuer || existing.parent_id !== parentId) throw new Refused('group_conflict');
    // A collapsed handle (../identity/trusted-issuers) never moves a group to another tenant: it may be another signed handle's group.
    if (claim.collapsed && existing.tenancy_id !== claim.tenancyId) throw new Refused('group_conflict');
    if (existing.tenancy_id !== claim.tenancyId) {
      await tx.query(`UPDATE ${t.groups} SET tenancy_id=$2 WHERE id=$1`, [existing.id, claim.tenancyId]);
      await tx.query(`INSERT INTO ${t.host_tenancy_changes}(group_id,issuer,person_id,previous_tenancy_id,tenancy_id)
        VALUES($1,$2,$3,$4,$5)`, [existing.id, existing.trusted_issuer, userId, existing.tenancy_id, claim.tenancyId]);
    }
    return {groupId: existing.id, created: false};
  }
  // A new group is a topology change: the hierarchy revision moves first, as for every create.
  await tx.query(`INSERT INTO ${t.group_hierarchy} AS h (id,revision) VALUES('installation',1) ON CONFLICT (id) DO UPDATE SET revision=h.revision+1`);
  const groupId = 'grp_' + internalId();
  try { await reserveHandle(t, tx, claim.handle, 'group', groupId); } catch (error) { if (isUniqueViolation(error)) throw new Refused('group_conflict'); throw error; }
  await tx.query(`INSERT INTO ${t.groups}(id,handle,name,description,created_by,parent_id,trusted_issuer,tenancy_id) VALUES($1,$2,$2,'',$3,$4,$5,$6)`,
    [groupId, claim.handle, userId, parentId, input.issuer, claim.tenancyId]);
  return {groupId, created: true};
}
