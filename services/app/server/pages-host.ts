/**
 * EVERY DOCUMENT ON ITS OWN ORIGIN — the one place the app reads a pages hostname, a pages Origin or
 * the pages cookie (APP__PAGES_HOST, lib/http/pages-origin).
 *
 * Mounted ahead of every other host boundary when the setting is on; with it off nothing here exists
 * and every request is answered as before. Three kinds of request are decided here:
 *
 *  1. HOST `<pages host>` (the apex): nothing. It is not a document and mints no session; every path is 404.
 *     Unless it is the app's own hostname (documents one label under the app's address, so one wildcard name and
 *     certificate serve both): then it is the app, answered as the app, and only the hex labels under it are documents.
 *  2. HOST `<hex(id)>.<pages host>`, or `<hex(id)>-<key>.<pages host>` for the document at an acting access (lib/http
 *     pages-origin: each access its own origin and so its own cookie; a session counts only at the origin of its own
 *     access, and anywhere else reads as nobody): that document and nothing else — its standalone page at `/` (the
 *     `/raw` page under the document CSP, reader chrome off), its own doors (`/a/<id>/events`,
 *     `/events/frame`, …) and the public static runtime directories; and, anonymously, another artifact's
 *     `/a/<other>/raw` bytes the document embeds (an `/a/<id>/raw` image). Everything else is 404.
 *     THE PAGE IS WHERE THE READER ARRIVES. The app page's frame is `https://<hex>.<pages host>/?…&_pt=<ticket>`:
 *     the ticket is spent here, before any byte of the document is produced, and the response that serves
 *     the document sets this document's own HOST-ONLY cookie (`__Host-afbin_pages` on https). Three cases:
 *       `_pt=<ticket>`  a ticket minted for THIS document and origin: a new session replaces whatever the browser
 *                       held — and serves the document in the same response, unless the browser held a live session of the
 *                       SAME reader (a repeat view), when it is a 302 to the same URL without `_pt` so the clean address
 *                       revalidates (304). The SAME browser asking again for that repeat view's URL within seconds (its
 *                       first response was lost: a retry, a prefetch) presents the live session it held then, and gets the
 *                       same answer with the same session (lib/accounts/pages-sessions). A replayed, expired or
 *                       foreign ticket mints nothing and renders as what the browser's own cookie says, or nobody (a back
 *                       navigation replaying the frame's first URL).
 *       `_pt=-`         the app page decided "nobody": the document renders as nobody even if a cookie is held,
 *                       and the same response ends and clears it.
 *       no `_pt`        a bookmark or a direct visit: whatever the browser's cookie for this host says, as it always did.
 *     The parameter never reaches the document's handlers, and the response is never cached or sent as a referrer.
 *  5. HOST `<hex(id)>-embed.<pages host>`, the document's GUEST EMBED origin (`<af-embed>` in another document, lib/http
 *     pages-origin): the same document and its read doors, as NOBODY, on every request. No cookie is read, set or ended
 *     here and no ticket is spent (credential headers are dropped before any handler runs, and a `_pt` is no marker here),
 *     so a session the browser holds at the document's own origin is never touched: the guest origin is the marker, and it
 *     holds for every request of the embedded document, not only its first. Its `/` answers the document under an embed
 *     policy (lib/page-styles document-csp `embedded`: any document on the pages host may frame it, it frames none) and
 *     runtime (contract `embedded`), keeping only the reader's colour mode (`mx-mode`) of the query; a document nobody may
 *     read, missing or not a page, is one uniform refusal that tells the embedding component to draw its card. Its doors
 *     answer GET alone, but for its own guest `sql` read (POST `/a/<id>/sql`, lib/page-doors `guestEmbedSqlRead`:
 *     anonymous and read-only), and no file upload or other write exists. As ORIGIN it calls nothing on another host.
 *  4. HOST `draft-<label>.<pages host>` (lib/page-drafts): a reader's own unpublished page. Its document for a one-time
 *     ticket (`_pt`, spent here) under a document's policy with no door of the app (nativeDraftPolicy); the files it
 *     links at their paths, read-only; the public static directories. No cookie is read or set, no door exists, and
 *     every other path is 404. ORIGIN `draft-<label>.<pages host>` anywhere else reaches only the static directories:
 *     everything else is 403 `forbidden_origin`, as for a document's origin.
 *  3. ORIGIN `<hex(id)>.<pages host>` on any other host: the same doors of the SAME id with credentialed
 *     CORS for exactly that origin, the static directories, and 403 `forbidden_origin` for everything
 *     else. That last rule is load-bearing: a pages origin is SAME-SITE with the app, so the app's
 *     same-site guard (lib/http isCrossSiteRequest) would otherwise wave an author script's
 *     cookie-borne write to any app route straight through.
 *
 * On every host here, a request carrying `Service-Worker: script` is refused (403) before anything else: no script of a
 * pages origin is ever installed as a service worker, which would see that origin's navigations (the document policy's
 * `worker-src blob:` refuses it in the browser too).
 *
 * On a door the actor is the pages session's (or nobody), attached to the Request as the proxy attaches
 * one (`attachActor`), so the handlers' own ACL decides exactly as it does for the app page. A session the frame was
 * asked for while acting (contracts acting) rides the request's mark, and the resolver applies it as it applies the
 * header (lib/authentication request-identity); the header itself is refused here (server/acting-admission). Requests
 * with no Origin, or the app's own, on the app's host keep today's behaviour; `Origin` and
 * `Sec-Fetch-*` reach the handlers untouched.
 */
