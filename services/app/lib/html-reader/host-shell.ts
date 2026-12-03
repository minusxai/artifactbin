/**
 * THE DOCUMENT HOST MODULE (`/af/host.js`, pinned in /af/manifest.json): the trusted parent's half of the page bridge
 * for another shell SERVED AT THE APP'S OWN ORIGIN (a front door that passes the app's API through), with no app code.
 * The same pieces the app's document page runs (solid/document/create-framed-story, solid/pages/Document):
 * frame-bridge/parent, ./frame-session, ./frame-navigation, ./follow-version, and the frame's exact sandbox.
 *
 *   import { mountDocument } from '/af/host.js';
 *   const doc = await mountDocument(container, { id: 'AbC123' });
 *   container.addEventListener('af-document-selection', (event) => console.log(event.detail));
 *   doc.setMode('dark');
 *
 * What a host gets: the document in its frame as the signed-in reader (the frame's ticket comes from
 * /api/page/frame/<id> with this origin's session), its `sql` relayed exactly as on the app
 * page (path, revision and read-only pinning: frame-bridge/parent), reader mode and design system, selecting or
 * revealing a node, the address's hash, a top inset, following a new version, dataset wakeups, the frame's events
 * and link navigations (`af-document-navigate` for an app page, `af-document-open` for a new tab the reader asked for,
 * to any address: each cancellable, so the host may take it), and the raw bridge (`bridge`) for the rest.
 *
 * WITH `comments: true`, the reader's discussion as the app's own document page has it: the frame is granted its
 * selection actions (the toolbar and context menu: Comment, Select) as the reader's role allows, and the comments
 * (pins on the page, the composer, the rail with its threads, replies, resolving, saved views, mentions, live updates)
 * are drawn by the app's own discussion UI. It is a module of its own (solid/document/browser-host-comments, pinned
 * beside this one, the address baked in at build) imported only then: a shell that never asks loads none of it. Its
 * stream also follows new versions and dataset changes (`followVersion` / `notifyData`), and with `presence: true`
 * publishes this reader's presence and reports the others. `openComments(panel?)` / `closeComments()` show the rail.
 * Not included: uploads (refused, no upload session), region and cell editing.
 *
 * `mountDraft(container, {html, files, title})`: the reader's OWN unpublished page and the files beside it (lib/page-drafts,
 * POST /api/page/drafts with this origin's session), framed on a fresh `draft-<label>.<pages host>` origin. A CSV or JSON
 * file it links as a dataset is a read-only table its `sql` reads in the frame; it relays nothing to the app (no
 * document, no comments, no uploads, no writes), and a refused draft rejects with the refusal's own code and message.
 * Reloading it later can fail (`af-draft-unavailable`) or move it to a new origin (`af-draft-moved`): mount it again.
 * The page reports its content height (`af-draft-size`, `{height}` px, at most 20000) on load and on each change, which
 * the frame on another origin cannot otherwise show its host; with `fitHeight: true` the frame takes that height itself.
 * With `comments: true` the frame offers its Comment action (on selected words, and on an element by right-click; never
 * Select), and the host hears the reader's choice as `af-draft-comment`: the selection (lib/html-runtime/bridge
 * selection-contract: `path` the element's `data-af-id`, `tag`, `label`, `quote`, and `source`, its start tag's line and
 * column in the `html` sent). What to do with it is the host's: the draft stores no comment.
 *
 * WITH `acting: {group, role}` (contracts acting), the document as the signed-in person acting at that lower role in that
 * one group: the frame's ticket and every request this module makes for it (the frame, its reloads, the page's relayed
 * `sql`) carry `X-Artifactbin-Acting`, and the pages session the ticket buys acts the same way for every read on the
 * document's origin. The mount says so (`acting`, null without it). Refusals: `acting_invalid` (a value or group the
 * person cannot act with), `acting_refused` (they may read the document, but not at that access). With `comments` too,
 * the discussion is the role's: its comments module reads, posts (as the person, where the role may), streams and shows
 * images at that role (lib/artifact-backend acting-transport), and shows nothing (`af-document-comments-unavailable`)
 * when the app does not answer it at exactly that role. An acting mount is CONTAINED by default: `popups` and
 * `topNavigation` are false unless the host passes `true`, and a reader's link to an address that reads at a role
 * (contracts `actingApplies`: the API, `/a/<id>/download`, `/export`, `/raw`, `/assets`, the stream) is never followed
 * at the person's own access: the host still hears it (`af-document-open`, `af-document-navigate`) and may take it.
 * Any other link to the app the reader follows in this tab is told to the host first as a cancelable
 * `af-document-navigate`. Not covered: the browser's own menu on a link (Open in new tab), which `linkSearch` guards.
 * `mountDraft` takes `acting` too: the draft is asked for, reloaded and its live statements relayed at that access,
 * which the server holds it to (lib/page-drafts); comments go with it there, a draft's being the host's own.
 *
 * WITH `popups: false` (either mount; an acting mount's default), the frame's sandbox has no popup permissions: the page cannot open a window or
 * tab by itself (a script's `window.open`, a form's or a link's own `target`); the browser refuses it. A reader's link
 * still reaches the host as `af-document-open` (a new tab) or `af-document-navigate`, so the host decides where
 * every one goes. The mount says so (`popups`, true without it unless acting). WITH `topNavigation: false` (an acting
 * mount's default), no top navigation either:
 * the page cannot load another document in the whole tab (a script's `top.location`, a `target="_top"` form). Either way
 * the frame is told it is contained when the bridge attaches, so a reader's link to another site reaches the host too, as
 * a cancellable `af-document-outside` (`{href, newTab}`; left alone, the page opens it as asked). WITH `linkSearch` (a
 * query such as `a=1&b=2`), the browser's own menu (Open in new tab, Copy link) and a drag on a link in the page to one
 * of the app's documents give the app's address with those parameters set, and on any other app link are refused
 * (lib/html-runtime/frame-link-guard). The mount says each (`topNavigation`, `linkSearch`, null without one).
 *
 * A mount at a lower access (acting, or any of the three above) never leaves its frame on the app at the reader's own
 * access: the app refuses to be framed by another origin's navigation (server/framed-navigation), and a document that
 * keeps sending its frame away is stopped once its fresh tickets are spent: the frame is emptied and a plain notice
 * (`[data-af-frame-stopped]`) shown beside it, and the host hears `af-document-stopped`.
 *
 * Public code: it carries no credential and adds none (requests are this origin's own, `same-origin`). A document
 * trusts exactly one parent origin, baked in when it is served; the module refuses to mount anywhere else, and the
 * document's door (lib/html-runtime/frame-door) drops every message from another origin regardless.
 */
