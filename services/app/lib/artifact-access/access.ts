/**
 * THE ACCESS RULE IN JAVASCRIPT: ownership, the role lattice and the host's document-editor grant, decided from a row
 * and the facts (./access-facts). `./scopes` is the same rule in SQL; lib/artifacts `canReadArtifact` is the one
 * read decision every serving path makes with it. Every function decides on the row's effective access row
 * (./leader `accessOf`): a follower's leader's, so each takes `leader_id` and throws for a follower loaded without it.
 */
import type { AccessActor } from '@/lib/accounts';
import { isLinkOnlyKind } from '@/lib/user-kinds';
import { liveAccessFacts, type AccessFacts } from './access-facts';
import type { ArtifactRow } from './scopes';
import { accessOf, type Led } from './leader';
import { ANONYMOUS_CEILING, canEdit, capRole, maxRole, type ArtifactRole } from '@artifactbin/contracts/sharing';

/** Does this actor OWN the row — pure, the account by user_id, a bare token by token_id. */
export function ownsArtifact(given: Pick<ArtifactRow, 'user_id' | 'token_id'> & Partial<Pick<ArtifactRow,'group_id'>> & Led, actor: AccessActor): boolean {
  const row = accessOf(given);
  // A group's sign-in owns nothing: ownership of a group's page is its Admins', and it is never one.
  if(actor.principalGroup)return false;
  if (row.group_id) return !!actor.groupId && actor.groupId===row.group_id;
  if (row.user_id) return !!actor.userId && row.user_id === actor.userId;
  return holdsCreatingToken(row, actor);
}

/** Does this actor hold the token that created the row? A null token never matches: anonymous and browser
 * actors carry `tokenId: null`, and so can rows (imported or account-anchored), so a bare equality admits them. Never
 * while acting (contracts acting): a group-owned row keeps its creator's token, and a request at a lower role is
 * decided by that role's access rule alone, as ./scopes `ownerPredicate` decides it (no token-owned row while acting). */
export function holdsCreatingToken(given: Pick<ArtifactRow, 'token_id'> & Led, actor: Pick<AccessActor, 'tokenId' | 'principalGroup' | 'acting'>): boolean {
  // A follower's creating token is its leader's: the one that made the row itself admits nothing while it follows.
  const row = accessOf(given);
  return !actor.principalGroup && !actor.acting && !!actor.tokenId && row.token_id === actor.tokenId;
}


/**
 * The role this actor holds WITHOUT the link — ownership, or a share naming
 * them personally. The other half of `effectiveRole`, and it is separate
 * because one question in the product needs it alone: a LISTING.
 *
 * `unlisted` means "reads like public, listed nowhere", so a listing may not
 * be built from "may this viewer read it" — the link is exactly what an
 * unlisted row grants and exactly what a listing must not honour
 * (lib/folders childrenTableFor). Holding the address is not a relationship
 * to the row; ownership and an invitation are.
 *
 * Ownership short-circuits, so the share lookup is a query the owner's every
 * request would otherwise pay for.
 */
export async function roleWithoutLink(
  given: Pick<ArtifactRow, 'id' | 'user_id' | 'token_id'> & Partial<Pick<ArtifactRow,'format'|'group_id'>> & Led,
  actor: AccessActor,
  facts: AccessFacts = liveAccessFacts(actor),
): Promise<ArtifactRole> {
  const row = accessOf(given);
  if (ownsArtifact(row, actor)) return 'owner';
  let groupRole:ArtifactRole='none';
  if (row.group_id) {
    // Ownership is an admin of the owning group, directly or through an ancestor (`groupRole`); its audience (a member
    // of it or of a subgroup) reads.
    const role = await facts.groupRole(row.group_id);
    if(role==='admin')return 'owner';
    if(role==='editor')groupRole='editor';
    else if(role==='member'||await facts.groupAudience(row.group_id))groupRole='viewer';
  }
  // A NAMED share can never reach a guest or a test user: neither has an email
  // for an invitation to be addressed to, and neither is the kind of identity
  // an account invites. They reach a stranger's document through the LINK or
  // not at all (lib/user-kinds).
  if (isLinkOnlyKind(await facts.userKind(actor.userId))) return groupRole;
  return maxRole(groupRole,await namedRoleFor(row, actor, facts),await facts.groupShareRole(row.id));
}

/**
 * THE ONE ACCESS DECISION — what this actor may do with this row, as a single
 * value on the lattice (@artifactbin/contracts sharing). Read-access is `canRead` of it, the
 * page chrome is `canEdit`/`canAnnotate` of it, and the reader/owner serving
 * split is a comparison against it.
 *
 * It is the MAX of the three independent ways a role can arrive:
 *   - ownership       — the account, or the bare token that created it;
 *   - a named share   — artifact_shares, by resolved user id or unresolved email;
 *   - the LINK        — what a stranger holding the address gets.
 *
 * `facts` is where the decision reads groups, kinds and shares (lib/artifact-access access facts): the
 * database, one lookup at a time, unless a caller deciding many rows preloaded them.
 */
