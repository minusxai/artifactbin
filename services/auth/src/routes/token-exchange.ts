/**
 * The two non-OAuth credential routes, `mountTokenExchange(app, o)`: `POST /api/authentication/token` (below) and
 * THE EXCHANGE (contracts `SERVICE_TOKEN_PATH`, `{"audience": "<id>"}`): a credential the caller already holds here, a
 * browser session (same Origin, as every cookie-borne write) or an ordinary API bearer, for a short-lived token for one
 * configured service (../identity/service-tokens, `parent` naming that credential), and no refresh token: the browser
 * page or agent asks again before it expires. A service token or an exchanged one is no bearer here, so none is
 * exchanged again. An agent signed in AS A GROUP exchanges its own API bearer the same way, for a service that opts in
 * (`group_principals`; otherwise 403 `GROUP_PRINCIPALS_NOT_ACCEPTED`): a group's service token (../identity/service-tokens
 * `signGroupServiceToken`), never past the group sign-in, which is read again here by the bearer read's own rule.
 *
 * A trusted issuer's backend (../parts, TRUSTED_TOKEN_PATH) reaches the same two steps with no credential of its own:
 * a group's sign-in for its person (`registerClient` once, then ./grants `issueGrant`) and `exchangeGroupSignIn`, then
 * `serviceTokenAnswer`.
 */
import { ANONYMOUS, isGroupActor, isGroupPrincipalRole, type GroupActorRole } from '@artifactbin/contracts/actor';
import { GROUP_PRINCIPALS_NOT_ACCEPTED, SERVICE_TOKEN_PATH, type ServiceAudience, type ServiceTokenParent } from '@artifactbin/contracts/service-audiences';
import { ARTIFACT_SCOPE } from '../identity/oauth';
import { signGroupServiceToken, signServiceToken } from '../identity/service-tokens';
import type { LiveGroupSignIn } from '../identity/bearer';
import type { IssuedServiceToken } from '../identity/signed-tokens';
import type { AuthApp } from '../parts';
import { GroupSignInRefused, NO_STORE, isPageRequest, isSameOrigin, issueGrant, readAuthJson, resourceOf, type GrantGroup, type OAuthRoutesOptions } from './grants';

/** A JSON refusal, never cached. */
export const refuse = (status: number, error: string, hint?: string) => new Response(JSON.stringify({ error, ...(hint ? { hint } : {}) }), { status, headers: { 'Content-Type': 'application/json', ...NO_STORE } });
/** The configured service whose id `requested` is, if any. */
export const serviceById = (o: OAuthRoutesOptions, requested: unknown) => typeof requested === 'string' ? (o.serviceAudiences ?? []).find(entry => entry.id === requested) : undefined;

/** The answer carrying a service token: no-store, its lifetime from now, the service's id and origin, and `extra`. */
export const serviceTokenAnswer = (issued: {token: string; expiresAt: string}, service: ServiceAudience, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify({access_token: issued.token, token_type: 'Bearer', expires_in: Math.round((Date.parse(issued.expiresAt) - Date.now()) / 1000), expires_at: issued.expiresAt, audience: service.id, resource: service.origin, ...extra}),
    {status: 200, headers: {'Content-Type': 'application/json', ...NO_STORE}});

/**
 * A direct grant for `userId` (no browser consent): a fresh public client, then `issueGrant`'s access token and refresh
 * family. Throws `GroupSignInRefused` when a group's sign-in is not held.
 */
async function issueDirectGrant(o: OAuthRoutesOptions, request: Request, grant: {userId: string; resource: string; scope: string; group: GrantGroup | null}) {
  const clientId = await registerClient(o);
  return {clientId, ...await issueGrant(o, request, {clientId, ...grant})};
}

/** A new public client for direct grants: its id. */
export const registerClient = async (o: OAuthRoutesOptions) =>
  String((await o.oauth.register({client_name: 'artifactbin HTTP', redirect_uris: ['http://127.0.0.1/callback']})).client_id);