import { ACTING_HEADER, ACTING_INVALID, ACTING_REFUSAL_FIELD, actingApplies, parseActing, type ActingRole } from '@artifactbin/contracts/acting';
import { createFrameBridgeParent, urlValuesOf, type FrameBridgeParent } from './frame-bridge/parent';
import { STORY_FRAME_HASH_MESSAGE, STORY_READER_MODE_MESSAGE, STORY_URL_VALUES_MESSAGE, type FrameLinks } from './contract';
import { FRAME_ALLOW, frameSandbox } from './frame-markup';
import { keepFrameSession } from './frame-session';
import { answerFrameNavigation } from './frame-navigation';
import { followHtmlVersion } from './follow-version';
import type { HostComments, HostCommentsModule, HostMode } from './host-comments-contract';

/** The host comments module's pinned address, defined by the build (lib/html-runtime/build.server); the flat one unbuilt. */
declare const __AF_HOST_COMMENTS__: string | undefined;
const HOST_COMMENTS_PATH = typeof __AF_HOST_COMMENTS__ === 'string' ? __AF_HOST_COMMENTS__ : '/af/host-comments.js';

export interface MountDocumentOptions {
  /** The document's id (`/a/<id>`). */
  id: string;
  /** The frame's accessible name. */
  title?: string;
  /** Query carried into the frame's first URL (the document's `$` values, `mx-mode`), as the app page's own. */
  search?: string;
  /** The reader's discussion: selection actions and comments (loads the host comments module). */
  comments?: boolean;
  /** With `comments`: publish this reader's presence and report the others (`af-document-presence`). */
  presence?: boolean;
  /** Show it acting at this lower role in this one group (see the header); with `comments`, the discussion at it too. */
  acting?: MountActing;
  /** false: the frame may not open a window or tab by itself (see the header). Default true; false when acting. */
  popups?: boolean;
  /** false: the frame may not load another document in the whole tab (see the header). Default true; false when acting. */
  topNavigation?: boolean;
  /** The query a reader's link to one of the app's documents carries from the browser's own menu (see the header). */
  linkSearch?: string;
}
/** A group, by id, and the role to act at in it (contracts acting). */
export interface MountActing { group: string; role: ActingRole }

