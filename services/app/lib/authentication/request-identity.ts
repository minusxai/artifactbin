/**
 * ONE REQUEST, ONE IDENTITY. Every credential a request can carry is resolved HERE, into one
 * `RequestIdentity`, and every door (`withTokenAuth`, `requestOrSessionActor`, `sessionActor`,
 * `browserActor`, `auth()`) is a thin policy over it: which credentials it admits, how it treats a
 * dry run, and what it answers with. Handlers receive the identity whole and pass it on unchanged.
 *
 * The credentials, in the order they are tried:
 *
 *  - an EXPLICIT BEARER (`Authorization`, token and request doors): the app resolves the token itself. A
 *    bearer that does not resolve is a refusal, never a fall back to a cookie identity. Proxy claims
 *    (address, verified flag) are attached only when they name this very token and account.
 *  - the PROXY-ATTACHED actor (`attachActor`, a WeakMap no header can forge): an account session, a bearer
 *    the proxy resolved, a pages-host agent cookie or a pages session, the browser-session transport, and
 *    the app's own internal re-entries (runner, hosted comments).
 *  - DIRECT MODE (no proxy): the account session `auth()` names (the test seam `overrideSession`).
 *
 * AN AGENT SIGNED IN AS A GROUP (contracts `GroupActor`) resolves here, at either door, to an identity with no person
 * and no token of its own (`principalGroup`: lib/accounts actors), and only while its sign-in is live by the identity
 * views' rule (`liveGroupSignIn`, read again on every resolution and re-check). No profile, invitation, deployment
 * admission or hosted authority is a person's to apply to it; the sign-in's row is touched for attribution. Only the
 * routes server/group-admission admits ever see it.
 *
 * The host's document-editor policy is evaluated here, ONCE, from verified claims only (a session or a
 * bearer, never under the browser-session header, never for an agent cookie or a direct session), and
 * recorded as `documentEditor`; nothing downstream sees a claim.
 *
 * ACTING AT A LOWER ROLE (contracts acting, `X-Artifactbin-Acting`): applied here, at every door, to a person's own
 * request alone (an account session, or a bearer of theirs that is not a browser session's scripted browser), once the
 * named group is live and in their reach (a seat on it, or Admin of it through an ancestor: lib/groups `getGroupRole`;
 * for `role=admin`, their own role there is Admin),
 * re-read on every resolution and re-check. The identity then carries `acting` and no host document-editor grant. On a
 * document's own origin a pages session the frame was asked for while acting carries the same grant (the request's pages
 * mark, lib/accounts/pages-sessions), applied and checked here the same way; there a grant that no longer stands, or a
 * header beside it, reads as no one. A
 * header that cannot be applied resolves to `acting-invalid`: the token door answers 400 `ACTING_INVALID`, every other
 * door no one (the app's edge has already answered 400: server/acting-admission).
 *
 * MEMOISED per request (`answeredOnce`, lib/accounts tokens), so the side effects — token touch, profile
 * sync, invitations, guest merge, admission, hosted refusal — run once however many times a request asks.
 * Only while the request is the current one (the server runs every handler inside `runWithRequest`), and
 * forgotten with the request's other credential answers whenever it writes a token row. A route that
 * re-checks access mid-run (a long query) asks with `revalidate`: no memo, no side effects.
 */
import { BROWSER_SESSION_HEADER } from '@artifactbin/contracts/browser-sessions';
import { ACTING_HEADER, ACTING_INVALID, ACTING_ROLES, parseActing } from '@artifactbin/contracts/acting';
import { CREDENTIALS, isGroupActor, type Credential } from '@artifactbin/contracts/actor';
import { actorOf } from '@artifactbin/utils/upstream';
import { admitDeploymentIdentity } from '../deployment';
import { acceptGroupInvitations, getGroupRole } from '../groups';
import { pagesRequestOf } from '../http';
import { identifyClient, ARTIFACTBIN_AGENT_HEADER, type Harness } from '../accounts';
import { currentRequest } from '../platform';
import { DuplicateProfileEmail, NO_IDENTITY, answeredOnce, noteRequestActing, liveGroupSignIn, recordBearerUse, resolveToken, resolveTokenById, syncProfile, touchToken, type GroupPrincipal, type RequestIdentity } from '@/lib/accounts';
import { canAuthenticateUser } from '../user-kinds';
import { hasDocumentEditorAccess } from './document-editor';
import { hostedRequestAdmission } from './request-authority';
import { auth } from './session';

