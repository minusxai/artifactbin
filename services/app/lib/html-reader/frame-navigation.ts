/**
 * THE APP PAGE FOLLOWS ITS FRAME'S LINKS — the page half of lib/islands/frame-links (the app's document page and
 * the document host module, ./host-shell).
 *
 * A reader's click on a link to an app path inside the framed document arrives as STORY_NAVIGATE_MESSAGE
 * (`{ type, href }`). Only the frame's own window on the document's origin is heard, only a root-relative path on this
 * page's own origin is followed, and only while the reader's click is still the page's activation (it reaches the page
 * from the frame) — the frame's sandbox lets the document take the tab on a click only, and this keeps it so. The page
 * answers STORY_NAVIGATING_MESSAGE first (the frame's fallback stands down), then navigates ITSELF:
 *
 *  · an app page (lib/http/app-pages: a static page, a profile) through the app's router;
 *  · anything else — another document, whose frame only the server draws — by a full load (`location.assign`), so
 *    back and forward cross documents as the browser's own history entries; or, when the host gives `leave`, by it (a
 *    host showing the document at an acting role decides each such load itself: ./host-shell);
 *  · a new tab the reader asked for (`newTab`), to any address: the host's `openTab` is asked first and may take it
 *    itself (false), else the page opens it (`noopener`) and this tab stays where it is;
 *  · from a contained frame, another site (`outside`, an absolute http(s) address on no origin of this page's): the
 *    host's `openOutside` is asked first and may take it (false), else the page opens it as asked, in a new tab or this one.
 */
import { STORY_NAVIGATE_MESSAGE, STORY_NAVIGATING_MESSAGE, type StoryNavigateMessage } from './contract';
import { isAppPagePath } from '@/lib/http/app-pages';

interface FrameNavigationOptions {
  win: Window;
  frame: HTMLIFrameElement;
  /** The framed document's origin: the only origin a navigation is heard from. */
  frameOrigin: string;
  /** The app's router (`useNavigate()`), for an app page. */
  navigate: (path: string) => void;
  /** A new tab to `path` (its query and hash too), any address: false when the host took it itself. Absent, the page opens it. */
  openTab?: (path: string) => boolean;
  /** Another site, `href`, in a new tab or this one: false when the host took it itself. Absent, the page opens it. */
  openOutside?: (href: string, newTab: boolean) => boolean;
  /** Any other app path in this tab (not an app page): the host's to load or not. Absent, `location.assign`. */
  leave?: (path: string) => void;
}

/** The URL on this page's own origin a frame's `href` names, or null: it must be a root-relative path. */
export function appNavigationTarget(win: Window, href: unknown): URL | null {
  if (typeof href !== 'string' || !href.startsWith('/') || href.startsWith('//') || href.startsWith('/\\')) return null;
  try {
    const url = new URL(href, win.location.origin);
    return url.origin === win.location.origin ? url : null;
  } catch { return null; }
}

/** Another site's address a contained frame names (absolute http or https, on no origin of this page's), or null. */
function outsideNavigationTarget(win: Window, href: unknown): URL | null {
  if (typeof href !== 'string') return null;
  try {
    const url = new URL(href);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin !== win.location.origin ? url : null;
  } catch { return null; }
}

/** Listen for the frame's navigations; returns the disposer. */
export function answerFrameNavigation({ win, frame, frameOrigin, navigate, openTab, openOutside, leave }: FrameNavigationOptions): () => void {
  const onMessage = (event: MessageEvent) => {
    if (event.source !== frame.contentWindow || event.origin !== frameOrigin) return;
    const data = event.data as Partial<StoryNavigateMessage> | null;
    if (!data || typeof data !== 'object' || data.type !== STORY_NAVIGATE_MESSAGE) return;
    const url = data.outside === true ? outsideNavigationTarget(win, data.href) : appNavigationTarget(win, data.href);
    if (!url || (data.outside === true && url.origin === frameOrigin)) return;
    // No reader's click behind it (where the browser says): unanswered, so the frame's own fallback meets the sandbox.
    const activation = (win.navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
    if (activation && !activation.isActive) return;
    try {
      frame.contentWindow?.postMessage({ type: STORY_NAVIGATING_MESSAGE, href: data.href as string } satisfies StoryNavigateMessage, frameOrigin === 'null' ? '*' : frameOrigin);
    } catch { /* the frame went away */ }
    if (data.outside === true) {
      if (!openOutside || openOutside(url.href, data.newTab === true)) { if (data.newTab === true) win.open(url.href, '_blank', 'noopener'); else win.location.assign(url.href); }
      return;
    }
    const path = url.pathname + url.search + url.hash;
    if (data.newTab === true) { if (!openTab || openTab(path)) win.open(url.href, '_blank', 'noopener'); }
    else if (isAppPagePath(url.pathname)) navigate(path);
    else if (leave) leave(path);
    else win.location.assign(url.href);
  };
  win.addEventListener('message', onMessage);
  return () => win.removeEventListener('message', onMessage);
}