/** For tests: how the comments module is loaded (default: its pinned address, same-origin). */
export interface MountDocumentHooks { loadComments?: () => Promise<HostCommentsModule> }

type Mode = 'light' | 'dark';
export interface MountedDocument {
  readonly frame: HTMLIFrameElement;
  /** The document's origin and the revision relays are pinned to (moves with `followVersion`). */
  readonly origin: string;
  readonly revision: string;
  /** The raw parent half of the bridge (send, subscribe, sendRegion, subscribeRegion, …), for what this module leaves out. */
  readonly bridge: FrameBridgeParent;
  /** The acting this document is shown and read at, as the mount applied it; null for the person's own access. */
  readonly acting: MountActing | null;
  /** Whether the frame may open a window or tab by itself (its sandbox's popup permissions). */
  readonly popups: boolean;
  /** Whether the frame may load another document in the whole tab (its sandbox's top navigation). */
  readonly topNavigation: boolean;
  /** The query its links carry from the browser's own menu, or null. */
  readonly linkSearch: string | null;
  setMode(mode: Mode): void;
  setDesignSystem(name: string, mode: Mode): void;
  /** Select the node `[data-af-id=path]` (null clears); `reveal` scrolls it into view. Answered by `af-document-selection`. */
  select(path: string | null, options?: { reveal?: boolean }): void;
  scrollToHash(hash: string): void;
  /** The `$` values this host's address holds after its own Back or Forward: the page's route follows them. */
  setUrlValues(search: string): void;
  /** How far the host's bars reach over the frame's top edge: the document reserves it. */
  setInset(px: number): void;
  /** A newer published version: drawn in place or rebuilt by the frame; otherwise the frame is loaded afresh. */
  followVersion(version: number, live?: number): Promise<'morphed' | 'rebuilt' | 'reloaded'>;
  /** Datasets the document reads changed: it re-runs its queries. */
  notifyData(datasets: string[]): void;
  /** With `comments`: open the comments rail inside `panel` (an element the shell lays out), or over the page's right edge. */
  openComments(panel?: HTMLElement | null): void;
  closeComments(): void;
  destroy(): void;
}

/** The frame endpoint's answer (lib/document-serving/artifact-page FreshFrame). */
interface FreshFrame { src: string; origin: string; appOrigin: string; revision: string; editId: string }

/** A draft's refusals are lib/page-drafts DraftRefusalCode, passed through as the server named them. */
type HostShellErrorCode = 'not_found' | 'wrong_origin' | 'unavailable' | 'unauthorized' | 'acting_invalid' | 'acting_refused' | 'invalid_draft' | 'unresolved_draft_files' | 'invalid_draft_csv' | 'draft_too_large' | 'draft_limit';
export class HostShellError extends Error {
  constructor(readonly code: HostShellErrorCode, message: string) { super(message); this.name = 'HostShellError'; }
}

async function freshFrame(win: Window, id: string, search: string, acting: Record<string, string> = {}): Promise<FreshFrame> {
  let response: Response;
  try {
    response = await win.fetch(`/api/page/frame/${encodeURIComponent(id)}${search}`, { credentials: 'same-origin', cache: 'no-store', ...(Object.keys(acting).length ? { headers: acting } : {}) });
  } catch { throw new HostShellError('unavailable', 'The document frame could not be requested.'); }
  // A document this reader may not read is the same uniform 404 the app page gets.
  if (response.status === 404) throw new HostShellError('not_found', `Document ${id} was not found, or this reader may not read it.`);
  if (Object.keys(acting).length && (response.status === 400 || response.status === 403)) {
    const refusal = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (response.status === 400 && refusal?.error === ACTING_INVALID) throw new HostShellError('acting_invalid', 'This reader cannot act at that role in that group.');
    if (response.status === 403 && refusal?.[ACTING_REFUSAL_FIELD] !== undefined) throw new HostShellError('acting_refused', `Document ${id} cannot be read at that role in that group.`);
  }
  const answer = await response.json().catch(() => null) as Partial<FreshFrame> | null;
  if (!response.ok || !answer || typeof answer.src !== 'string' || typeof answer.origin !== 'string' || typeof answer.appOrigin !== 'string' || typeof answer.revision !== 'string')
    throw new HostShellError('unavailable', 'The document frame could not be requested.');
  return { src: answer.src, origin: answer.origin, appOrigin: answer.appOrigin, revision: answer.revision, editId: typeof answer.editId === 'string' ? answer.editId : '' };
}