export async function effectiveRole(
  given: Pick<ArtifactRow, 'id' | 'user_id' | 'token_id' | 'visibility' | 'link_role'> & Partial<Pick<ArtifactRow,'format'|'group_id'>> & Led,
  actor: AccessActor,
  facts: AccessFacts = liveAccessFacts(actor),
): Promise<ArtifactRole> {
  const row = accessOf(given);
  const held = await roleWithoutLink(row, actor, facts);
  if (held === 'owner') return 'owner';
  // THE ANONYMOUS CEILING applies to the LINK only, never to a named share:
  // being invited by address is itself an account-shaped act, while holding a
  // URL is not. Without an account there is nothing to attribute a write to. A group's sign-in is a member of its
  // group, as an account is: the link reaches it in full, its acts are attributed to the group.
  const account = (!!actor.userId || !!actor.principalGroup) && await reachesAsAccount(row, actor, facts);
  const byLink = account ? linkRoleOf(row) : capRole(linkRoleOf(row), ANONYMOUS_CEILING);
  return maxRole(byLink, account && documentEditorReaches(row, actor) ? 'editor' : 'none', held);
}

/**
 * May this actor change who reaches the row (visibility, link role, shares, dataset access and policy): edit access
 * held WITHOUT the link, so never an editor link and never the host's document-editor grant (neither is part of
 * `roleWithoutLink`). The mirror of ./scopes `sharingScope`.
 */
export async function managesSharing(
  row: Pick<ArtifactRow, 'id' | 'user_id' | 'token_id'> & Partial<Pick<ArtifactRow, 'format' | 'group_id'>> & Led,
  actor: AccessActor,
  facts: AccessFacts = liveAccessFacts(actor),
): Promise<boolean> {
  return canEdit(await roleWithoutLink(row, actor, facts));
}

/**
 * Does the LINK grant this actor its full role, or only the anonymous ceiling?
 *
 * An ACCOUNT: yes. A guest: never — holding a URL is not an account-shaped act.
 * A TEST USER: only inside the sandbox, toward an artifact another test user
 * owns, which is what makes it a full user in there and a guest out here
 * (lib/user-kinds, the same rule the SQL scopes read).
 */
export async function reachesAsAccount(given: Pick<ArtifactRow, 'user_id'> & Led, actor: AccessActor, facts: AccessFacts): Promise<boolean> {
  const row = accessOf(given);
  const kind = await facts.userKind(actor.userId);
  if (kind === null || kind === 'account') return true;
  if (kind !== 'testuser') return false;
  return await facts.userKind(row.user_id) === 'testuser';
}

/**
 * THE HOST'S DOCUMENT-EDITOR GRANT (production: ADMIN__EMAILS), decided once per request by the resolver
 * (`actor.documentEditor`) and applied HERE and in the SQL scopes (./scopes `scopeAtLeast`) by
 * one rule: it reaches exactly what a link could reach — a page document that is not private — and makes
 * the holder its editor. Never a private artifact of any kind, never a dataset, never ownership (delete,
 * sharing). Like the link, it lists nothing: a listing reads `roleWithoutLink`, which this is not part of.
 */
export function documentEditorReaches(given: Partial<Pick<ArtifactRow, 'format' | 'visibility'>> & Led, actor: Pick<AccessActor, 'documentEditor' | 'acting'>): boolean {
  // The row's own format (a dataset following a page is never a page), the effective visibility.
  const row = accessOf(given);
  // Never while acting in one group (contracts acting): a seat on a group holds no host grant (./scopes `actingScope`).
  return actor.documentEditor && !actor.acting && row.format === 'html' && row.visibility !== undefined && row.visibility !== 'private';
}

/**
 * What the LINK alone grants — everyone who holds the address and nothing else.
 *
 * TWO independent facts, and `visibility` gates the column above it: visibility
 * answers REACH (may the address get you in at all), `link_role` answers what
 * you may DO once it has. So a `private` document grants nothing no matter what
 * the column holds — which is what lets the setting be REMEMBERED across a trip
 * through `private` rather than silently reset.
 *
 * NULL reads as `viewer`.
 */
export function linkRoleOf(given: Pick<ArtifactRow, 'visibility' | 'link_role'> & Led): ArtifactRole {
  const row = accessOf(given);
  if (row.visibility === 'private') return 'none';
  return row.link_role ?? 'viewer';
}

/**
 * What the SHARE LIST grants this actor. An anonymous token has no address and
 * no account, so it can never be named — it returns `none` without a query.
 *
 * The predicate is the union of the two the old pair used: a share matches by
 * its RESOLVED user id first, and by email only while still unresolved —
 * either the address this session carries, or the account's own, so an agent
 * arriving with a token (and therefore no session address) still reaches what
 * its person was invited to.
 */
async function namedRoleFor(
  row: Pick<ArtifactRow, 'id'>,
  actor: AccessActor,
  facts: AccessFacts,
): Promise<ArtifactRole> {
  if (!actor.userId) return 'none';
  return facts.namedRole(row.id);
}