/** The 403 for a service that does not opt in to group principals, else null. */
export const groupPrincipalsRefused = (service: ServiceAudience) =>
  service.groupPrincipals === true ? null : refuse(403, GROUP_PRINCIPALS_NOT_ACCEPTED, 'This service does not accept an agent signed in as a group.');

/**
 * A group's sign-in (`signIn`: its token row and the group, level and issuer it must still name) for its token at
 * `service`: the service must opt in to group principals, and the sign-in is read again, live by the bearer read's rule.
 * `trustedIssuer`: the trusted issuer whose backend asked (TRUSTED_TOKEN_PATH), carried in the token for introspection.
 * The issued token, or the refusal to answer.
 */
export async function exchangeGroupSignIn(o: OAuthRoutesOptions, signIn: {tokenId: string; groupId: string; groupRole: GroupActorRole; issuedBy: string; trustedIssuer?: string}, service: ServiceAudience): Promise<IssuedServiceToken | Response> {
  const refused = groupPrincipalsRefused(service);
  if (refused) return refused;
  if (!o.groupServiceTokenKey || !o.groupSignIns) return refuse(503, 'temporarily_unavailable');
  let live: LiveGroupSignIn | null;
  try { live = await o.groupSignIns.live(signIn.tokenId); } catch { return refuse(503, 'temporarily_unavailable'); }
  if (!live || live.groupId !== signIn.groupId || live.groupRole !== signIn.groupRole || live.issuedBy !== signIn.issuedBy)
    return refuse(401, 'authentication_required', 'The group sign-in is no longer live: sign in again.');
  if (live.interactiveService && (live.interactiveService.id !== service.id || live.interactiveService.origin !== service.origin)) return refuse(403, 'forbidden_audience');
  try { return signGroupServiceToken(o.groupServiceTokenKey, service, {group: {id: live.groupId, role: live.groupRole, issuedBy: live.issuedBy}, parent: {kind: 'token', id: live.id}, notAfter: live.expiresAt ? Date.parse(live.expiresAt) : null, ...(signIn.trustedIssuer !== undefined ? {trustedIssuer: signIn.trustedIssuer} : {})}); }
  catch { return refuse(401, 'authentication_required', 'The group sign-in is no longer live: sign in again.'); }
}

