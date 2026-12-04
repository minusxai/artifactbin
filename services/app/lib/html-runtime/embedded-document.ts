/**
 * THE EMBEDDED HALF OF `<af-embed>` (lib/html-components embed): what the core starts in a document served at its guest
 * embed origin (contract `embedded`, server/pages-host), before any author script runs.
 *
 *  · The document's height goes to the page embedding it, once per new value and at most 20000 px (below which the
 *    document never shows a scrollbar of its own), as
 *    `{type:'af-embed', state:'ready', height}` to any origin: it is what anyone with the link sees, and the embedding
 *    component reads only that number from this frame's window and origin.
 *  · The embedding page's colour mode (`{type:'af-embed-mode', mode}` from the parent) is taken as the reader's choice, as
 *    `?mx-mode=` is on load; a light-only system stays light (the core's own observer).
 *  · A link the page's own script did not handle opens in a new tab, never in the frame or over the embedding page: the
 *    frame has no top navigation, and its own origin serves nothing but this document. A root-relative address
 *    (`/a/<id>`) is the app's. Heard as the click bubbles, so a handler that prevents the default (a screen change
 *    through `route`) keeps the click its own.
 *
 * Nothing here opens the frame door, the reader's commands or an upload: an embed is read-only and nobody's. Framework-free
 * and value-free: it is part of the core (./build.server).
 */
const MAX_HEIGHT = 20000;

export function startEmbeddedDocument(win: Window, appOrigin: string): () => void {
  const parent = win.parent, doc = win.document, root = doc.documentElement;
  const post = (message: unknown) => { try { parent.postMessage(message, '*'); } catch { /* the page went away */ } };
  let height = -1;
  const size = () => {
    const whole = Math.ceil(Math.max(root.getBoundingClientRect().height, doc.body?.scrollHeight ?? 0));
    // The frame takes the document's height, so below the cap the document never scrolls in it: a classic scrollbar
    // (WebKit and Chromium on Linux) would narrow the document, change its height, and the frame and the document would
    // chase each other and stop at a height that is not the document's. Past the cap it scrolls as any page does.
    root.style.overflow = whole > MAX_HEIGHT ? '' : 'hidden';
    const next = Math.min(MAX_HEIGHT, whole);
    if (next !== height) post({ type: 'af-embed', state: 'ready', height: height = next });
  };
  const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(size) : null;
  const observe = () => { sizes?.observe(root); if (doc.body) sizes?.observe(doc.body); size(); };
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', observe, { once: true }); else observe();
  win.addEventListener('load', size);
  const onMessage = (event: MessageEvent) => {
    const data = event.data as { type?: unknown; mode?: unknown } | null;
    if (event.source !== parent || !data || typeof data !== 'object' || data.type !== 'af-embed-mode') return;
    if (data.mode !== 'dark' && data.mode !== 'light') return;
    root.setAttribute('data-af-dark', data.mode === 'dark' ? 'true' : 'false');
    root.style.colorScheme = data.mode;
  };
  const onClick = (event: MouseEvent) => {
    const link = (event.target as Element | null)?.closest?.('a[href],area[href]');
    const href = link?.getAttribute('href');
    if (!href || href.startsWith('#') || event.defaultPrevented || event.button !== 0) return;
    let url: URL;
    try { url = new URL(href, href.startsWith('/') && !href.startsWith('//') ? appOrigin : win.location.href); } catch { return; }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
    event.preventDefault();
    win.open(url.href, '_blank', 'noopener,noreferrer');
  };
  win.addEventListener('message', onMessage, true);
  win.addEventListener('click', onClick);
  return () => { sizes?.disconnect(); win.removeEventListener('message', onMessage, true); win.removeEventListener('click', onClick); win.removeEventListener('load', size); };
}
