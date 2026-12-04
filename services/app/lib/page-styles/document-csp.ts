/**
 * THE POLICY OF A DOCUMENT ON ITS OWN ORIGIN (`<hex(id)>.<pages host>`, lib/http/pages-origin).
 *
 * The response header of the standalone page the app frames when APP__PAGES_HOST is set. Its origin
 * is the document's alone, so the opaque-origin `sandbox` the in-app `/raw` copy relies on
 * (./markup-csp) is not needed: the author's script cannot reach the app's storage or cookies from
 * here, and the `afbin_pages` cookie it rides on is HttpOnly. What the policy still decides:
 *
 *  - code from this origin (the island build, the per-document module), `blob:` modules (the author
 *    script, lib/islands/page-runtime), WebAssembly (the page's SQLite engine) and the three module
 *    CDNs an author script may import from — never inline script or eval;
 *  - connections to this origin (its own doors, server/pages-host), this document's doors on the app
 *    origin path-exact, and the same CDNs — never the app's other routes;
 *  - frames: every document's guest embed on the pages host (`<hex>-embed.<pages host>`, `<af-embed>`,
 *    lib/html-components embed), the default players (`FRAME_HOSTS`) and any host the document declares with `csp-frame`.
 *    The pages wildcard is on EVERY document, not only those whose source names `af-embed`: a page draws embeds from its
 *    data at run time (a shared chat's inline pages), which no publish-time reading of the source sees. It admits nothing
 *    else worth having: CSP cannot name the `-embed` labels alone, but every other pages origin refuses to be framed by a
 *    document (its own `frame-ancestors`, below), and the guest embed is nobody's read-only view;
 *  - workers from `blob:`, and MapLibre's worker at its one path (`/basemap/worker.mjs`, the platform's own file a map
 *    starts), alone (`worker-src`): no author script, nor a file the page publishes, can be registered as a service
 *    worker, which would see the origin's navigations (server/pages-host also refuses `Service-Worker: script`);
 *  - `frame-ancestors`: the app, and the deployment's trusted embedders (EMBED__TRUSTED_ORIGINS), never anyone else.
 *
 * A GUEST EMBED's response (`embedded`, served at the document's `-embed` origin as nobody, server/pages-host) differs in
 * three places: any document on the pages host may also frame it (`frame-ancestors`), it frames no other document (depth
 * one: an embed's own `af-embed` is a link card), and it connects to no door on the app (its own origin answers as nobody).
 * The pages host is the one label under which `self` sits, so the wildcard is `self`'s own parent (lib/http pages-origin).
 *
 * `extensions` are the https origins a document declares in its Helmet (`csp-*` metas, lib/document/csp-extensions)
 * that this reader trusts (lib/trust/document-trust `cspExtensionsFor`), appended per directive — except `connect`: a
 * declared host is reached through the document's `/fetch` door. Each is re-checked with the publish grammar
 * (`parseCspOrigin`: an https origin, or a whole leading `*.` label); anything else is refused, never quoted into the header.
 */
import { assetsPath } from './markup-csp';
import { FONT_FILES, FRAME_HOSTS, FONT_STYLES, MODULE_CDNS } from '@/lib/html-reader/document-sources';
import { EMPTY_CSP_EXTENSIONS, parseCspOrigin, type CspExtensions } from '@/lib/document';

interface DocumentCspInput {
  /** The document's own origin (`https://<hex>.<pages host>`). */
  self: string;
  /** The app's origin: the one framer, and where this document's doors also answer. */
  app: string;
  /** The document's id, for its app-origin doors; a draft (lib/page-drafts) has none, and reaches no door of the app. */
  id?: string;
  /** A configured public asset origin (APP__ASSETS_ORIGIN), admitted for its bytes. */
  assetOrigin?: string | null;
  extensions?: CspExtensions;
  /** Other origins that may frame the document (lib/platform `embedTrustedOrigins`); none by default. */
  framers?: readonly string[];
  /** A guest embed's response (see the header). */
  embedded?: boolean;
}

/** Every document label on the pages host `self` is one label under: `<scheme>//*.<pages host>[:port]`. */
function pagesWildcard(self: URL): string {
  return `${self.protocol}//*.${self.hostname.split('.').slice(1).join('.')}${self.port ? `:${self.port}` : ''}`;
}


const eventsPath = (id: string): string => `/a/${id}/events`;
/** The door a script reaches its declared hosts through (app/a/[id]/fetch). */
const fetchPath = (id: string): string => `/a/${id}/fetch`;

function httpsOrigins(list: readonly string[]): string[] {
  return list.map((entry) => {
    const parsed = parseCspOrigin(entry);
    // Canonical only: what the publish grammar writes back is exactly what may stand in the header.
    if (!parsed.ok || parsed.origin !== entry) throw new Error(`document CSP extension ${JSON.stringify(entry)} is not an https origin`);
    return parsed.origin;
  });
}

const join = (...parts: ReadonlyArray<string | readonly string[]>): string => parts.flat().filter(Boolean).join(' ');

export function buildDocumentCsp({ self, app, id, assetOrigin = null, extensions = EMPTY_CSP_EXTENSIONS, framers = [], embedded = false }: DocumentCspInput): string {
  const pages = pagesWildcard(new URL(self)); // a malformed origin is a thrown error, never a policy
  const appOrigin = new URL(app).origin;
  const asset = assetOrigin ? [new URL(assetOrigin).origin] : [];
  const ext = {
    connect: httpsOrigins(extensions.connect), script: httpsOrigins(extensions.script),
    style: httpsOrigins(extensions.style), img: httpsOrigins(extensions.img),
    frame: httpsOrigins(extensions.frame ?? []), media: httpsOrigins(extensions.media ?? []),
  };
  void ext.connect; // validated like the rest; reached through `/fetch`, never connected to
  const appDoors = id === undefined || embedded ? [] : [eventsPath(id), fetchPath(id), ...(asset.length ? [assetsPath(id)] : [])].map((path) => `${appOrigin}${path}`);
  return [
    "default-src 'none'",
    join('script-src', "'self'", 'blob:', "'wasm-unsafe-eval'", MODULE_CDNS, asset, ext.script),
    // `blob:`/`data:`: the local URLs GLB loaders build — no network destination.
    // Never a declared host (`extensions.connect`): a script reaches those through its own `/fetch`
    // door (app/a/[id]/fetch), so the reader's address never leaves for them.
    join('connect-src', "'self'", appDoors, MODULE_CDNS, asset, 'blob: data:'),
    // The faces a document's sheets declare are the app's /af/fonts/ files (and their old /fonts/ address).
    join('style-src', "'self'", "'unsafe-inline'", FONT_STYLES, ext.style),
    join('font-src', "'self'", 'data:', ['/af/fonts/'].map((dir) => `${appOrigin}${dir}`), FONT_FILES, asset, ext.style),
    join('img-src', "'self'", 'https:', 'data:', 'blob:', `${appOrigin}/api/users/`, asset, ext.img),
    join('media-src', "'self'", 'https:', 'blob:', asset, ext.media),
    // Guest embeds (not inside one), then an author `<iframe>` (lib/jsx/validate): the default players, then declared hosts.
    join('frame-src', embedded ? [] : [pages], FRAME_HOSTS, ext.frame),
    join('worker-src', 'blob:', `${new URL(self).origin}/basemap/worker.mjs`),
    "form-action 'none'",
    "base-uri 'none'",
    join('frame-ancestors', appOrigin, embedded ? [pages] : [], framers.map((origin) => new URL(origin).origin)),
  ].join('; ');
}
