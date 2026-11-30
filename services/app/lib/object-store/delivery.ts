/**
 * ONE WAY STORED BYTES LEAVE, after the caller's access decision: from the edge's disk, or from this process.
 *
 * Behind an nginx that marks its requests (contracts object-delivery), an answer of stored bytes is headers only
 * plus `X-Accel-Redirect: /_objects/<csp>/<cors>/<robots>/<etag>/<scheme>/<host><path>?<signature>`: a 60-second
 * signed GET of the one object (S3 `signedRead`), which nginx fetches once, keeps on its disk (keys are content- or
 * version-addressed, so a kept copy never goes stale) and serves to every later reader, ranges and HEAD included.
 * nginx consumes the header; the signature never reaches the client. Without the mark, on a store nginx cannot fetch
 * from (the local filesystem), or for bytes a publication has staged but not yet put, the route streams the bytes
 * itself, exactly as with no nginx at all.
 *
 * TWO HALVES, because a route's answer is not the client's: the hosts wrap it (pages-host credentialed CORS,
 * user-host privacy, the asset origin's sandbox) after the route returns. A route calls {@link objectResponse},
 * which answers headers only and names the object in a private header; the server's outermost layer
 * ({@link deliverObject}) turns the FINAL headers into the redirect and always removes the private header.
 *
 * WHAT CROSSES THE REDIRECT. nginx carries only some headers to the client (Content-Type, Content-Disposition,
 * Cache-Control, Expires, Accept-Ranges), computes the length and range headers itself and always sets `nosniff`
 * and `Referrer-Policy: no-referrer`. The rest ride in the path as tokens nginx maps back to the same values: the CSP
 * (one of {@link CSP_TOKENS}), CORS (`*`, one origin with credentials and `Vary: Origin`, or that `Vary` alone), `X-Robots-Tag` and a
 * strong ETag (which its range filter also checks `If-Range` against). A header nginx could not restore is never
 * dropped: that answer streams from here instead (whole, as a server may answer any range).
 *
 * A client that forges the mark where no nginx strips it gets its own answer header-only, with a signed link to bytes
 * it was just admitted to; `Vary` on the mark keeps a shared cache from handing that answer to anyone else.
 */
import { Readable } from 'node:stream';
import { OBJECT_DELIVERY_HEADER } from '@artifactbin/contracts/object-delivery';
import { objectStore, ObjectUnavailable } from './index';
import { stagedObject } from './prepared-objects';

/** The object a route's header-only answer stands for; never leaves the server ({@link deliverObject}). */
const OBJECT_KEY_HEADER = 'x-artifactbin-object-key';

/** The answer header that makes nginx serve another location (the event streams' `X-Accel-Buffering` stays theirs). */
const EDGE_REDIRECT = 'x-accel-redirect';

/** The CSPs nginx restores, by the token the path carries (deploys repo, the objects location's map). */
const CSP_TOKENS: Readonly<Record<string, string>> = {
  sandbox: 'sandbox',
  attachment: "default-src 'none'; sandbox",
  svg: "default-src 'none'; style-src 'unsafe-inline'; sandbox",
};
const TOKEN_OF_CSP = new Map(Object.entries(CSP_TOKENS).map(([token, csp]) => [csp, token]));
/** nginx copies these from the redirecting answer to the client. */
const CARRIED = new Set(['content-type', 'content-disposition', 'cache-control', 'expires', 'accept-ranges']);
/** nginx computes these for the bytes it sends; the build and timing headers describe this hop alone. */
const DROPPED = new Set(['content-length', 'content-range', 'server-timing', 'x-artifactbin-build']);
/** nginx sets these on every object, so an answer may carry them only with the same value. */
const FIXED: Readonly<Record<string, string>> = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
const ROBOTS = 'noindex, nofollow';
const STRONG_ETAG = /^"([A-Za-z0-9_-]{1,64})"$/;
/** A credentialed CORS origin, as the path spells it (`https:host[:port]`: a `//` would be merged away). */
const ORIGIN = /^(https?):\/\/([A-Za-z0-9.-]+(?::\d{1,5})?)$/;

