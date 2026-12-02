/**
 * THE APP'S EDGE FOR `X-Artifactbin-Acting` (contracts acting), before any door, page or asset (./app), and only for a
 * request that carries it:
 *
 *  - REFUSED 400 `ACTING_INVALID` when it cannot be applied: no person's own request behind it (nobody, a group's
 *    sign-in, an agent cookie, a browser session's scripted browser), a malformed value or another role, a group out of
 *    the person's reach (lib/authentication request-identity, by the request door), and on the routes listed below,
 *    which hand out something that outlives the request (a credential, a browser browsing as the person) and could not
 *    carry it. A document's frame (`/api/page/frame/<id>`) does carry it: its ticket and the pages session it buys act
 *    the same way (lib/accounts pages-sessions). It applies to the API and the reader's adapters beside it
 *    (`/a/<id>/export`, `/a/<id>/download`, a file's own bytes `/a/<id>/raw`, the live stream `/a/<id>/events`) only: every other address (the app's pages, a document's own
 *    origin, a publishing host) refuses it. Every door also resolves such a request to no one, so nothing reached otherwise runs with the header unread.
 *  - TOLD when acting refused it: an access refusal (a 403 or 404 with one of `ACCESS_REFUSALS`, never a cross-site
 *    cookie's) answered while acting is compared with the same decisions taken by the person not acting, on what the
 *    request decided about (the artifact or group its path names, and the groups and artifacts the deciding modules
 *    noted: lib/accounts acting). A read is acting's when acting cannot see what the person can (no role on the group, no
 *    read of the artifact), or falls below a role one of its acting scopes required that the person holds; anything else
 *    when the person holds more there. Then: 403 `{"error": <its code>, "acting_role": <role>}`; otherwise it stands as it was. A
 *    route that already says so (lib/groups `actingGroupWriteRefusal`) is left alone.
 */
import { ACTING_HEADER, ACTING_REFUSAL_FIELD } from '@artifactbin/contracts/acting';
import { canRead, rankOf } from '@artifactbin/contracts/sharing';
import { actingDecisionsOf, withoutActing, type RequestIdentity } from '@/lib/accounts';
import { effectiveRole, type ArtifactRow } from '@/lib/artifact-access';
import { actingRoleOn, getGroupRole } from '@/lib/groups';
import { getDb, runWithRequest } from '@/lib/platform';
import { actingInvalid, refusesCrossSite, resolveRequestIdentity } from '@/lib/authentication';