export function mountTokenExchange(app: AuthApp, o: OAuthRoutesOptions): void {
  /*
   * Direct integrations obtain a bearer from an email-verified session, without device/browser grants: a 24 h access
   * token and a 30-day refresh token, for a client outside any page (the skill's sign-in, curl, a server). A page's
   * script never receives one (./grants `isPageRequest`): a page asks SERVICE_TOKEN_PATH for a short-lived token
   * instead. The app's own pages never call this.
   */
  app.post('/api/authentication/token', async (c) => {
    if(isPageRequest(c.req.raw))
      return refuse(403,'page_context_refused',`A page uses POST ${SERVICE_TOKEN_PATH} for a short-lived token.`);
    const actor=c.get('actor') ?? ANONYMOUS;
    if(actor.credential!=='session'||!actor.userId||!actor.email||actor.emailVerified!==true)
      return refuse(401,'email_auth_required','Sign in using the email OTP endpoints first.');
    if(!isSameOrigin(o,c.req.raw))return refuse(403,'forbidden');
    // An optional {"audience":"<service id>"}: a grant for that configured service instead of this API; or
    // {"group_id","group_role"}: a GROUP's sign-in at this API, acting as that group at that level (header).
    const parsed=await readAuthJson(c.req.raw,{});
    if(parsed instanceof Response)return parsed;
    const body=parsed&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed as Record<string,unknown>:null;
    const requested=body?body.audience:null;
    const service=serviceById(o,requested);
    if(requested!==undefined&&!service)return refuse(400,'invalid_audience','Name a configured service id, or send no audience for this API.');
    let group:GrantGroup|null=null;
    if(body&&(body.group_id!==undefined||body.group_role!==undefined)){
      if(service||typeof body.group_id!=='string'||!body.group_id||!isGroupPrincipalRole(body.group_role))
        return refuse(400,'invalid_group_sign_in','Send group_id with group_role member or editor, and no audience.');
      group={id:body.group_id,role:body.group_role};
    }
    const scope=service?'':ARTIFACT_SCOPE;
    try{
      const resource=service?service.origin:resourceOf(o,c.req.raw);
      const {clientId,minted,refreshToken}=await issueDirectGrant(o,c.req.raw,{userId:actor.userId,resource,scope,group});
      return new Response(JSON.stringify({has_created_document:minted.has_created_document,id:minted.id,access_token:minted.token,refresh_token:refreshToken,client_id:clientId,token_type:'Bearer',expires_in:minted.expiresIn,scope,resource,...(group?{group_id:group.id,group_role:group.role}:{})}),{status:201,headers:{'Content-Type':'application/json',...NO_STORE}});
    }catch(error){
      if(error instanceof GroupSignInRefused)return refuse(403,'group_level_not_held','Only someone holding at least that level on the group may sign an agent in as it.');
      return refuse(503,'temporarily_unavailable');
    }
  });
  /** The configured service a body's `audience` names (undefined: none), or the 413 for a body over the limit. */
  const serviceAsked=async(request:Request):Promise<ServiceAudience|undefined|Response>=>{
    const parsed=await readAuthJson(request);
    return parsed instanceof Response?parsed:serviceById(o,(parsed as {audience?:unknown}|null|undefined)?.audience);
  };
  app.post(SERVICE_TOKEN_PATH, async (c) => {
    const actor=c.get('actor') ?? ANONYMOUS;
    if(isGroupActor(actor)){
      // An agent signed in as a group (always a bearer): the group itself at that service, if the service opts in.
      const service=await serviceAsked(c.req.raw);
      if(service instanceof Response)return service;
      if(!service)return refuse(400,'invalid_audience','Name a configured service id.');
      // The sign-in again, by the bearer read's rule, and exactly the group, level and issuer the bearer named.
      const issued=await exchangeGroupSignIn(o,{tokenId:actor.tokenId,groupId:actor.principalGroupId,groupRole:actor.principalGroupRole,issuedBy:actor.issuedBy},service);
      return issued instanceof Response?issued:serviceTokenAnswer(issued,service);
    }
    const parent:ServiceTokenParent|null=actor.credential==='session'&&actor.sessionId?{kind:'session',id:actor.sessionId}:actor.credential==='bearer'&&actor.tokenId?{kind:'token',id:actor.tokenId}:null;
    if(!parent||!actor.userId)return refuse(401,'authentication_required','Send this host\'s own API bearer, or call from a signed-in page.');
    // A cookie is ambient: only this deployment's own pages may spend it here. A bearer is explicit and needs no Origin.
    if(parent.kind==='session'&&!isSameOrigin(o,c.req.raw))return refuse(403,'forbidden');
    const service=await serviceAsked(c.req.raw);
    if(service instanceof Response)return service;
    if(!service)return refuse(400,'invalid_audience','Name a configured service id.');
    if(!o.serviceTokenKey)return refuse(503,'temporarily_unavailable');
    // The same account rule as every grant here: a verified email account this deployment admits.
    const identity=await o.sessions.identity?.(actor.userId).catch(()=>null);
    if(!identity?.email||!identity.emailVerified||identity.userId!==actor.userId||(o.admitIdentity&&!await o.admitIdentity(identity)))return refuse(403,'deployment_admission_required');
    return serviceTokenAnswer(signServiceToken(o.serviceTokenKey,service,{userId:actor.userId,parent}),service);
  });
}
