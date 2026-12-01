/**
 * THE ACTOR TYPES: who is asking, as identity knows it. Resource policy (lib/artifact-access,
 * grants, membership) reads `AccessActor`; nothing here decides what an actor may do.
 */
import type { Credential, GroupActorRole } from '@artifactbin/contracts/actor';
import type { ActingRole } from '@artifactbin/contracts/acting';

/**
 * THE ACTOR every access decision reads: ownership, shares, the link, the SQL scopes, dataset grants and
 * notification authority. Every field is REQUIRED (null is a value, absence is a compile error), so a
 * literal that drops one does not compile: pass the resolved identity through instead of rebuilding it.
 *
 * Exactly two constructors: `resolveRequestIdentity` (lib/authentication request-identity) for a request, and
 * `identityForUser` below for a principal the server rebuilds from its own rows.
 */
export interface AccessActor {
  /** The account, or null for a bare token (or nobody). */
  userId: string | null;
  /** The presented token's id, for token-scope ownership. Null for an account session and for nobody. */
  tokenId: string | null;
  /**
   * The address this credential carries. Consulted ONLY to match a share that is still unresolved
   * (lib/artifact-access/access-facts `sessionEmail`) — the moment one matches it is stamped with the user id
   * and matched by that forever after. Email is an attribute, never an identity key.
   */
  email: string | null;
  /**
   * The host's document-editor grant (production: ADMIN__EMAILS), decided ONCE by the resolver from
   * verified claims. It reaches only page documents that are not private (lib/artifact-access).
   */
  documentEditor: boolean;
  /** Server-only saved artifact owner, for author reference resolution. Never request input. */
  groupId?: string | null;
  /**
   * AN AGENT SIGNED IN AS A GROUP (contracts `GroupActor`, identity-service `GROUP_SIGN_IN_RULE`): set only then, and
   * then `userId`, `tokenId` and `email` are null, so no reading of the actor as a person or as an unowned token
   * applies. Its access is scoped to its group and the doors in server/group-admission.
   */
  principalGroup?: GroupPrincipal | null;
  /**
   * A PERSON ACTING AT A LOWER ROLE IN ONE GROUP (contracts acting): set only on a person's own request, by the request
   * resolver (lib/authentication request-identity), once it has checked the group is live and in the person's reach.
   * Every group fact is then that person's as a direct `role` of `groupId` and of nothing else (lib/artifact-access
   * acting facts and scopes, lib/groups `actorGroupRole`); their own pages, named shares and account are unchanged.
   */
  acting?: ActingGrant | null;
}

/** The one group a person's request acts in, and at what role. */
export interface ActingGrant { groupId: string; role: ActingRole }

/** The same actor deciding as the person without acting: what a refusal is compared against (`acting_role`). */
export const withoutActing = <T extends AccessActor>(actor: T): T => actor.acting ? { ...actor, acting: null } : actor;

/** A key part naming the acting grant, '' without one: every per-actor cache key carries it beside the person. */
export const actingKey = (actor: Pick<AccessActor, 'acting'>): string => actor.acting ? `acting:${actor.acting.groupId}:${actor.acting.role}` : '';

/**
 * The group a sign-in acts as, at its level, with the sign-in's own token row (attribution, never ownership) and the
 * person who authorised it (`issuedBy`, never the principal).
 */
export interface GroupPrincipal { id: string; role: GroupActorRole; tokenId: string; issuedBy: string }

/**
 * One request's resolved identity: the actor, plus how it proved itself. `credential` keys the same-site
 * guard (a cookie-borne write must be same-site; a bearer never is); `emailVerified` is the
 * verified-email claim AS THIS DOOR ADMITTED IT (null when the credential carries none, or a browser
 * session's scripted browser), kept only so a pages ticket can carry the claim across origins — access
 * code reads `documentEditor`, never this.
 */
export interface RequestIdentity extends AccessActor {
  sessionId?:string;
  credential: Credential;
  emailVerified: boolean | null;
}

/**
 * The same actor, holding a token: what creating, the per-token quotas and web imports are charged to. Every
 * token-door identity is one (`withTokenAuth`), and an account session becomes one by minting its own token.
 */
export type PublicationActor = AccessActor & ({tokenId:string}|{principalGroup:GroupPrincipal});

export type TokenHoldingActor = AccessActor & { tokenId: string };

/**
 * The account a write is scoped to: the user, else the bare token, else for a group's sign-in the group principal
 * (`group:<id>:<level>`, never its rotating token). Nobody owns nothing, so nobody is refused.
 */
export function accountOf(actor: Pick<AccessActor, 'userId' | 'tokenId' | 'principalGroup'>): string {
  if (actor.principalGroup) return principalKey(actor.principalGroup);
  const account = actor.userId ?? actor.tokenId;
  if (!account) throw new Error('an actor with neither an account nor a token owns nothing');
  return account;
}

/** Nobody: no account, no token, no grant. */
export const ANONYMOUS_ACTOR: AccessActor = Object.freeze({ userId: null, tokenId: null, email: null, documentEditor: false });

/** Nobody, as a request's identity. */
export const NO_IDENTITY: RequestIdentity = Object.freeze({ ...ANONYMOUS_ACTOR, credential: 'none', emailVerified: null });

/**
 * A principal the server rebuilds from its own rows (a notification recipient, a runner's user, a document's
 * author, a membership target) rather than from a request. No verified claim exists there, so the host's
 * document-editor grant never applies.
 */
export function identityForUser(userId: string | null, tokenId: string, email?: string | null): TokenHoldingActor;
export function identityForUser(userId: string | null, tokenId?: string | null, email?: string | null): AccessActor;
export function identityForUser(userId: string | null, tokenId: string | null = null, email: string | null = null): AccessActor {
  return { userId, tokenId, email, documentEditor: false };
}

/** The stable key a group principal is counted, charged and remembered under: its group and level, never a token id. */
export const principalKey = (principal: Pick<GroupPrincipal, 'id' | 'role'>): string => `group:${principal.id}:${principal.role}`;