/** The mount's acting, checked as the header's grammar checks it (contracts acting); null without one. */
function parsedActing(acting: MountActing | undefined): MountActing | null {
  if (acting === undefined) return null;
  const { group, role } = acting ?? {} as Partial<MountActing>;
  const parsed = typeof group === 'string' && typeof role === 'string' ? parseActing(`${group}; role=${role}`) : null;
  if (!parsed || parsed.groupId !== group) throw new HostShellError('acting_invalid', 'acting needs a group id and a role of member or admin.');
  return { group: parsed.groupId, role: parsed.role };
}
const actingHeadersOf = (acting: MountActing | null): Record<string, string> => acting ? { [ACTING_HEADER]: `${acting.group}; role=${acting.role}` } : {};
/** What a mount keeps from its frame, and tells it of its links (contract FrameLinks): see the header. Acting, the frame
 * may open nothing and leave nothing by itself unless the host says `true`. */
function containment(options: { popups?: boolean; topNavigation?: boolean; linkSearch?: string }, acting: MountActing | null) {
  const popups = options.popups === undefined ? !acting : options.popups !== false;
  const topNavigation = options.topNavigation === undefined ? !acting : options.topNavigation !== false;
  const linkSearch = typeof options.linkSearch === 'string' && options.linkSearch.replace(/^\?/, '') ? options.linkSearch.replace(/^\?/, '') : null;
  const links: FrameLinks = { ...(!popups || !topNavigation ? { contained: true as const } : {}), ...(linkSearch ? { search: linkSearch } : {}) };
  return { popups, topNavigation, linkSearch, sandbox: frameSandbox({ popups, topNavigation }), links: Object.keys(links).length ? links : undefined };
}
/**
 * A mount at a lower access (acting, or anything kept from its frame) whose document keeps leaving its frame: the frame's
 * watchdog empties it (./frame-session `onStopped`) and this says so beside it, plainly, and tells the host
 * (`af-document-stopped`). Nothing the document did is shown.
 */
function stoppedNotice(frame: HTMLIFrameElement, emit: (name: string, detail: unknown) => void, onStop: () => void): () => void {
  return () => {
    onStop();
    const note = frame.ownerDocument.createElement('p');
    note.setAttribute('role', 'status');
    note.setAttribute('data-af-frame-stopped', '');
    note.textContent = 'This page tried to leave its frame, so it was stopped.';
    frame.after(note);
    emit('af-document-stopped', {});
  };
}
const lowered = (acting: MountActing | null, kept: ReturnType<typeof containment>): boolean => !!acting || !kept.popups || !kept.topNavigation || !!kept.linkSearch;
/**
 * May a reader's link to `path` (on the app) be followed in this browser, at the person's own access? Always, unless
 * acting and it is an address the role is read at (contracts `actingApplies`): followed, it would be read as them in full.
 */
const followable = (acting: MountActing | null, path: string, win: Window): boolean => {
  if (!acting) return true;
  try { return !actingApplies(new URL(path, win.location.origin).pathname); } catch { return false; }
};