/** Where the header applies: the API, and the reader's read adapters beside it (an export, a download, a file's bytes, the live stream). */
const ACTING_APPLIES = /^\/(?:api\/|a\/[A-Za-z0-9]+\/(?:export|download|raw|events)\/?$)/;
/** Routes whose result outlives the request (method, path pattern): a header there is refused, never dropped. */
const ACTING_REFUSED_ROUTES: readonly (readonly [method: string, pattern: RegExp])[] = [
  // A browser session browses as the person, with their own token, long after this request.
  ['POST', /^\/api\/browser-sessions\/?$/],
  // Credentials: the operator's mint, a local file's connection grant, the agent-link start door.
  ['POST', /^\/api\/tokens\/?$/],
  ['POST', /^\/api\/local-connection\/?$/],
  ['POST', /^\/api\/start\/?$/],
  // Service-to-service doors are no person's request.
  ['*', /^\/api\/internal\//],
];

const GROUP_RANK: Record<string, number> = { member: 1, editor: 2, admin: 3 };
/** The codes an access decision refuses with; any other refusal (a quota, a limit, a malformed body) is never acting's. */
const ACCESS_REFUSALS = new Set(['not_found', 'forbidden', 'permission_denied', 'share_refused', 'dataset_not_found', 'dataset_error', 'invalid_destination', 'default_group_unavailable', 'parent_not_found']);
/** The artifact and group a path names, if any: what a refusal of it is most likely about. */
function named(pathname: string): { artifact: string | null; group: string | null } {
  const artifact = /^\/api\/(?:my\/)?artifacts\/([^/]+)/.exec(pathname)?.[1] ?? /^\/api\/page\/(?:artifact|frame)\/([^/]+)/.exec(pathname)?.[1] ?? /^\/a\/([^/]+)/.exec(pathname)?.[1] ?? null;
  const group = /^\/api\/groups\/([^/]+)/.exec(pathname)?.[1] ?? null;
  // A malformed escape names nothing: the refusal stands as it was, never a 500.
  const decoded = (() => { try { return group ? decodeURIComponent(group) : null; } catch { return null; } })();
  return { artifact: artifact && /^[A-Za-z0-9]+$/.test(artifact) ? artifact : null, group: decoded };
}

/**
 * Would the person, not acting, hold more on anything this request decided about? Groups by their role there (acting:
 * lib/groups `actingRoleOn`, the acting role where it reaches, nothing elsewhere); artifacts by the one access decision (lib/artifact-access).
 */
async function actingLowered(request: Request, actor: RequestIdentity): Promise<boolean> {
  const acting = actor.acting!, userId = actor.userId!, db = await getDb();
  const noted = actingDecisionsOf(request), path = named(new URL(request.url).pathname);
  const groups = new Set(noted.groups);
  if (path.group) {
    const found = (await db.query<{ id: string }>("SELECT id FROM groups WHERE (id=$1 OR handle=lower(ltrim($1,'@'))) AND deleted_at IS NULL ORDER BY (id=$1) DESC LIMIT 1", [path.group])).rows[0];
    if (found) groups.add(found.id);
  }
  const reading = request.method === 'GET' || request.method === 'HEAD';
  for (const group of groups) {
    const real = GROUP_RANK[await getGroupRole(userId, group, db) ?? ''] ?? 0, acted = GROUP_RANK[await actingRoleOn(acting, group, db) ?? ''] ?? 0;
    if (reading ? real > 0 && acted === 0 : real > acted) return true;
  }
  const artifacts = new Set([...noted.artifacts, ...(path.artifact ? [path.artifact] : [])]);
  if (!artifacts.size) return false;
  const rows = (await db.query<ArtifactRow>('SELECT id,user_id,token_id,group_id,visibility,link_role,format FROM artifacts WHERE id=ANY($1::text[]) AND deleted_at IS NULL', [[...artifacts]])).rows;
  for (const row of rows) {
    const real = await effectiveRole(row, withoutActing(actor)), acted = await effectiveRole(row, actor);
    if (reading ? canRead(real) && !canRead(acted) : rankOf(real) > rankOf(acted)) return true;
    // A role an acting scope of this request required, which the person holds and acting does not.
    if (noted.required.some((role) => rankOf(real) >= rankOf(role) && rankOf(acted) < rankOf(role))) return true;
  }
  return false;
}

/**
 * A refusal's JSON body, or null when it is not one this edge rewrites (no code, already flagged). A refusal that is not
 * JSON (a stream's or a reader adapter's bare 404) is read as its status's code.
 */
async function refusalBody(response: Response): Promise<Record<string, unknown> | null> {
  if (response.status !== 403 && response.status !== 404) return null;
  if (!(response.headers.get('content-type') ?? '').includes('application/json')) return { error: response.status === 404 ? 'not_found' : 'forbidden' };
  const body = await response.clone().json().catch(() => null) as Record<string, unknown> | null;
  return body && typeof body === 'object' && typeof body.error === 'string' && body[ACTING_REFUSAL_FIELD] === undefined ? body : null;
}

interface EdgeContext { req: { raw: Request; method: string; url: string }; res: Response }

/** The middleware (./app mounts it before every other door): see the header. */
export async function actingAdmission(c: EdgeContext, next: () => Promise<void>): Promise<Response | void> {
  const request = c.req.raw;
  if (!request.headers.has(ACTING_HEADER)) return next();
  const pathname = new URL(c.req.url).pathname;
  if (!ACTING_APPLIES.test(pathname) || ACTING_REFUSED_ROUTES.some(([method, pattern]) => (method === '*' || method === c.req.method) && pattern.test(pathname))) return actingInvalid();
  return runWithRequest(request, async () => {
    // A re-check's resolution: no memo and no side effects, so the door the route uses still runs its own once.
    const resolved = await resolveRequestIdentity(request, 'request', { revalidate: true });
    if (resolved.kind !== 'identity' || !resolved.identity.acting) return actingInvalid();
    const actor = resolved.identity;
    await next();
    const body = await refusalBody(c.res);
    if (!body || !ACCESS_REFUSALS.has(body.error as string) || refusesCrossSite(request, actor) || !await actingLowered(request, actor)) return;
    const headers = new Headers(c.res.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    headers.set('content-type', 'application/json');
    await c.res.body?.cancel().catch(() => {});
    // Clear first: Hono's setter otherwise merges the old headers into the replacement.
    c.res = undefined as unknown as Response;
    c.res = new Response(JSON.stringify({ ...body, [ACTING_REFUSAL_FIELD]: actor.acting!.role }), { status: 403, headers });
  });
}
