/** Anonymous default hosts: typed owners, eligible HTML, native read doors only. */
import type { Context, MiddlewareHandler } from 'hono';
import { artifactIdFromSegment } from '@artifactbin/utils/artifact-reference';
import { parseArtifactReference } from '@artifactbin/utils/artifact-address';
import { ACTOR_HEADER } from '@artifactbin/contracts/actor';
import { ownerDocumentDoor, ownerSqlArtifactId } from '@artifactbin/contracts/owner-host';
import { ownerHostServes } from '@artifactbin/contracts/url-space';
import { ownerHostSqlRead } from '@/lib/page-doors';
import { getArtifactById, getArtifactHeaderById, type ArtifactRow } from '@/lib/artifacts';
import { PUBLIC_BASE_URL, USER_PAGES_HOST, IS_DEV } from '@/lib/platform';
import { isUserPagesHost, ownerForHandle, siteDestination, siteAddress, siteOwner, hasPublicSiteAncestors, readSitePageFile, inSiteScope, documentOwner, userPagesOrigin, publicHomeFiles, eligibleDocument, servesDocument, servesEmbeddedArtifact, servesWebAsset, type UserPagesOwner } from '@/lib/user-pages';
import { DOMAIN_HOME_CSP, siteFilePath, renderDomainHome, type ProfileListingData } from '@/lib/user-pages';
import { PayloadTooLarge, baseUrl, readBody, trustedForwarded } from '@/lib/http';
import { ID_RE } from '@/lib/platform';
import { runWithRequest } from '@/lib/platform';
import { domainPostPath } from '@/lib/http';
import { getUserById } from '@/lib/accounts';
import { GET as rawGet, HEAD as rawHead } from '@/app/a/[id]/raw/route';
import { GET as eventsGet } from '@/app/a/[id]/events/route';
import { GET as eventsFrameGet } from '@/app/a/[id]/events/frame/route';
import { GET as resolveGet } from '@/app/a/[id]/resolve/route';
import { GET as assetsGet } from '@/app/a/[id]/assets/route';
import { GET as webAssetGet } from '@/app/assets/[hash]/route';
import { GET as exportGet } from '@/app/a/[id]/export/route';
import { GET as avatarGet } from '@/app/api/users/[id]/avatar/route';

type Handler = (request: Request, ctx: { params: Promise<{ id: string }>; page?: ArtifactRow; readPageFile?: ReturnType<typeof readSitePageFile> }) => Promise<Response> | Response;

/**
 * The public files a served document and its runtime load from, passed on to the app's own static handlers: the
 * reader's part of each `/af/` directory and the fixed files the URL map marks `owner` (contracts `ownerHostServes`:
 * the reader runtime, styles, components, fonts, libraries, boundaries, the app's built css and fonts, the icon; never
 * the editing chrome or an app script).
 */
/** The dev shell stylesheet is public CSS, never Vite's executable source graph. */
export function userHostStaticPath(path:string):boolean {
 if (/%|\\/.test(path)) return false;
 return ownerHostServes(path)||(IS_DEV&&path==='/shell.css');
}
/** Credentials never reach a handler on an anonymous owner host: the reader is a guest, by construction. */
const USER_HOST_CREDENTIAL_HEADERS = ['cookie', 'authorization', 'proxy-authorization', ACTOR_HEADER];

/**
 * DEVELOPMENT: may Vite, which fronts the listener and so authentication (server.ts), answer this request? Any host
 * but an owner host, yes. An owner host must never reach Vite's executable source graph or pass the product's
 * resource boundary: only a GET or HEAD of a static path on a named owner host, its credentials removed here, and
 * every other owner-host request goes to the listener. `baseURL` names the host a request without one addresses.
 */