import type { Context, MiddlewareHandler, Next } from 'hono';
import { attachActor } from '@artifactbin/utils/upstream';
import { ANONYMOUS } from '@artifactbin/contracts/actor';
import { documentHostServes } from '@artifactbin/contracts/url-space';
import { createHash } from 'node:crypto';
import { ACTOR_HEADER } from '@artifactbin/contracts/actor';
import { claimPagesCleanLoad, endPagesSession, exchangePagesTicket, notePagesCleanLoad, pagesSessionOf, type PagesSession } from '@/lib/accounts';
import { guestEmbedSqlRead } from '@/lib/page-doors';
import { embedTrustedOrigins, runWithRequest } from '@/lib/platform';
import { addressedHost, draftOriginFor, GUEST_TICKET, markPagesRequest, PAGES_TICKET_PARAM, pagesCookieName, withoutPagesTicket, type PagesSite } from '@/lib/http';
import { draftFromPagesHost, draftFromPagesOrigin, isPagesApexHost, pagesActingKey, pagesAddressOfHost, pagesAddressOfOrigin, pagesAddressOrigin, type PagesAddress } from '@/lib/http/pages-origin';
import { GET as rawGet, HEAD as rawHead } from '@/app/a/[id]/raw/route';
import { compressDynamic } from './content-encoding';
import { nativeDraftPolicy } from '@/lib/document-serving';
import { draftDocument, draftFile } from '@/lib/page-drafts';

function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

/** A document's own sub-paths: the doors its page calls, and nothing else of the app. */
const DOORS = ['events', 'events/frame', 'story', 'viewer', 'assets', 'resolve', 'fetch', 'css'] as const;
/**
 * Public bytes any origin may load (contracts `documentHostServes`): every `/af/` file (none reads a credential),
 * the old file directories that still answer, stored bytes (`/assets/`), the basemap proxy and the icon.
 */
const isStatic = documentHostServes;

const NO_STORE = { 'cache-control': 'no-store' };

/** Which door of `id` a path names, or null. */
function doorOf(pathname: string, id: string): string | null {
  const prefix = `/a/${id}/`;
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  return (DOORS as readonly string[]).includes(rest) || /^datasets\/[A-Za-z0-9]{6,12}\/(?:images|files)(?:\/[A-Za-z0-9]{10,30})?$/.test(rest) ? rest : null;
}

/** Every header a credential arrives in: none reaches a guest embed's handlers. */
const CREDENTIAL_HEADERS = ['cookie', 'authorization', 'proxy-authorization', ACTOR_HEADER];
/** The doors a guest embed reads (GET): its live events and their frame, its story, its own files and resolved values. */
const EMBED_DOORS = ['events', 'events/frame', 'story', 'assets', 'resolve', 'css'] as const;