/** The headers nginx copies and the path's tokens for the rest, or null when some header could not cross. */
function redirectOf(headers: Headers): { carried: Headers; tokens: string } | null {
  const carried = new Headers();
  let csp = 'none', robots = '0', etag = '-', origin: string | null = null, credentials = false, varyOrigin = false;
  for (const [name, value] of headers) {
    if (CARRIED.has(name)) carried.set(name, value);
    else if (DROPPED.has(name) || name === OBJECT_KEY_HEADER) continue;
    else if (name in FIXED) { if (value !== FIXED[name]) return null; }
    else if (name === 'content-security-policy') { const token = TOKEN_OF_CSP.get(value); if (!token) return null; csp = token; }
    else if (name === 'access-control-allow-origin') origin = value;
    else if (name === 'access-control-allow-credentials') { if (value !== 'true') return null; credentials = true; }
    else if (name === 'vary') { if (value.trim().toLowerCase() !== 'origin') return null; varyOrigin = true; }
    else if (name === 'x-robots-tag') { if (value !== ROBOTS) return null; robots = '1'; }
    else if (name === 'etag') { const tag = STRONG_ETAG.exec(value); if (!tag) return null; etag = tag[1]!; }
    else return null;
  }
  // `0` none, `1` any origin, `v` none but varying by Origin (a door asked without one), else the one origin.
  let cors: string;
  if (origin === null) { if (credentials) return null; cors = varyOrigin ? 'v' : '0'; }
  else if (origin === '*') { if (credentials || varyOrigin) return null; cors = '1'; }
  else {
    const named = ORIGIN.exec(origin);
    if (!named || !credentials || !varyOrigin) return null;
    cors = `${named[1]}:${named[2]}`;
  }
  return { carried, tokens: `${csp}/${cors}/${robots}/${etag}` };
}

/**
 * A route's answer for one stored object. `headers` is everything its 200 carries, validators and cache rules
 * included (never set afterwards inside the route). `streamed` produces the bytes, the range and the 416 when the
 * edge cannot; it is called only then. A host may still wrap the answer: {@link deliverObject} reads the final one.
 */
export async function objectResponse(request: Request, key: string, headers: HeadersInit, streamed: () => Promise<Response>): Promise<Response> {
  if (request.headers.get(OBJECT_DELIVERY_HEADER) !== '1' || !objectStore().signedRead || stagedObject(key)
    || (request.method !== 'GET' && request.method !== 'HEAD')) return streamed();
  const answer = new Headers(headers);
  answer.set(OBJECT_KEY_HEADER, key);
  return new Response(null, { status: 200, headers: answer });
}

/** The same request, answered with the bytes from here: for a caller that reads or rewrites them before they leave. */
export function bytesHere(request: Request): Request {
  if (!request.headers.has(OBJECT_DELIVERY_HEADER)) return request;
  const headers = new Headers(request.headers);
  headers.delete(OBJECT_DELIVERY_HEADER);
  return new Request(request, { headers });
}

/**
 * The server's last word on every response: a header-only object answer becomes the edge redirect, or, when its
 * final headers cannot cross one, the bytes from here. Every other response passes untouched; the private header
 * never leaves.
 */
export async function deliverObject(request: Request, response: Response): Promise<Response> {
  const key = response.headers.get(OBJECT_KEY_HEADER);
  // nginx follows a redirect in any answer: only this seam may write one, so any other is removed.
  const stray = response.headers.has(EDGE_REDIRECT);
  if (key === null && !stray) return response;
  const headers = new Headers(response.headers);
  headers.delete(EDGE_REDIRECT);
  if (key === null) return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  headers.delete(OBJECT_KEY_HEADER);
  const store = objectStore();
  const redirect = response.status === 200 && store.signedRead ? redirectOf(headers) : null;
  if (redirect && store.signedRead) {
    const url = await store.signedRead(key);
    redirect.carried.set('X-Accel-Redirect', `/_objects/${redirect.tokens}/${url.protocol.slice(0, -1)}/${url.host}${url.pathname}${url.search}`);
    redirect.carried.set('Vary', OBJECT_DELIVERY_HEADER);
    return new Response(null, { status: 200, headers: redirect.carried });
  }
  if (response.status !== 200) return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
  try {
    const stream = await store.getStream(key);
    return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status: 200, headers });
  } catch (error) {
    if (error instanceof ObjectUnavailable) return new Response('asset unavailable', { status: 503, headers: { 'Cache-Control': 'no-store' } });
    throw error;
  }
}
