/**
 * NO APP ANSWER IN ANOTHER ORIGIN'S FRAME. A document's frame (lib/html-reader frame-markup: scripts, its own origin) may
 * navigate ITSELF anywhere, the app's origin included; `frame-ancestors` does not stop it there, for the frame's only
 * ancestor is then the app page that framed it. Unchecked, a document shown at a lower access (an acting origin, a
 * contained mount) could put an app page, a document's raw bytes or an API answer at the reader's OWN access inside its
 * frame. So a request on the app's host for a frame (`Sec-Fetch-Dest` iframe, frame, embed, object or fencedframe) that
 * another origin started (`Sec-Fetch-Site` same-site or cross-site: a pages origin is same-site) is refused, 403, before
 * any route reads a credential. `Sec-Fetch-*` are the browser's own; no page can set or remove them.
 *
 * Still framed by another origin: the app's own frames (`same-origin`, the PDF viewer's `/a/<id>/raw`), `/local/connect`
 * (the local broker, framed by file:// and loopback documents; its own frame-ancestors keep it from any app page), and
 * an address a trusted embedder may frame (./app-policy `embedderMayFrame`) when the request's Referer is that embedder's
 * origin — so an embedder sending no Referer (`no-referrer`) is refused too. A browser that sends no Fetch Metadata (an
 * old one, or plain http, where Chromium sends none) is answered as before; the frame's watchdog
 * (lib/html-reader/frame-session) then takes a lower-access mount's frame back, and stops it.
 *
 * The refusal is a plain page on the app's own origin, so the frame's watchdog reads it as the frame having left its
 * document and remints, as for any escape. Pages hosts are server/pages-host's to decide; this passes them on.
 */
import type { MiddlewareHandler } from 'hono';
import { addressedHost, type PagesSite } from '@/lib/http';
import { draftFromPagesHost, isPagesApexHost, pagesAddressOfHost } from '@/lib/http/pages-origin';
import { embedderMayFrame } from './app-policy';

const FRAME_DESTINATIONS = new Set(['iframe', 'frame', 'embed', 'object', 'fencedframe']);
const REFUSAL = '<!doctype html><meta charset="utf-8"><title>Not shown here</title><p>This page cannot be shown inside a document.</p>';

const refusal = (): Response => new Response(REFUSAL, { status: 403, headers: {
  'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; frame-ancestors 'self'", 'referrer-policy': 'no-referrer',
} });

/** `site`: the pages host, whose names this leaves to server/pages-host; `shell`: a custom shell is served (its embedded chat). */
export function framedNavigationGuard(site: PagesSite | null, shell: boolean): MiddlewareHandler {
  const appIsApex = !!site && new URL(site.app).hostname.toLowerCase() === site.host;
  return async (c, next) => {
    const headers = c.req.raw.headers;
    if (!FRAME_DESTINATIONS.has(headers.get('sec-fetch-dest') ?? '') || !['same-site', 'cross-site'].includes(headers.get('sec-fetch-site') ?? '')) return next();
    // Exactly the names server/pages-host answers itself (a document, a draft, the empty apex); any other is the app's.
    const host = addressedHost(c.req.raw);
    if (site && (pagesAddressOfHost(host, site) || draftFromPagesHost(host, site) || (!appIsApex && isPagesApexHost(host, site)))) return next();
    const url = new URL(c.req.url);
    if (url.pathname === '/local/connect') return next();
    let referrer: string | null = null;
    try { referrer = new URL(headers.get('referer') ?? '').origin; } catch { /* none, or not an address */ }
    return embedderMayFrame(url, referrer, shell) ? next() : refusal();
  };
}
