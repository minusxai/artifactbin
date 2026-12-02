/**
 * THE FRAME'S APP LINKS — a link inside a framed document that leads to the APP takes the app page, not the frame.
 *
 * A document runs on its own origin (APP__PAGES_HOST), so `<a href="/a/<B>">` or `<a href="/">` resolves against the
 * DOCUMENT's origin, where no app page lives. Installed by the page behaviour (lib/islands/page) in every framed
 * document, this listener takes a reader's click on such a link — root-relative, or absolute on the document's own
 * origin or the app's — and asks the app page to follow it (STORY_NAVIGATE_MESSAGE, lib/story-runtime/contract). The
 * app page (solid/document/frame-navigation) answers STORY_NAVIGATING_MESSAGE and navigates itself; a frame that
 * hears no answer in time (the app's code has not run yet) takes the top to the app's address itself, which the
 * frame's sandbox allows on a reader's click (`allow-top-navigation-by-user-activation`).
 *
 * A hash within this document stays in the frame despite the compiled page's top-navigation base.
 * Left alone: another host or scheme, a
 * `download` of the document's own files, a link the author's script already handled (`defaultPrevented`), and any link in an editable region —
 * the browser follows no link while editing. A modified or middle click, or a `target` other than this tab, asks the app
 * page for a new tab the same way (`newTab: true`), so the page decides where it opens; unanswered, the frame opens the
 * APP's address in a new tab itself, never the document origin's.
 *
 * What the host said when it attached (contract FrameLinks): CONTAINED, the frame cannot leave by itself, so a link to
 * another site (http or https) is asked of the page too (`outside: true`, its absolute address), and the frame opens
 * nothing itself. With a SEARCH, the browser's own menu on a link (Open in new tab, Copy link) and a drag read the link's
 * address at that moment: on a link to one of the app's documents (its address, its pretty alias or a profile) the
 * address becomes the app's, with each of the search's parameters set; on any other app link the menu and the drag are
 * refused, since that address cannot carry them.
 *
 * Framework-free: it is part of every framed reader's `@mx/page` chunk.
 */
import { STORY_NAVIGATE_MESSAGE, STORY_NAVIGATING_MESSAGE, type FrameLinks, type StoryNavigateMessage } from '@/lib/html-reader/contract';