/**
 * The door asking. `token`: `withTokenAuth`, a token required, dry runs leave no trace. `request`: an
 * explicit bearer first, then the browser's credentials, dry runs deliberately ignored (see
 * `requestOrSessionActor`). `session`: the browser's credentials only (a bearer reaches it as the proxy's
 * attached actor).
 */
export type Door = 'token' | 'request' | 'session';

export interface ResolveOptions {
  /** Token door: an explicit `X-Artifactbin-Dry-Run` GET/HEAD — no touch, no client memory, no profile write. */
  dryRun?: boolean;
  /** Token door: a read-only route — no touch, no client memory (the profile row is still written). */
  readOnly?: boolean;
  /** Session door: the proxy's attached actor only, never direct mode (`auth()`). */
  headerOnly?: boolean;
  /** A mid-request access re-check: bypass the memo and run no side effects. */
  revalidate?: boolean;
}

export type IdentityResolution =
  | { kind: 'identity'; identity: RequestIdentity; clientHarness: Harness | null }
  /** An explicit bearer that names no live token: the token door's uniform 401. */
  | { kind: 'bearer-invalid' }
  /** The hosted request authority refused (or deferred) an explicit bearer on the token door. */
  | { kind: 'refused'; response: Response }
  /** An acting header this identity cannot act with (see the header): 400 at the token door, no one elsewhere. */
  | { kind: 'acting-invalid' };

const nobody = (): IdentityResolution => ({ kind: 'identity', identity: NO_IDENTITY, clientHarness: null });

export async function resolveRequestIdentity(request: Request | undefined, door: Door, options: ResolveOptions = {}): Promise<IdentityResolution> {
  const carrying = request ?? currentRequest() ?? undefined;
  const effects = !options.revalidate;
  if (door !== 'session' && carrying) {
    const presented = explicitBearer(carrying);
    if (presented !== null) {
      const variant = door === 'token' ? `token:${options.dryRun ? 'd' : ''}${options.readOnly ? 'r' : ''}` : 'request';
      return withActing(carrying, await remembered(carrying, `bearer:${variant}`, effects, () => bearerIdentity(carrying, presented, door, { ...options, effects })), effects);
    }
  }
  return withActing(carrying, await sessionIdentity(carrying, options.headerOnly === true, effects), effects);
}

