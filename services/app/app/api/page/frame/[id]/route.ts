/**
 * GET /api/page/frame/:id — a FRESH first URL for a document's frame (APP__PAGES_HOST), for an app page
 * that builds the frame itself rather than adopting the one the server drew (brief B's framed story):
 * `{ src, origin }`, where `src` is the document's own address carrying a one-time ticket for THIS reader and
 * document (lib/accounts/pages-sessions, with the reader's once-grants carried), spent at `origin`. Same read ACL as the
 * page; a document the reader may not read is the uniform 404. Asked with `X-Artifactbin-Acting` (contracts acting), the
 * read is decided at that access, and the ticket and the pages session it buys carry it.
 * Never cached, and readable only by the app's own origin (no CORS; a pages origin is refused before
 * it gets here, server/pages-host).
 */
import { json, pagesSite } from '@/lib/http';
import { framedDocumentSrc } from '@/lib/document-serving';

export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  // This request's own query is the app page's (`/api/page/frame/<id>${location.search}`): the reader's `$` values
  // ride into the frame's first URL exactly as the served page's did.
  const frame = await framedDocumentSrc(request, id, pagesSite(), new URL(request.url).search);
  return frame ? json(frame, 200, { 'Cache-Control': 'no-store' }) : json({ error: 'not_found' }, 404, { 'Cache-Control': 'no-store' });
}