/**
 * THE GUEST EMBED'S REFUSAL: a document nobody may read, a missing one or one that is not a page, as one body. It says so
 * to the embedding component (lib/html-components embed), which draws its card; it names nothing of the document. It is a
 * 200: the card is the embed working as meant, so a page check reading the embedding page's loads sees no failed one.
 */
const EMBED_REFUSAL_SCRIPT = "parent.postMessage({type:'af-embed',state:'unavailable'},'*')";
const EMBED_REFUSAL = `<!doctype html><meta charset="utf-8"><title>Not available</title><p>This page is not available here.</p><script>${EMBED_REFUSAL_SCRIPT}</script>`;
const EMBED_REFUSAL_HASH = `'sha256-${createHash('sha256').update(EMBED_REFUSAL_SCRIPT).digest('base64')}'`;

const forbidden = (origin: string | null, detail: string): Response =>
  Response.json({ error: 'forbidden_origin', detail: `${origin ?? 'this origin'} ${detail}` }, { status: 403, headers: { ...NO_STORE, vary: 'Origin' } });
const notFound = (): Response => Response.json({ error: 'not_found' }, { status: 404, headers: { ...NO_STORE } });

/**
 * The document origin's own cookie: host-only (no `Domain`), a session cookie (the row carries the 8 h), `Max-Age=0` to clear.
 * On https it is `SameSite=None; Partitioned`: when the pages host is its own site (not a subdomain of the app's), the framed
 * document is a third party, and only a partitioned cookie (CHIPS) is stored and sent there — keyed to the app page's site.
 */
function cookieLine(site: PagesSite, value: string, clear = false): string {
  const https = site.scheme === 'https:';
  return `${pagesCookieName(site)}=${value}; Path=/; HttpOnly; SameSite=${https ? 'None' : 'Lax'}${clear ? '; Max-Age=0' : ''}${https ? '; Secure; Partitioned' : ''}`;
}