/** The 400 a header that cannot be applied answers (contracts acting). */
export const actingInvalid = (): Response => new Response(JSON.stringify({ error: ACTING_INVALID, message: 'X-Artifactbin-Acting needs a person\'s own request and "<group id>; role=member" for a group they belong to or administer, or "<group id>; role=admin" for one they administer.' }), { status: 400, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

/**
 * The resolved identity with the request's acting header applied (the module header): unchanged without one;
 * `acting-invalid` for a header this identity cannot act with. Its reach is read now (memoised with the request's
 * other answers, never on a re-check), so a seat lost since refuses the next request.
 */
async function withActing(request: Request | undefined, resolution: IdentityResolution, effects: boolean): Promise<IdentityResolution> {
  const value = request?.headers.get(ACTING_HEADER) ?? null;
  // A pages session the frame was asked for while acting (lib/accounts/pages-sessions), on its document's origin: applied
  // as the header is, and checked as the header is. Nothing there may change or shed it: a header beside it is invalid, and
  // a grant that no longer stands reads as no one, never as the person in full.
  const held = request ? pagesRequestOf(request)?.acting ?? null : null;
  if ((value === null && !held) || resolution.kind === 'bearer-invalid' || resolution.kind === 'refused') return resolution;
  if (resolution.kind !== 'identity') return resolution;
  const invalid = (): IdentityResolution => held ? nobody() : { kind: 'acting-invalid' };
  if (held && value !== null) return { kind: 'acting-invalid' };
  const identity = resolution.identity, asked = held ? { groupId: held.groupId, role: held.role } : parseActing(value!), userId = identity.userId;
  const person = !!userId && !identity.principalGroup && (identity.credential === 'session' || identity.credential === 'bearer') && !request!.headers.has(BROWSER_SESSION_HEADER);
  // The access scopes bind the person and the group as one space-separated value (lib/artifact-access `actingReader`):
  // an account id holding whitespace could not be split back, so it never acts.
  if (!asked || !person || /\s/.test(userId) || !(ACTING_ROLES as readonly string[]).includes(asked.role)) return invalid();
  const ask = () => getGroupRole(userId, asked.groupId);
  const role = effects && request === currentRequest() ? await answeredOnce(`acting:${userId}:${asked.groupId}`, ask) : await ask();
  // It only lowers: acting as an Admin needs the person's own Admin there (directly or through an ancestor).
  if (!role || (asked.role === 'admin' && role !== 'admin')) return invalid();
  if (request === currentRequest()) noteRequestActing(userId, asked);
  return { ...resolution, identity: { ...identity, documentEditor: false, acting: { groupId: asked.groupId, role: asked.role } } };
}

/** The memo: the current request's, unless this is a re-check. */
function remembered(request: Request | undefined, key: string, effects: boolean, resolve: () => Promise<IdentityResolution>): Promise<IdentityResolution> {
  return effects && request && request === currentRequest() ? answeredOnce(`identity:${key}`, resolve) : resolve();
}

/** Any `Authorization` header is an explicit credential; its bearer token, or null without the header. */
function explicitBearer(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (header === null) return null;
  const presented = header.replace(/^Bearer\s+/i, '').trim();
  return presented || null;
}

/** The one place a claim becomes an identity, and the host policy is asked. */
function identityOf(claims: { userId: string | null; tokenId: string | null; email: string | null; emailVerified: boolean | null }, credential: Credential): RequestIdentity {
  const { userId, tokenId, email, emailVerified } = claims;
  const documentEditor = emailVerified !== null && hasDocumentEditorAccess({ userId, email, emailVerified });
  return { userId, tokenId, email, emailVerified, documentEditor, credential };
}

// ── The explicit bearer ──────────────────────────────────────────────────────

/** A group's sign-in as an identity: no person, no token of its own, the principal its access rule reads. */
function groupIdentity(principal: GroupPrincipal): RequestIdentity {
  return { userId: null, tokenId: null, email: null, emailVerified: null, documentEditor: false, credential: 'bearer', principalGroup: principal };
}

/** A group's sign-in, re-read live by its token id; its touch is the only side effect. */
async function groupResolution(tokenId: string, expected: { id: string; role: string } | null, effects: boolean): Promise<IdentityResolution | null> {
  const live = await liveGroupSignIn(tokenId);
  if (!live || (expected && (live.id !== expected.id || live.role !== expected.role))) return null;
  if (effects) await touchToken(tokenId);
  return { kind: 'identity', identity: groupIdentity({ ...live, tokenId }), clientHarness: null };
}

async function bearerIdentity(request: Request, presented: string, door: 'token' | 'request', options: ResolveOptions & { effects: boolean }): Promise<IdentityResolution> {
  // A trusted identity owner refusal must survive app-owned token resolution.
  const claims = actorOf(request);
  if(claims?.credential==='none')return door==='token'?{kind:'bearer-invalid'}:nobody();
  const lookup = { revalidate: !options.effects };
  const token = await resolveToken(presented, lookup);
  if (!token) return door === 'token' ? { kind: 'bearer-invalid' } : nobody();
  if (token.group) {
    // Only with the identity host's own actor for this very sign-in: a raw group bearer on a direct app listener is no one.
    const matchedGroup = isGroupActor(claims) && claims.tokenId === token.id && !request.headers.has(BROWSER_SESSION_HEADER);
    const resolved = matchedGroup ? await groupResolution(token.id, { id: claims.principalGroupId, role: claims.principalGroupRole }, options.effects) : null;
    return resolved ?? (door === 'token' ? { kind: 'bearer-invalid' } : nobody());
  }
  // The proxy's claims belong to this credential only when they name this very token and account, and never
  // for a browser session's scripted browser (which holds a token, not a verified login).
  const matched = !request.headers.has(BROWSER_SESSION_HEADER) && claims?.credential === 'bearer' && !!token.userId
    && claims.userId === token.userId && claims.tokenId === token.id;
  // Scoped OAuth candidates are private until auth publishes their family membership.
  // A raw bearer on a direct app listener cannot bypass that owner's fence.
  if(token.audience&&!matched)return door==='token'?{kind:'bearer-invalid'}:nobody();
  const identity = identityOf({
    userId: token.userId,
    tokenId: token.id,
    email: matched ? claims.email ?? null : null,
    emailVerified: matched ? claims.emailVerified === true : null,
  }, 'bearer');
  const { refusal: refused, touchDue } = await hostedRequestAdmission(token.userId, token.id, lookup);
  if (refused) return door === 'token' ? { kind: 'refused', response: refused } : nobody();
  let clientHarness = token.clientHarness;
  if (options.effects) {
    // The token door's convention: an explicit dry run is a QUESTION and leaves no trace; a read-only route
    // is an ordinary visit and still writes the profile row the share predicates read. The request door has
    // no dry-run notion at all (`requestOrSessionActor`).
    const dryRun = door === 'token' && options.dryRun === true;
    if (!dryRun) await syncBearerProfile(identity);
    if (door === 'request' || !(dryRun || options.readOnly)) {
      const declared = door === 'token' ? identifyClient({ agentHeader: request.headers.get(ARTIFACTBIN_AGENT_HEADER) }) : null;
      const declaredHarness = declared?.source === 'agent-header' ? declared.harness : null;
      await recordBearerUse(token.id, touchDue, declaredHarness);
      // A declaration is effective on this call as well as on later stateless ones.
      clientHarness = declaredHarness ?? clientHarness;
    }
  }
  return { kind: 'identity', identity, clientHarness };
}

/**
 * The app's own `users` row for a BEARER caller, from the proxy's claims.
 *
 * The row is what every SQL share predicate reads an invitation through: `artifact_shares` holds the invited
 * ADDRESS, and while the share is still unresolved `lib/artifacts` matches it as
 * `(SELECT email FROM users WHERE id = $actor)`. Written on the first COOKIE session alone, that subselect was
 * NULL for someone who had only ever used the CLI — so an invited account's listing was empty, a named
 * editor's pull was the uniform 404 and a commenter could not comment, until one browser visit created the
 * row. The claims ride on a bearer request too, so the row follows them at both bearer doors. Cheap on the
 * hot path: `syncProfile` keeps an LRU of what it has written.
 *
 * EXACTLY ONE failure is absorbed. A SECOND identity for one address is a provisioning fault the lazy upsert
 * cannot absorb (lib/profiles diagnoses it by name), PERMANENT until a human resolves it: rethrowing would turn
 * every one of that person's CLI calls into a 500 for a row they can live without. It is said once per user
 * id. ANYTHING ELSE PROPAGATES: the cookie door has always called `syncProfile` unguarded, and every route
 * that gets here goes on to query the same database, so a broken database fails the request either way.
 */
async function syncBearerProfile(identity: RequestIdentity): Promise<void> {
  if (!identity.userId || !identity.email) return;
  try {
    await syncProfile({ userId: identity.userId, email: identity.email });
    if (identity.emailVerified) await acceptGroupInvitations(identity.userId, identity.email);
  } catch (error) {
    if (!(error instanceof DuplicateProfileEmail)) throw error;
    warnDuplicateOnce(identity.userId, error.message);
  }
}

/** User ids already reported as duplicate-address faults: per person, process-lifetime, bounded. */
const WARNED_MAX = 5000;
const warnedDuplicateProfile = new Set<string>();
function warnDuplicateOnce(userId: string, message: string): void {
  if (warnedDuplicateProfile.has(userId)) return;
  warnedDuplicateProfile.add(userId);
  if (warnedDuplicateProfile.size > WARNED_MAX) warnedDuplicateProfile.delete(warnedDuplicateProfile.keys().next().value!);
  console.warn(message);
}

// ── The browser's credentials ────────────────────────────────────────────────

async function sessionIdentity(carrying: Request | undefined, headerOnly: boolean, effects: boolean): Promise<IdentityResolution> {
  if (carrying && actorOf(carrying)) return remembered(carrying, 'attached', effects, () => attachedIdentity(carrying, effects));
  if (headerOnly) return nobody();
  return remembered(carrying, 'direct', effects, directIdentity);
}

/** The proxy's verdict, re-admitted by the app: admission, the agent-cookie and browser-session token checks, hosted authority. */
async function attachedIdentity(request: Request, effects: boolean): Promise<IdentityResolution> {
  const wire = actorOf(request)!;
  // A credential of a kind this release does not know (a removed workload's, say) is no one.
  if (!(CREDENTIALS as readonly string[]).includes(wire.credential)) return nobody();
  // A group's sign-in reaches no browser door: no session, agent cookie or scripted browser is ever one.
  if (isGroupActor(wire)) return request.headers.has(BROWSER_SESSION_HEADER) ? nobody() : await groupResolution(wire.tokenId, { id: wire.principalGroupId, role: wire.principalGroupRole }, effects) ?? nobody();
  const userId = wire.userId ?? null, tokenId = wire.tokenId ?? null, browserSession = request.headers.get(BROWSER_SESSION_HEADER) === '1';
  const verifiable = (wire.credential === 'session' || wire.credential === 'bearer') && !request.headers.has(BROWSER_SESSION_HEADER);
  const identity = identityOf({
    userId,
    tokenId,
    email: userId ? wire.email ?? null : null,
    emailVerified: userId && verifiable ? wire.emailVerified === true : null,
  }, wire.credential);
  if(wire.credential==='session')identity.sessionId=wire.sessionId;
  if (userId && !await admitDeploymentIdentity({ userId, email: identity.email ?? undefined, ...(identity.emailVerified === null ? {} : { emailVerified: identity.emailVerified }) })) return nobody();
  if (wire.credential === 'agent-cookie') {
    // Only the pages host creates token-backed browser cookies. Its WeakMap mark cannot be supplied by a
    // client; the cookie CSRF guard still applies (`refusesCrossSite`).
    const token = tokenId ? await resolveTokenById(tokenId) : null;
    if (!pagesRequestOf(request) || !token || !userId || token.userId !== userId || !await canAuthenticateUser(token.userId)) return nobody();
  }
  if (wire.credential === 'bearer' && !await canAuthenticateUser(userId)) return nobody();
  if (browserSession) {
    // A browser session lives longer than any one token check: its token must still be live and the account's.
    const token = tokenId ? await resolveTokenById(tokenId) : null;
    if (!token || token.userId !== userId) return nobody();
  }
  if (effects && wire.credential === 'session' && userId) {
    // The app's own row for this person follows the claims (lib/profiles) — created on first sight, updated on change.
    await syncProfile({ userId, email: identity.email ?? undefined });
    if (identity.emailVerified && identity.email) await acceptGroupInvitations(userId, identity.email);
  }
  if ((await hostedRequestAdmission(userId, tokenId, { revalidate: !effects })).refusal) return nobody();
  if (effects && tokenId && (wire.credential === 'bearer' || wire.credential === 'agent-cookie')) await touchToken(tokenId);
  return { kind: 'identity', identity, clientHarness: null };
}

/** Direct mode: the account session `auth()` names, admitted to this deployment. Fail-safe: never a crash. */
async function directIdentity(): Promise<IdentityResolution> {
  try {
    const session = await auth();
    const userId = session?.user?.id;
    if (!userId || !await admitDeploymentIdentity({ userId, email: session.user.email ?? undefined })) return nobody();
    return { kind: 'identity', identity: identityOf({ userId, tokenId: null, email: session.user.email ?? null, emailVerified: null }, 'session'), clientHarness: null };
  } catch {
    return nobody();
  }
}

// ── The doors that answer with an identity ───────────────────────────────────

/** Every door but the token door: a refusal of any kind is no one. */
const identityOrNobody = (resolution: IdentityResolution): RequestIdentity => resolution.kind === 'identity' ? resolution.identity : NO_IDENTITY;

/**
 * THE SESSION DOOR: the browser's credentials (an account session, a pages session, the pages-host agent
 * cookie, a browser session's scripted browser) or a bearer the proxy resolved. `headerOnly` never consults
 * direct mode (`auth()` itself).
 */
export async function sessionActor(request?: Request, options: Pick<ResolveOptions, 'headerOnly' | 'revalidate'> = {}): Promise<RequestIdentity> {
  return identityOrNobody(await resolveRequestIdentity(request, 'session', options));
}

/**
 * THE REQUEST DOOR: an explicit bearer first (agents), then the browser's credentials. Export, mutate, tables,
 * raw, the dataset endpoints and the remote routes admit a token here rather than through `withTokenAuth`.
 *
 * The token door's dry-run suppression is deliberately NOT repeated here: the client that sets the header most
 * (preview-entry, which marks its whole session read-only) reaches exactly these routes, so honouring it here
 * would leave a bearer-only invitee rowless on the paths the profile sync exists for.
 */
export async function requestOrSessionActor(request: Request, options: Pick<ResolveOptions, 'revalidate'> = {}): Promise<RequestIdentity> {
  return identityOrNobody(await resolveRequestIdentity(request, 'request', options));
}

/** A cookie authorized this request — the only case a same-site guard applies to. */
export const isCookieCredential = (actor: Pick<RequestIdentity, 'credential'>): boolean =>
  actor.credential === 'session' || actor.credential === 'agent-cookie';

/**
 * A request a browser session's scripted browser made: the session transport (services/browser
 * `forwardSessionFetch`) marks it and attaches the actor the session browses as. The header alone is text
 * anyone may send; with no attached actor it is not a session's request.
 */
export function isBrowserSessionRequest(request: Request): boolean {
  return request.headers.get(BROWSER_SESSION_HEADER) === '1' && actorOf(request) !== null;
}

/**
 * A BROWSER THAT EDITS LIVE (the region and cell doors, and the reader's cue to open cells): a person's account
 * session, or a browser session's scripted browser — the bearer it browses as, attached and marked by the session
 * transport (`isBrowserSessionRequest`), which sends no Authorization and whose token `attachedIdentity` re-checks on
 * every request. That browser is already this account's reader everywhere else (its pages ticket, `issuePagesTicket`).
 * A plain bearer call (Authorization present), an agent cookie and nobody are not: agents edit text through the
 * region HTTP API, which merges.
 */
export function isEditingBrowser(request: Request, actor: Pick<RequestIdentity, 'credential' | 'userId' | 'tokenId'>): boolean {
  if (!actor.userId || request.headers.has('authorization')) return false;
  return actor.credential === 'session' || (actor.credential === 'bearer' && !!actor.tokenId && isBrowserSessionRequest(request));
}

/** Browser controls reflect email sessions only; legacy ownership proofs are not login. */
export async function browserSessionKind(request?: Request, admitted?: RequestIdentity): Promise<'account' | 'none'> {
  const actor = admitted ?? await sessionActor(request);
  return actor.credential === 'session' && !!actor.userId ? 'account' : 'none';
}