export function viteMayAnswer(req: import('node:http').IncomingMessage, baseURL: string): boolean {
  // The addressed host as the app reads it (lib/http trustedForwarded): a forwarded host only from a trusted hop.
  const header = (name: string) => { const value = req.headers[name]; return Array.isArray(value) ? value.join(',') : value ?? null; };
  const host = trustedForwarded({ get: header }, 'x-forwarded-host') ?? req.headers.host ?? new URL(baseURL).host;
  if (!isUserPagesHost(host, USER_PAGES_HOST)) return true;
  if (!siteAddress(host, USER_PAGES_HOST) || !['GET', 'HEAD'].includes(req.method ?? '') || !userHostStaticPath(new URL(req.url ?? '/', baseURL).pathname)) return false;
  for (const name of USER_HOST_CREDENTIAL_HEADERS) delete req.headers[name];
  return true;
}

const NOT_FOUND_HTML = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Not found</title></head><body style="font:16px/1.6 system-ui,sans-serif;max-width:680px;margin:64px auto;padding:0 16px"><h1 style="font-size:20px">Not found</h1></body></html>';
const notFound = (): Response => new Response(NOT_FOUND_HTML, { status: 404, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy':'no-referrer' } });

/** The same response, without any Set-Cookie a handler may have added. */
function withoutCookies(response: Response): Response {
  if (!response.headers.has('set-cookie')) return response;
  const headers = new Headers(response.headers);
  headers.delete('set-cookie');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function privacy(response:Response,unlisted=true):Response {
 const headers=new Headers(response.headers);headers.set('referrer-policy','no-referrer');
 if(unlisted)headers.set('x-robots-tag','noindex, nofollow');
 headers.delete('set-cookie');headers.delete('access-control-allow-credentials');
 return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
}

/** A HEAD's answer from a GET handler: the same status and headers, no body. */
function bodiless(response: Response): Response {
  void response.body?.cancel();
  return new Response(null, { status: response.status, headers: response.headers });
}

/** The hostname the client addressed, as `baseUrl()` reads it; null when it cannot be parsed. */
function requestHostname(request: Request): string | null {
  try { return new URL(baseUrl(request)).hostname; } catch { return null; }
}

/** A guest's copy of the request: same method, URL and body, no credentials, no attached actor. */
async function asGuest(request: Request, body?: Uint8Array<ArrayBuffer> | null): Promise<Request> {
  const headers = new Headers(request.headers);
  for (const name of USER_HOST_CREDENTIAL_HEADERS) headers.delete(name);
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  return new Request(request.url, { method: request.method, headers, body: hasBody ? body ?? await readBody(request) : undefined });
}


/** `page`: the row this request already read, handed to a door that reads it (assets) so it is read once. */
const call = (handler: Handler, request: Request, id: string, page?: ArtifactRow, readPageFile?: ReturnType<typeof readSitePageFile>) =>
  runWithRequest(request, async () => handler(request, { params: Promise.resolve({ id }), ...(page ? { page } : {}), ...(readPageFile ? { readPageFile } : {}) }));

/**
 * A published page's own file (`/a/<id>/assets?dependency=`), the request a page makes most: the site's owner, the
 * page's place on the site and the file are one statement (lib/user-pages readSitePageFile) behind the app's own
 * door, to a guest. GET alone, never an export key, as `documentRoute` answers its other assets.
 */
async function pageFile(request: Request, id: string, address: { handle: string; label: string }): Promise<Response> {
  if (request.method !== 'GET' || !ID_RE.test(id) || new URL(request.url).searchParams.has('key')) return notFound();
  return call(assetsGet, await asGuest(request), id, undefined, readSitePageFile(address));
}

/** The owner's served page, as a guest, through the app's own raw handler; the app stays canonical (lib/document-serving). */
async function servePage(request: Request, id: string, hostname: string, owner: UserPagesOwner): Promise<Response> {
  const guest = await asGuest(request);
  const domain = { hostname, owner };
  return runWithRequest(guest, async () => (request.method === 'HEAD' ? rawHead : rawGet)(guest, { params: Promise.resolve({ id }), domain }));
}

/**
 * The root: the owner's "index" page in place, at `/` (serving homePageId), else a public-only listing,
 * read from the actual owner rather than creator attribution.
 */
async function home(request: Request, hostname: string, owner: UserPagesOwner, stylesheets: (url: string) => Promise<string[]>, folderId=owner.folderId): Promise<Response> {
 const [files, styles, user] = await Promise.all([publicHomeFiles(owner,folderId), stylesheets(request.url), owner.kind === 'user' ? getUserById(owner.id) : null]);
 const app=PUBLIC_BASE_URL.replace(/\/+$/,'');
 const profile:ProfileListingData={handle:owner.handle,showFolders:folderId!==undefined,files,...(owner.kind==='user'?{owner:{id:owner.id,image:user && 'image' in user && user.image?`/api/users/${owner.id}/avatar`:null}}:{})};
 const html=renderDomainHome({hostname,owner:{username:owner.handle,name:user?.name??null},profile,stylesheets:styles,footerHref:`${app}/@${owner.handle}`});
 return new Response(request.method==='HEAD'?null:html,{headers:{'content-type':'text/html; charset=utf-8','cache-control':'no-store','content-security-policy':DOMAIN_HOME_CSP,'x-content-type-options':'nosniff','referrer-policy':'no-referrer'}});
}

/** A post: `/<id>` or `/<id>-<slug>`; any other slug is redirected to the canonical one on this host. */
async function post(request: Request, segment: string, hostname: string, site: UserPagesOwner|null): Promise<Response> {
  let decoded: string;
  try { decoded = decodeURIComponent(segment); } catch { return notFound(); }
  const id = artifactIdFromSegment(decoded);
  if (!id) return notFound();
  // Its header is all this boundary decides on; the raw door reads the page itself, behind its own admission.
  const row = await getArtifactHeaderById(id);
  if (!row || !eligibleDocument(row)) return notFound();
  if (site?.folderId !== undefined && !inSiteScope(site,row)) return notFound();
  const actual = site && servesDocument(site,row) ? site : await documentOwner(row);
  const origin = actual && userPagesOrigin(actual.handle);
  if (!actual || !origin) return notFound();
  if (!await hasPublicSiteAncestors(actual,row)) return notFound();
  if (actual !== site) {
    const destination = await siteOwner({handle:actual.handle,label:''});
    if (!destination || !servesDocument(destination,row)) return notFound();
  }
  const canonical = domainPostPath(row);
  if (actual !== site && new URL(origin).hostname !== hostname) return privacy(new Response(null, {status:301,headers:{location:origin+canonical+new URL(request.url).search,'cache-control':'no-store'}}),row.visibility==='unlisted');
  if (decoded !== id && `/${decoded}` !== canonical) {
    return privacy(new Response(null, { status: 302, headers: { location: canonical + new URL(request.url).search, 'cache-control': 'no-store' } }),row.visibility==='unlisted');
  }
  return privacy(await servePage(request, id, hostname, actual),row.visibility==='unlisted');
}

/** A served document's own read-side routes, on the same methods the app answers them with. */
async function documentRoute(request: Request, id: string, route: string, owner: UserPagesOwner): Promise<Response> {
  const method = request.method;
  const row = ID_RE.test(id) ? await getArtifactById(id) : null;
  if (!row || !servesDocument(owner, row) || !await hasPublicSiteAncestors(owner,row)) return notFound();
  const get = method === 'GET';
  switch (route) {
    case 'events': return get ? call(eventsGet, await asGuest(request), id) : notFound();
    case 'events/frame': return get ? call(eventsFrameGet, await asGuest(request), id) : notFound();
    case 'resolve': {
      if(!get && method!=='HEAD')return notFound();
      const named=parseArtifactReference(new URL(request.url).searchParams.get('ref')??'','bytes')?.id;
      const target=named?await getArtifactById(named):null;
      return target&&await servesEmbeddedArtifact(owner,target)?call(resolveGet,await asGuest(request),id):notFound();
    }
    case 'assets': {
      if (!get) return notFound();
      const params = new URL(request.url).searchParams;
      if (params.has('key')) return notFound();
      const upload = parseArtifactReference(params.get('u') ?? '', 'bytes')?.id;
      if (owner.folderId !== undefined && upload) {
        const target = await getArtifactById(upload);
        if (!target || !inSiteScope(owner,target) || !await hasPublicSiteAncestors(owner,target)) return notFound();
      }
      return call(assetsGet, await asGuest(request), id, row);
    }
    default: return notFound();
  }
}

/**
 * The bytes a post embeds. An uploaded image renders as `/a/<id>/raw?v=<n>[&w=]`
 * (lib/dataflow/ref-data rawUrl), a web image as our copy at `/assets/<sha>`
 * (lib/document/asset-url). Each is served only when one of the owner's eligible
 * posts embeds it, through the app's own handler, to a guest.
 *
 * And the home page's two images: a public post's card thumbnail
 * and the owner's
 * picture (lib/avatars). Same rule: the app's handler, a guest, this owner's
 * public posts and nobody else's.
 */
async function embedded(request: Request, path: string, document: ReturnType<typeof ownerDocumentDoor>, owner: UserPagesOwner): Promise<Response | null> {
  if (document?.door === 'raw') {
    const { id } = document;
    const row = ID_RE.test(id) ? await getArtifactById(id) : null;
    if (!row || !(await servesEmbeddedArtifact(owner, row))) return notFound();
    // No capability rides in on the URL: an export key never admits bytes here.
    const url = new URL(request.url);
    url.searchParams.delete('key');
    const guest = await asGuest(new Request(url, request));
    return call(request.method === 'HEAD' ? rawHead : rawGet, guest, id);
  }
  if (document?.door === 'export') {
    const { id } = document;
    const asked = new URL(request.url).searchParams;
    // Exactly the thumbnail Shelf draws (the card JPEG); no re-render, archive, slide or key rides in.
    if (asked.get('format') !== 'jpg' || asked.get('mode') !== 'card') return notFound();
    const row = ID_RE.test(id) ? await getArtifactById(id) : null;
    if (!row || !servesDocument(owner, row) || !await hasPublicSiteAncestors(owner,row)) return notFound();
    const url = new URL(request.url);
    url.search = '';
    for (const name of ['format', 'mode', 'v', 'r', 'width']) { const value = asked.get(name); if (value !== null) url.searchParams.set(name, value); }
    const guest = await asGuest(new Request(url, { method: 'GET', headers: request.headers }));
    // As bytes: the redirect to the export asset would leave this host.
    const res = await runWithRequest(guest, async () => exportGet(guest, { params: Promise.resolve({ id }), delivery: 'bytes' }));
    return request.method === 'HEAD' ? bodiless(res) : res;
  }
  const avatar = /^\/api\/users\/([^/]+)\/avatar$/.exec(path);
  if (avatar) {
    // The owner's picture alone: the hero draws it, and no other account is anyone's business here.
    if (owner.kind !== 'user' || avatar[1] !== owner.id) return notFound();
    const guest = await asGuest(new Request(request.url, { method: 'GET', headers: request.headers }));
    const res = await runWithRequest(guest, async () => avatarGet(guest, { params: Promise.resolve({ id: owner.id }) }));
    return request.method === 'HEAD' ? bodiless(res) : res;
  }
  const asset = /^\/assets\/([0-9a-f]{64})$/.exec(path);
  if (asset) {
    const hash = asset[1]!;
    if (!(await servesWebAsset(owner, hash))) return notFound();
    const guest = await asGuest(request);
    return runWithRequest(guest, async () => {
      const res = await webAssetGet(guest, { params: Promise.resolve({ hash }) });
      return request.method === 'HEAD' ? bodiless(res) : res;
    });
  }
  return null;
}

/** Any origin may read a served page's data; never with credentials (the page is an opaque origin, and a guest). */
function withReadCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('access-control-allow-origin', '*');
  headers.delete('access-control-allow-credentials');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * The boundary as Hono middleware. Mounted before every other route, so a
 * verified host never reaches the app behind it except for the static trees.
 */
interface UserHostOptions {
  /** The stylesheets the app page links (its index.html, as served for `url`), so the home page wears the same CSS. */
  stylesheets?: (url: string) => Promise<string[]>;
}

export function userHostBoundary(options: UserHostOptions = {}): MiddlewareHandler {
  const stylesheets = options.stylesheets ?? (async () => []);
  return async (c: Context, next) => {
    const named = requestHostname(c.req.raw);
    const hostname = named?.toLowerCase().replace(/\.$/,'');
    const base=USER_PAGES_HOST;
    if (!hostname || !isUserPagesHost(hostname,base)) return next();
    const address=siteAddress(hostname,base);
    if(!address)return notFound();
    const request = c.req.raw;
    const url = new URL(request.url), path = url.pathname;
    if (/%|\\/.test(path)) return notFound();
    const document = ownerDocumentDoor(path);
    if (document?.door === 'assets' && url.searchParams.has('dependency')) return privacy(await pageFile(request, document.id, address));
    const owner=await siteOwner(address);
    if(!owner && (address.label || await ownerForHandle(address.handle)))return notFound();
    // Posts resolve their true owner first, so renamed/reclaimed names cannot relabel a page.
    const readable = request.method === 'GET' || request.method === 'HEAD';

    if (userHostStaticPath(path) && readable) {
      for(const name of USER_HOST_CREDENTIAL_HEADERS)c.req.raw.headers.delete(name);
      await next();
      const passed = c.res;
      // Clear first: Hono's setter otherwise merges the old headers (Set-Cookie included) into the new response.
      c.res = undefined as unknown as Response;
      c.res = passed.status === 404 ? notFound() : withoutCookies(passed);
      return;
    }
    if (readable && owner) {
      const bytes = await embedded(request, path, document, owner);
      if (bytes) {
        const response = privacy(bytes);
        if (owner.folderId !== undefined) response.headers.set('cache-control','no-store');
        return response;
      }
    }

    const id=ownerSqlArtifactId(path);
    if(id&&owner&&request.method==='POST'&&ID_RE.test(id)){
      // Resolve the live handle and true owner at both ends of every read, including identity moves.
      const hostHolds=async()=>{
        const liveOwner=await siteOwner(address),row=await getArtifactById(id);
        return !!liveOwner&&liveOwner.kind===owner.kind&&liveOwner.id===owner.id&&liveOwner.folderId===owner.folderId&&!!row&&servesDocument(liveOwner,row)&&await hasPublicSiteAncestors(liveOwner,row);
      };
      const siteOrigin=new URL(PUBLIC_BASE_URL);
      siteOrigin.hostname=hostname;
      try{return privacy(await ownerHostSqlRead(request,id,hostHolds,{
        owner,folderId:owner.folderId??null,origin:siteOrigin.origin,sitePath:siteFilePath,
      }));}
      catch(error){if(error instanceof PayloadTooLarge)return privacy(withReadCors(error.response()));throw error;}
    }

    if (owner && document && document.door !== 'raw' && document.door !== 'export') {
      try { return privacy(await documentRoute(request, document.id, document.door, owner)); }
      catch (error) { if (error instanceof PayloadTooLarge) return privacy(withReadCors(error.response())); throw error; }
    }
    const segment = /^\/([^/]+)$/.exec(path)?.[1];
    if (segment && readable && artifactIdFromSegment(segment)) {
      const result = await post(request, segment, hostname, owner);
      if (result.status !== 404) return withoutCookies(result);
    }
    if (owner && readable) {
      const target = await siteDestination(owner,path);
      if (target?.kind === 'page') return privacy(await servePage(request,target.id,hostname,owner),target.unlisted);
      if (target?.kind === 'listing') return privacy(await home(request,hostname,owner,stylesheets,target.folderId),target.unlisted);
    }
    return notFound();
  };
}

/** Single-process composition must bypass authentication before it can refresh a session cookie.
 * The app boundary remains the sole resource/ownership authority; this ingress only removes credentials.
 */
export function userHostIngress(app:{fetch:(request:Request)=>Response|Promise<Response>}):MiddlewareHandler {
 return async(c,next)=>{
  const hostname=requestHostname(c.req.raw)?.toLowerCase().replace(/\.$/,'');
  if(!hostname||!isUserPagesHost(hostname))return next();
  const headers=new Headers(c.req.raw.headers);
  for(const name of USER_HOST_CREDENTIAL_HEADERS)headers.delete(name);
  return withoutCookies(await app.fetch(new Request(c.req.raw,{headers})));
 };
}