export function pagesHost(site: PagesSite): MiddlewareHandler {
  const cookieName = pagesCookieName(site);
  const held = (request: Request): string | undefined => readCookie(request.headers.get('cookie'), cookieName);

  /**
   * The session a cookie names for the document at THIS origin's access: one bought at another access (another acting,
   * or none) is no one's here, never read at its own access — each access has its own origin and cookie (lib/http
   * pages-origin), so only a cookie carried where it does not belong gets this far.
   */
  const sessionAt = async (cookie: string | null | undefined, address: PagesAddress): Promise<PagesSession | null> => {
    const session = await pagesSessionOf(cookie, Date.now(), address.id);
    return session && pagesActingKey(session.acting) === address.key ? session : null;
  };
  /** Hand the request to the document's own handlers as `session`'s reader (nobody when there is none). */
  const asSession = (request: Request, address: PagesAddress, session: PagesSession | null): void => {
    attachActor(request, session?.actor ?? ANONYMOUS);
    markPagesRequest(request, { id: address.id, self: pagesAddressOrigin(address, site), site, carried: session?.carried ?? {}, acting: session?.acting ?? null });
  };
  /**
   * Hand the request to the document's own handlers as the reader the browser's own cookie names for THIS document and
   * access — or nobody, for a request another origin started (`foreign`).
   */
  const asReader = async (request: Request, address: PagesAddress, foreign: boolean): Promise<void> => asSession(request, address, foreign ? null : await sessionAt(held(request), address));

  /** A door of `id`: the reader attached, and credentialed CORS for exactly the caller's pages origin. */
  const door = async (c: Context, next: Next, address: PagesAddress, origin: string | null, foreign = false): Promise<Response | void> => {
    const cors: Record<string, string> = origin ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' } : {};
    if (c.req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: {
        ...cors, ...NO_STORE, vary: 'Origin', 'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type, idempotency-key, last-event-id, x-edit-id, x-filename', 'access-control-max-age': '600',
      } });
    }
    await asReader(c.req.raw, address, foreign);
    await next();
    // The handler's own `*` (an anonymous answer) never stands beside credentials: the caller's origin replaces it.
    const headers = c.res.headers;
    headers.delete('access-control-allow-origin');
    for (const [name, value] of Object.entries(cors)) headers.set(name, value);
    if (!/(^|,\s*)origin(\s*,|$)/i.test(headers.get('vary') ?? '')) headers.append('vary', 'Origin');
  };

  /**
   * The standalone page, at the document origin's root — and where the app page's ticket is spent (see the header).
   * The reader is decided BEFORE the document is produced, and the Set-Cookie rides the document's own response.
   */
  const page = async (request: Request, address: PagesAddress, foreign: boolean): Promise<Response> => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return notFound();
    const url = new URL(request.url);
    const marker = url.searchParams.get(PAGES_TICKET_PARAM);
    let forwarded = request;
    let session: PagesSession | null;
    let setCookie: string | null = null;
    if (marker === null) {
      // Started by another origin: nobody, but for the clean load the repeat view's redirect (below) just sent.
      session = foreign && !await claimPagesCleanLoad(held(request)) ? null : await sessionAt(held(request), address);
    } else {
      // The handlers never see the parameter: neither the ticket nor the marker is part of the document's address.
      url.search = withoutPagesTicket(url.search);
      forwarded = new Request(url, request);
      const cookie = held(request);
      if (marker === GUEST_TICKET) {
        // The app page decided "nobody": whoever this browser was signed in as before, this document reads as nobody now.
        session = null;
        if (cookie) { await endPagesSession(cookie); setCookie = cookieLine(site, '', true); }
      } else if (request.method === 'GET') {
        // The new session replaces whatever the browser held (ended in the same step), and carries the app page's current
        // decisions. A repeat view asked again (its first response was lost) is handed the same session.
        // The ticket names the exact origin it was minted for, so its access: it is spent nowhere else.
        let minted = await exchangePagesTicket(marker, { artifactId: address.id, origin: pagesAddressOrigin(address, site), held: cookie });
        if (minted && pagesActingKey(minted.acting) !== address.key) { await endPagesSession(minted.cookie); minted = null; }
        if (minted) {
          const line = cookieLine(site, minted.cookie);
          // A repeat view of the SAME reader: the browser very likely holds this document under its clean address, which
          // revalidates (document-revalidation) — but only if the frame ends there.
          if (minted.repeat) {
            // Relative: behind the TLS-terminating proxy `url` is http://, and an http Location in an https frame is refused.
            // The clean load it sends the browser on to began at the app, so it is noted to read this session once.
            await notePagesCleanLoad(minted.cookie);
            return new Response(null, { status: 302, headers: { location: `${url.pathname}${url.search}`, 'set-cookie': line, ...NO_STORE, 'referrer-policy': 'no-referrer' } });
          }
          session = minted;
          setCookie = line;
        } else {
          // Spent, expired or foreign (a back navigation replaying the frame's first URL): what the browser's own cookie says,
          // or nobody — always nobody for a request another origin started.
          session = foreign ? null : await sessionAt(cookie, address);
        }
      } else {
        // A HEAD never spends a ticket.
        session = foreign ? null : await sessionAt(cookie, address);
      }
    }
    asSession(forwarded, address, session);
    const ctx = { params: Promise.resolve({ id: address.id }) };
    const response = await runWithRequest(forwarded, () => (forwarded.method === 'HEAD' ? rawHead(forwarded, ctx) : rawGet(forwarded, ctx)));
    // Brotli for a client that takes it, like the app page (server/content-encoding); identity otherwise. The reader was decided
    // above, BEFORE the document's own handler could answer a 304 for it: the validator names who is asking (document-revalidation).
    const answer = await compressDynamic(forwarded, response);
    if (!setCookie) return answer;
    const headers = new Headers(answer.headers);
    headers.append('set-cookie', setCookie);
    return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
  };

  /** A guest copy of `request` at `url`: no credential header, nobody attached, marked as the document's embed (case 5). */
  const asGuest = (request: Request, url: URL, address: PagesAddress, body?: BodyInit | null): Request => {
    const headers = new Headers(request.headers);
    for (const name of CREDENTIAL_HEADERS) headers.delete(name);
    const guestRequest = new Request(url, { method: request.method, headers, signal: request.signal, ...(body !== undefined ? { body, duplex: 'half' } : {}) } as RequestInit);
    attachActor(guestRequest, ANONYMOUS);
    return markPagesRequest(guestRequest, { id: address.id, self: pagesAddressOrigin(address, site), site, carried: {}, acting: null, embedded: true });
  };
  const embedRefusal = (): Response => new Response(EMBED_REFUSAL, { status: 200, headers: {
    ...NO_STORE, 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex',
    'content-security-policy': `default-src 'none'; script-src ${EMBED_REFUSAL_HASH}; base-uri 'none'; form-action 'none'; frame-ancestors ${[site.app, pagesWildcard, ...embedTrustedOrigins().map((origin) => new URL(origin).origin)].join(' ')}`,
  } });
  /** Whatever a handler set, no cookie leaves a guest origin. */
  const cookieless = (response: Response): Response => {
    if (!response.headers.has('set-cookie')) return response;
    const headers = new Headers(response.headers);
    headers.delete('set-cookie');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };
  /** The document's guest embed origin (case 5 above): its page and read doors as nobody, its guest `sql` read, nothing else. */
  const guest = async (c: Context, next: Next, address: PagesAddress, pathname: string): Promise<Response | void> => {
    const request = c.req.raw;
    const url = new URL(request.url);
    if (pathname === '/') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return notFound();
      // Only the reader's colour mode is kept: no ticket, capture key, version or selection reaches the handler.
      const mode = url.searchParams.get('mx-mode');
      url.search = mode === 'dark' || mode === 'light' ? `?mx-mode=${mode}` : '';
      const forwarded = asGuest(request, url, address);
      const ctx = { params: Promise.resolve({ id: address.id }) };
      const response = await runWithRequest(forwarded, () => (forwarded.method === 'HEAD' ? rawHead(forwarded, ctx) : rawGet(forwarded, ctx)));
      const page = response.status === 304 || (response.status === 200 && /^text\/html\b/.test(response.headers.get('content-type') ?? ''));
      if (!page) { void response.body?.cancel(); return embedRefusal(); }
      return cookieless(await compressDynamic(forwarded, response));
    }
    if (pathname === `/a/${address.id}/sql` && request.method === 'POST') return guestEmbedSqlRead(asGuest(request, url, address, request.body), address.id);
    const door = (EMBED_DOORS as readonly string[]).includes(pathname.slice(`/a/${address.id}/`.length)) && pathname.startsWith(`/a/${address.id}/`);
    const embedded = /^\/a\/([^/]+)\/raw$/.exec(pathname)?.[1];
    if (request.method !== 'GET' && request.method !== 'HEAD') return notFound();
    if (!door && !(embedded && embedded !== address.id)) return notFound();
    // An export capture's key names its requester (lib/export read-key): no request here is anyone's.
    if (url.searchParams.has('key')) return notFound();
    // Its own read doors, and another artifact's bytes it embeds, as nobody: the request the handlers see carries nothing.
    // The attached nobody decides (lib/authentication reads an attached actor before any credential); the headers go too.
    try { for (const name of CREDENTIAL_HEADERS) request.headers.delete(name); } catch { /* immutable: the attached actor holds */ }
    attachActor(request, ANONYMOUS);
    if (door) markPagesRequest(request, { id: address.id, self: pagesAddressOrigin(address, site), site, carried: {}, acting: null, embedded: true });
    await next();
    c.res = cookieless(c.res);
    c.res.headers.delete('access-control-allow-credentials');
  };

  /** A draft's own origin (case 4 above): its document for its ticket, the files it links, nothing else. */
  const draft = async (request: Request, label: string, pathname: string): Promise<Response> => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return notFound();
    const self = draftOriginFor(label, site);
    const headers = { ...NO_STORE, 'content-security-policy': nativeDraftPolicy(self, site.app), 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
    const ticket = new URL(request.url).searchParams.get(PAGES_TICKET_PARAM);
    if (ticket !== null) {
      // A HEAD never spends a ticket.
      const html = request.method === 'GET' ? draftDocument(label, ticket) : null;
      return html === null ? notFound() : compressDynamic(request, new Response(html, { status: 200, headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } }));
    }
    const file = draftFile(label, pathname);
    if (!file) return notFound();
    return new Response(request.method === 'HEAD' ? null : new Uint8Array(file.bytes), { status: 200, headers: { ...headers, 'content-type': file.contentType, 'content-length': String(file.bytes.byteLength) } });
  };

  /** The apex is not a document and mints nothing. */
  const apex = (): Response => notFound();
  /** The app's own hostname as the pages host: that host is the app, never the empty apex. */
  const appIsApex = new URL(site.app).hostname.toLowerCase() === site.host;
  /** Every document label on the pages host: who may frame a guest embed's refusal (lib/page-styles document-csp). */
  const pagesWildcard = `${site.scheme}//*.${site.host}${site.port ? `:${site.port}` : ''}`;

  return async (c, next) => {
    const request = c.req.raw;
    const host = addressedHost(request);
    if (request.headers.get('service-worker') !== null && (draftFromPagesHost(host, site) || pagesAddressOfHost(host, site) || (!appIsApex && isPagesApexHost(host, site)))) {
      return new Response('service workers are not installed here', { status: 403, headers: { ...NO_STORE, 'content-type': 'text/plain; charset=utf-8' } });
    }
    if (!appIsApex && isPagesApexHost(host, site)) return apex();
    const pathname = new URL(request.url).pathname;
    const origin = request.headers.get('origin');
    const draftLabel = draftFromPagesHost(host, site);
    if (draftLabel) {
      if (isStatic(pathname)) return next();
      if (origin !== null && draftFromPagesOrigin(origin, site) !== draftLabel) return forbidden(origin, `may not call the draft at ${draftOriginFor(draftLabel, site)}`);
      return draft(request, draftLabel, pathname);
    }
    if (draftFromPagesOrigin(origin, site)) return isStatic(pathname) ? next() : forbidden(origin, 'is a draft: it may load only the public files');
    const hostAddress = pagesAddressOfHost(host, site);
    const originAddress = pagesAddressOfOrigin(origin, site);
    const hostId = hostAddress?.id ?? null, originId = originAddress?.id ?? null;
    if (hostAddress && hostId) {
      if (isStatic(pathname)) return next();
      /*
       * A request ANOTHER origin started — a sibling document's navigation of its frame, or a subresource it loads with no
       * Origin header (`<img>`, `<script>`) — reads as nobody: the cookie here is this access's, and only this origin's
       * own requests (and the frame's ticketed first load) may read it. `Sec-Fetch-Site` is the browser's; no script sets it.
       */
      const foreign = ['same-site', 'cross-site'].includes(request.headers.get('sec-fetch-site') ?? '');
      // Its own origin (the same document at the same access), or none (a same-origin GET): any other caller is refused
      // before a cookie is read.
      if (origin !== null && (originId !== hostId || originAddress?.key !== hostAddress.key || !!originAddress?.embed !== !!hostAddress.embed)) return forbidden(origin, `may not call the document at ${pagesAddressOrigin(hostAddress, site)}`);
      if (hostAddress.embed) return guest(c, next, hostAddress, pathname);
      if (pathname === '/') return page(request, hostAddress, foreign);
      if (doorOf(pathname, hostId)) return door(c, next, hostAddress, origin, foreign);
      // The one exception: ANOTHER artifact's bytes a document embeds (`/a/<id>/raw` images and PDF cards,
      // lib/dataflow/ref-data `/a/<id>/raw?v=`), answered to nobody — what anyone with the link may fetch,
      // never with this document's reader.
      const embedded = /^\/a\/([^/]+)\/raw$/.exec(pathname)?.[1];
      if (embedded && embedded !== hostId && (request.method === 'GET' || request.method === 'HEAD')) {
        attachActor(request, ANONYMOUS);
        return next();
      }
      return notFound();
    }
    if (originAddress && originId) {
      if (isStatic(pathname)) return next();
      if (originAddress.embed) return forbidden(origin, 'is a guest embed: it may call only its own origin');
      const target = /^\/a\/([^/]+)\//.exec(pathname)?.[1];
      if (target && target !== originId) return forbidden(origin, `may not call the document ${target}`);
      if (doorOf(pathname, originId)) return door(c, next, originAddress, origin);
      return forbidden(origin, 'may call only its own document\'s doors');
    }
    return next();
  };
}