/** A document's download or export address on the app (`/a/<id>/download`, `/a/<id>/export`). */
const APP_SAVE_PATH = /^\/a\/[A-Za-z0-9_-]+\/(?:download|export)\/?$/;
/** One of the app's documents: its address, its pretty alias or a profile (the paths a host's `search` can be carried on). */
const APP_DOCUMENT_PATH = /^\/(?:a\/[A-Za-z0-9_-]{1,64}(?:\/edit)?|@[a-z0-9_]+(?:\/[^/?#]+)?)\/?$/;
/** How long the frame waits for the app page's answer before taking the top itself: a cross-process round trip. */
const NAVIGATE_ANSWER_MS = 300;

/**
 * The app path (pathname, query and hash) a link in this document leads to, or null when it is not the app's: another
 * host, a scheme other than http(s), or a `#hash` within this document. `raw` is the link's own `href` attribute.
 */
export function appLinkPath(href: string, raw: string | null, documentUrl: string, appOrigin: string): string | null {
  if (raw === null || raw.trim().startsWith('#')) return null;
  let url: URL, here: URL;
  try { url = new URL(href, documentUrl); here = new URL(documentUrl); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.origin !== here.origin && url.origin !== appOrigin) return null;
  if (url.origin === here.origin && url.pathname === here.pathname && url.search === here.search && url.hash) return null;
  return url.pathname + url.search + url.hash;
}

type Link = HTMLAnchorElement | HTMLAreaElement;
/** The link a click landed in, through shadow roots (islands render in them); SVG links (no string href) are not followed here. */
function linkOf(event: Event): Link | null {
  for (const node of event.composedPath()) {
    const el = node as Partial<Link> & { localName?: string; hasAttribute?: (name: string) => boolean };
    if ((el.localName === 'a' || el.localName === 'area') && typeof el.href === 'string' && el.hasAttribute?.('href')) return el as Link;
  }
  return null;
}

const EDITABLE = '[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"]';
const editable = (link: Link) => link.isContentEditable === true || !!link.closest(EDITABLE);
const opensElsewhere = (link: Link) => { const target = link.target.trim().toLowerCase(); return !!target && !['_self', '_top', '_parent'].includes(target); };

/** The absolute address of another site a link leads to (http or https, neither this document's origin nor the app's), or null. */
function outsideHref(href: string, documentUrl: string, appOrigin: string): string | null {
  let url: URL;
  try { url = new URL(href, documentUrl); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return url.origin === new URL(documentUrl).origin || url.origin === appOrigin ? null : url.href;
}

/**
 * Follow app links through the app page. `appOrigin` is the origin that frames this document (door `frameAppOrigin`);
 * `links`, what its host said when it attached (contract FrameLinks).
 */
export function followAppLinks(win: Window, appOrigin: string, answerMs = NAVIGATE_ANSWER_MS, links: FrameLinks = {}): () => void {
  if (!/^https?:\/\/[^/]+$/.test(appOrigin)) return () => {};
  const contained = links.contained === true, search = typeof links.search === 'string' && links.search ? new URLSearchParams(links.search) : null;
  const parent = win.parent;
  let waiting: { href: string; timer: number } | null = null;
  const openTab = (href: string) => { win.open(appOrigin + href, '_blank', 'noopener'); };
  const settle = () => { if (waiting) { win.clearTimeout(waiting.timer); waiting = null; } };
  const takeTop = (href: string) => {
    let url: URL;
    try { url = new URL(href, appOrigin); } catch { return; }
    if (url.origin !== appOrigin) return;
    try { win.top!.location.href = url.href; } catch { /* the sandbox refused */ }
  };

  const onAnswer = (event: MessageEvent) => {
    if (!waiting || event.source !== parent || event.origin !== appOrigin) return;
    const data = event.data as Partial<StoryNavigateMessage> | null;
    if (data && typeof data === 'object' && data.type === STORY_NAVIGATING_MESSAGE && data.href === waiting.href) settle();
  };
  const follow = (event: MouseEvent) => {
    if (event.defaultPrevented) return;
    const link = linkOf(event);
    if (!link || editable(link)) return;
    const newTab = event.button === 1 || event.metaKey || event.ctrlKey || event.shiftKey || opensElsewhere(link);
    // Contained, another site too is the page's to open: the frame cannot.
    const away = contained ? outsideHref(link.href, win.location.href, appOrigin) : null;
    if (away !== null) {
      event.preventDefault();
      const message: StoryNavigateMessage = newTab ? { type: STORY_NAVIGATE_MESSAGE, href: away, outside: true, newTab: true } : { type: STORY_NAVIGATE_MESSAGE, href: away, outside: true };
      try { parent.postMessage(message, appOrigin); } catch { /* the page went away */ }
      return;
    }
    // A download of this document's own files stays the frame's; one naming the app's origin, or the app's download or
    // export address of a document (which no document's origin serves), is the app's, so the app page is asked, as for
    // any app link.
    if (link.hasAttribute('download')) {
      const saved = new URL(link.href, win.location.href);
      if (saved.origin !== appOrigin && !APP_SAVE_PATH.test(saved.pathname)) return;
    }
    const raw = link.getAttribute('href');
    // The compiled base defaults ordinary links to the top. A same-document anchor must instead
    // scroll this running document, keeping its reader state and the surrounding app in place.
    const destination = new URL(link.href, win.location.href);
    const here = new URL(win.location.href);
    if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
      && (!link.target || link.target.toLowerCase() === '_self')
      && destination.origin === here.origin && destination.pathname === here.pathname && destination.search === here.search
      && (destination.hash || raw?.trim().startsWith('#'))) {
      event.preventDefault();
      win.location.hash = destination.hash || '#';
      return;
    }
    const href = appLinkPath(link.href, raw, win.location.href, appOrigin);
    if (href === null) return;
    event.preventDefault();
    settle();
    waiting = { href, timer: win.setTimeout(() => { waiting = null; if (newTab) openTab(href); else takeTop(href); }, answerMs) };
    const message: StoryNavigateMessage = newTab ? { type: STORY_NAVIGATE_MESSAGE, href, newTab: true } : { type: STORY_NAVIGATE_MESSAGE, href };
    try { parent.postMessage(message, appOrigin); } catch { /* the page went away */ }
  };
  // The browser's own menu and a drag take the link's address as it is now: a document's carries the host's search.
  const carry = (event: Event) => {
    const link = linkOf(event);
    if (!search || !link || editable(link)) return;
    const path = appLinkPath(link.href, link.getAttribute('href'), win.location.href, appOrigin);
    if (path === null) return;
    const url = new URL(path, appOrigin);
    if (!APP_DOCUMENT_PATH.test(url.pathname)) { event.preventDefault(); return; }
    for (const [name, value] of search) url.searchParams.set(name, value);
    link.setAttribute('href', url.href);
  };
  const onClick = (event: MouseEvent) => { if (event.button === 0) follow(event); };
  const onAuxClick = (event: MouseEvent) => { if (event.button === 1) follow(event); };
  // Bubble phase on the window: the author's script and the editor have had the click first.
  win.addEventListener('click', onClick);
  win.addEventListener('auxclick', onAuxClick);
  win.addEventListener('message', onAnswer);
  win.addEventListener('contextmenu', carry, true);
  win.addEventListener('dragstart', carry, true);
  return () => {
    settle();
    win.removeEventListener('contextmenu', carry, true);
    win.removeEventListener('dragstart', carry, true);
    win.removeEventListener('click', onClick);
    win.removeEventListener('auxclick', onAuxClick);
    win.removeEventListener('message', onAnswer);
  };
}