/** Mount document `id` into `container`. Rejects with a HostShellError when it cannot. */
export async function mountDocument(container: HTMLElement, options: MountDocumentOptions, win: Window = window, hooks: MountDocumentHooks = {}): Promise<MountedDocument> {
  const search = options.search ?? '';
  const acting = parsedActing(options.acting);
  const actingHeaders = actingHeadersOf(acting);
  // Asked for, the comments module loads beside the frame's ticket, never after it.
  const commentsModule = options.comments
    ? (hooks.loadComments ?? (() => import(/* @vite-ignore */ new URL(HOST_COMMENTS_PATH, win.location.href).href) as Promise<HostCommentsModule>))()
    : null;
  commentsModule?.catch(() => {});
  const first = await freshFrame(win, options.id, search, actingHeaders);
  if (first.appOrigin !== win.location.origin) throw new HostShellError('wrong_origin', `This document trusts only ${first.appOrigin} as its parent; a host page must be served there, not at ${win.location.origin}.`);
  const { origin, id } = { origin: first.origin, id: options.id };
  let revision = first.revision;
  const doc = container.ownerDocument;
  const emit = (name: string, detail: unknown, cancelable = false) => container.dispatchEvent(new (win as unknown as typeof globalThis).CustomEvent(name, { detail, cancelable }));
  const nonceListeners = new Set<(nonce: string) => void>();

  const frame = doc.createElement('iframe');
  const kept = containment(options, acting);
  frame.setAttribute('sandbox', kept.sandbox);
  frame.setAttribute('allow', FRAME_ALLOW);
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.title = options.title ?? 'Document';
  frame.src = first.src;
  container.append(frame);

  // Each mount owns its choice. A click obtains a fresh frame ticket and reruns one-shot reads as well as watches.
  let selection: {user:string;group:string} | undefined;
  let notice: HTMLElement | undefined;
  let shown: {user:string;group:string} | undefined;
  const bridge = createFrameBridgeParent({
    win, frame, frameOrigin: origin, id,
    editId: () => first.editId, source: () => null, links: kept.links,
    // Acting, the page's relayed requests ask at that access too.
    ...(acting ? { appFetch: (path: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      for (const [name, value] of Object.entries(actingHeaders)) headers.set(name, value);
      return win.fetch(path, { ...init, headers, credentials: 'same-origin', cache: 'no-store' });
    } } : {}),
    // No upload session: the bridge refuses uploads before any request.
    htmlContext: () => ({ revision, readOnly: false, selection }),
    onReaderScope(scope) {
      if (!selection || selection.user !== scope.user) selection = {user:scope.user,group:scope.group};
      if (shown?.user === scope.user && shown.group === scope.group && !scope.choices.length) return;
      shown = scope;
      notice ??= doc.createElement('section');
      notice.setAttribute('aria-label', 'Data access');
      notice.textContent = 'Viewing as ' + scope.name;
      // Keep the frame's top edge stable while an asynchronous read finishes or a selection is in progress.
      frame.after(notice);
      if (scope.choices.length) notice.append(' · Access denied as ' + scope.name + '. ');
      for (const group of scope.choices) {
        const button = doc.createElement('button');
        button.type = 'button';
        button.textContent = (scope.requestAccess ? 'Request access as ' : 'Switch to ') + group.name;
        button.onclick = () => {
          selection = {user:scope.user, group:group.id};
          notice?.remove(); shown = undefined;
          reload();
        };
        notice.append(button);
      }
    },
    onReady: (nonce) => { if (nonce) emit('af-document-ready', { nonce }); for (const listener of [...nonceListeners]) listener(nonce); },
    onScroll: (scroll) => emit('af-document-scroll', scroll),
    onClosed: (reason) => emit('af-document-closed', { reason }),
    onUrlValues: (search, push) => emit('af-document-url-values', { search, push }),
  });
  const stopEvents = bridge.subscribe((event) => {
    emit('af-document-event', event);
    const data = event as { type?: unknown; nonce?: unknown; selection?: unknown } | null;
    if (data?.type === 'mx:selection' && data.nonce === bridge.nonce) emit('af-document-selection', data.selection ?? null);
  });
  const remint = async (documentId: string) => { try { return (await freshFrame(win, documentId, search, actingHeaders)).src; } catch { return null; } };
  // Stopped (a lower-access document that kept leaving): nothing loads the frame again, not a reload nor a new version.
  let halted = false;
  const stopSession = keepFrameSession({ win, frame, origin, id, remint, ...(lowered(acting, kept) ? { onStopped: stoppedNotice(frame, emit, () => { halted = true; }) } : {}) });
  // A link to an app path: the host may take it (preventDefault on the event), else the tab follows it. A new tab the
  // reader asked for, to any address: the host may take it (`af-document-open`), else it opens.
  // Acting, every app link in this tab is the host's to take first, and one read at the role is never followed here.
  const stopNavigation = answerFrameNavigation({
    win, frame, frameOrigin: origin,
    navigate: (path) => { if (emit('af-document-navigate', { path }, true) && followable(acting, path, win)) win.location.assign(path); },
    openTab: (path) => emit('af-document-open', { path }, true) && followable(acting, path, win),
    openOutside: (href, newTab) => emit('af-document-outside', { href, newTab }, true),
    ...(acting ? { leave: (path: string) => { if (emit('af-document-navigate', { path }, true) && followable(acting, path, win)) win.location.assign(path); } } : {}),
  });
  const reload = () => { if (!halted) void remint(id).then((src) => { if (src && !halted) frame.src = src; }); };
  const followVersion = (version: number, live = 0) => followHtmlVersion({
    version, live, frame: bridge, reload,
    refresh: async (drawn, shown) => {
      const next = Number(shown);
      if (!Number.isInteger(next) || next < drawn) return false;
      revision = String(next);
      return true;
    },
  });
  // The discussion, once its module arrives; what the shell asked of it before then is kept and handed over.
  let mode: HostMode | null = null;
  let comments: HostComments | null = null;
  let wanted: { open: boolean; panel: HTMLElement | null } = { open: false, panel: null };
  let destroyed = false;
  void commentsModule?.then(({ mountHostComments, stylesheet }) => {
    if (destroyed) return;
    comments = mountHostComments({
      win, id, stylesheet, emit, bridge, frame, mode, presence: options.presence === true, acting,
      nonce: () => bridge.nonce, onNonce: (listener) => { nonceListeners.add(listener); return () => { nonceListeners.delete(listener); }; },
      version: Number(first.revision) || 0, editId: first.editId,
      followVersion: (version, live) => { void followVersion(version, live); },
      notifyData: (datasets) => bridge.invalidate(datasets),
    });
    if (wanted.open) comments.open(wanted.panel);
  }, () => emit('af-document-comments-unavailable', {}));

  return {
    frame, origin, bridge, acting: acting ? { ...acting } : null, popups: kept.popups, topNavigation: kept.topNavigation, linkSearch: kept.linkSearch,
    get revision() { return revision; },
    setMode(next) { mode = next; bridge.send({ type: STORY_READER_MODE_MESSAGE, mode: next }); comments?.setMode(next); },
    setDesignSystem: (name, mode) => bridge.send({ type: 'mx:design-system', name, mode }),
    select: (path, selectOptions) => bridge.send({ type: 'mx:select', path, ...(selectOptions?.reveal ? { reveal: true } : {}) }),
    scrollToHash(hash) {
      if (!/^#\S{1,512}$/.test(hash)) return;
      try { frame.contentWindow?.postMessage({ type: STORY_FRAME_HASH_MESSAGE, hash }, origin); } catch { /* the frame went away */ }
    },
    setUrlValues(search) {
      if (urlValuesOf({ type: STORY_URL_VALUES_MESSAGE, search }) === null) return;
      try { frame.contentWindow?.postMessage({ type: STORY_URL_VALUES_MESSAGE, search }, origin); } catch { /* the frame went away */ }
    },
    setInset: (px) => bridge.setTopInset(px),
    followVersion,
    notifyData: (datasets) => bridge.invalidate(datasets),
    openComments(panel) { wanted = { open: true, panel: panel ?? null }; comments?.open(panel ?? null); },
    closeComments() { wanted = { open: false, panel: null }; comments?.close(); },
    destroy() { destroyed = true; notice?.remove(); selection = undefined; comments?.destroy(); nonceListeners.clear(); stopEvents(); stopNavigation(); stopSession(); bridge.dispose(); frame.remove(); },
  };
}

/** A file beside a draft's page, by its path in the page's folder. */
export interface DraftFileInput { path: string; bytes: Uint8Array; contentType?: string }
export interface MountDraftOptions {
  /** The page's source, as written. */
  html: string;
  /** The page's own path in its folder (default `index.html`): its relative links resolve from here. */
  entryPath?: string;
  files: DraftFileInput[];
  /** The frame's accessible name. */
  title?: string;
  /**
   * The host's explicit choice for this mount: the page's `default:` links read the install's default connection
   * live, as the signed-in reader (the person this page is shown to). Off by default: they are refused in the frame.
   */
  liveSql?: boolean;
  /** The frame's height follows the page's (`af-draft-size`), so the whole page shows with no scroll of its own. */
  fitHeight?: boolean;
  /** The frame offers Comment; the reader's choice arrives as `af-draft-comment` with the selection. */
  comments?: boolean;
  /**
   * Show it as the signed-in person acting at this lower role in this one group (contracts acting): the draft is asked
   * for, and every live statement relayed, with `X-Artifactbin-Acting`, and its live reads run only at that access.
   * The mount says so (`acting`). Comments go with it: a draft's are the host's own. Refused: `acting_invalid`.
   */
  acting?: MountActing;
  /** false: the frame may not open a window or tab by itself (see the header). Default true; false when acting. */
  popups?: boolean;
  /** false: the frame may not load another document in the whole tab (see the header). Default true; false when acting. */
  topNavigation?: boolean;
  /** The query a reader's link to one of the app's documents carries from the browser's own menu (see the header). */
  linkSearch?: string;
}
export interface MountedDraft {
  readonly frame: HTMLIFrameElement;
  /** The draft's own origin: the only one its messages count from. */
  readonly origin: string;
  readonly bridge: FrameBridgeParent;
  /** The page's `default:` link names (live data it reads), and whether this mount allowed them. */
  readonly connections: readonly string[];
  readonly liveSql: boolean;
  /** The acting this draft is shown and reads live at, as the server applied it; null for the person's own access. */
  readonly acting: MountActing | null;
  /** Whether the frame may open a window or tab by itself (its sandbox's popup permissions). */
  readonly popups: boolean;
  /** Whether the frame may load another document in the whole tab (its sandbox's top navigation). */
  readonly topNavigation: boolean;
  /** The query its links carry from the browser's own menu, or null. */
  readonly linkSearch: string | null;
  setMode(mode: Mode): void;
  setDesignSystem(name: string, mode: Mode): void;
  setInset(px: number): void;
  /** Load the draft afresh (a new ticket for the same content). */
  reload(): void;
  destroy(): void;
}
interface DraftAnswer { src: string; origin: string; appOrigin: string; connections: string[]; liveSql: boolean; acting: MountActing | null }
const DRAFT_CODES = new Set<string>(['invalid_draft', 'unresolved_draft_files', 'invalid_draft_csv', 'draft_too_large', 'draft_limit']);

function base64Of(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

async function freshDraft(win: Window, body: string, acting: MountActing | null): Promise<DraftAnswer> {
  let response: Response;
  try {
    response = await win.fetch('/api/page/drafts', { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json', ...actingHeadersOf(acting) }, body });
  } catch { throw new HostShellError('unavailable', 'The draft could not be requested.'); }
  const answer = await response.json().catch(() => null) as Partial<DraftAnswer> & { error?: unknown; message?: unknown } | null;
  if (response.status === 401) throw new HostShellError('unauthorized', 'Sign in to show this draft.');
  if (acting && response.status === 400 && answer?.error === ACTING_INVALID) throw new HostShellError('acting_invalid', 'This reader cannot act at that role in that group.');
  if (!response.ok || !answer || typeof answer.src !== 'string' || typeof answer.origin !== 'string' || typeof answer.appOrigin !== 'string') {
    const code = typeof answer?.error === 'string' && DRAFT_CODES.has(answer.error) ? answer.error as HostShellErrorCode : 'unavailable';
    throw new HostShellError(code, typeof answer?.message === 'string' ? answer.message : 'The draft could not be shown.');
  }
  // The server must say it applied exactly the access asked for: a draft is never shown at another one.
  const applied = answer.acting && typeof answer.acting === 'object' ? answer.acting : null;
  if (acting ? applied?.group !== acting.group || applied?.role !== acting.role : applied !== null) throw new HostShellError('acting_invalid', 'The draft was not shown at the access asked for.');
  return { src: answer.src, origin: answer.origin, appOrigin: answer.appOrigin, connections: Array.isArray(answer.connections) ? answer.connections.filter((name): name is string => typeof name === 'string') : [], liveSql: answer.liveSql === true, acting };
}

/** Mount the reader's own draft into `container`. Rejects with a HostShellError (a draft's refusal keeps its code). */
export async function mountDraft(container: HTMLElement, options: MountDraftOptions, win: Window = window): Promise<MountedDraft> {
  const body = JSON.stringify({ html: options.html, ...(options.entryPath ? { entryPath: options.entryPath } : {}), ...(options.title ? { title: options.title } : {}), ...(options.liveSql ? { liveSql: true } : {}),
    files: options.files.map((file) => ({ path: file.path, base64: base64Of(file.bytes), ...(file.contentType ? { contentType: file.contentType } : {}) })) });
  const acting = parsedActing(options.acting);
  const first = await freshDraft(win, body, acting);
  if (first.appOrigin !== win.location.origin) throw new HostShellError('wrong_origin', `This draft trusts only ${first.appOrigin} as its parent; a host page must be served there, not at ${win.location.origin}.`);
  const { origin } = first;
  const label = new URL(origin).hostname.split('.')[0]!;
  const emit = (name: string, detail: unknown, cancelable = false) => container.dispatchEvent(new (win as unknown as typeof globalThis).CustomEvent(name, { detail, cancelable }));
  const frame = container.ownerDocument.createElement('iframe');
  const kept = containment(options, acting);
  frame.setAttribute('sandbox', kept.sandbox);
  frame.setAttribute('allow', FRAME_ALLOW);
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.title = options.title ?? 'Draft';
  frame.src = first.src;
  container.append(frame);
  // Nothing a draft asks of its parent reaches the app (no document, no session, no upload, no write) except, when this
  // mount allowed it, a read of its `default:` links: the bridge's pinned SQL relay, sent on to the draft's own door.
  const id = `draft:${label}`;
  const refuse = async () => new Response(JSON.stringify({ error: 'unavailable', message: 'a draft reads only its own files' }), { status: 403, headers: { 'content-type': 'application/json' } });
  const relay = async (path: string, init: RequestInit): Promise<Response> => {
    if (!first.liveSql || path !== `/api/artifacts/${encodeURIComponent(id)}/sql` || typeof init.body !== 'string') return refuse();
    const sent = JSON.parse(init.body) as { sql?: unknown; params?: unknown };
    const ask = () => win.fetch('/api/page/drafts/sql', { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json', ...actingHeadersOf(acting) }, body: JSON.stringify({ draft: label, sql: sent.sql, params: sent.params ?? {} }) });
    const answer = await ask();
    // A draft the server forgot while the page sat open (its time ran out, or a cap): shown again, the same bytes at the
    // same access, once, and the statement asked again. After a restart it moves instead (`af-draft-moved`, remint).
    if (answer.status !== 404 || (await answer.clone().json().catch(() => null) as { error?: unknown } | null)?.error !== 'unavailable') return answer;
    return await remint() ? ask() : answer;
  };
  const bridge = createFrameBridgeParent({
    win, frame, frameOrigin: origin, id,
    editId: () => '', source: () => null, appFetch: relay, links: kept.links,
    htmlContext: () => ({ revision: 'draft', readOnly: true }),
    // Every new controller (a reload starts one) is granted Comment again: a grant does not outlive its document.
    onReady: (nonce) => { if (nonce && options.comments) bridge.send({ type: 'mx:selection-actions', edit: false, annotate: true, select: false }); if (nonce) emit('af-document-ready', { nonce }); },
    onScroll: (scroll) => emit('af-document-scroll', scroll),
    onSize: (size) => { if (options.fitHeight) frame.style.height = `${size.height}px`; emit('af-draft-size', size); },
    onClosed: (reason) => emit('af-document-closed', { reason }),
  });
  const stopEvents = bridge.subscribe((event) => {
    emit('af-document-event', event);
    const data = event as { type?: unknown; nonce?: unknown; action?: unknown; selection?: unknown } | null;
    if (options.comments && data?.type === 'mx:selection-action' && data.action === 'annotate' && data.nonce === bridge.nonce && data.selection) emit('af-draft-comment', data.selection);
  });
  // The same content keeps its origin while this server holds the key; after a restart it moves, and the frame's
  // bridge cannot follow: the host is told (`af-draft-moved`) and mounts the draft again.
  const remint = async () => {
    try { const next = await freshDraft(win, body, acting); if (next.origin === origin) return next.src; emit('af-draft-moved', { origin: next.origin }); return null; }
    catch (error) { emit('af-draft-unavailable', { code: error instanceof HostShellError ? error.code : 'unavailable', message: error instanceof Error ? error.message : '' }); return null; }
  };
  let halted = false;
  const stopSession = keepFrameSession({ win, frame, origin, id, remint, ...(lowered(acting, kept) ? { onStopped: stoppedNotice(frame, emit, () => { halted = true; }) } : {}) });
  const stopNavigation = answerFrameNavigation({ win, frame, frameOrigin: origin, navigate: (path) => emit('af-document-navigate', { path }), openTab: (path) => emit('af-document-open', { path }, true) && followable(acting, path, win), openOutside: (href, newTab) => emit('af-document-outside', { href, newTab }, true),
    ...(acting ? { leave: (path: string) => { if (emit('af-document-navigate', { path }, true) && followable(acting, path, win)) win.location.assign(path); } } : {}) });
  return {
    frame, origin, bridge, connections: first.connections, liveSql: first.liveSql, acting: acting ? { ...acting } : null, popups: kept.popups, topNavigation: kept.topNavigation, linkSearch: kept.linkSearch,
    setMode: (mode) => bridge.send({ type: STORY_READER_MODE_MESSAGE, mode }),
    setDesignSystem: (name, mode) => bridge.send({ type: 'mx:design-system', name, mode }),
    setInset: (px) => bridge.setTopInset(px),
    reload() { if (!halted) void remint().then((src) => { if (src && !halted) frame.src = src; }); },
    destroy() { stopEvents(); stopNavigation(); stopSession(); bridge.dispose(); frame.remove(); },
  };
}
