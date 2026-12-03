/* @jsxImportSource solid-js */
/**
 * THE HOST COMMENTS MODULE: the reader's discussion for a document another shell on the app's origin mounts with
 * /af/host.js (`mountDocument(container, { id, comments: true })`, lib/html-reader/host-shell), which imports this
 * module (built apart by lib/html-runtime/build-portable-chrome.server, pinned beside it) only when the shell asks.
 *
 * It is the app's own document discussion, not a copy: ./ReaderDiscussion (the frame's selection actions and the
 * comments layer) over the document's live stream (../editor/create-live-artifact) and, when asked, the reader's
 * presence (./create-reader-presence), drawn in trusted shadow roots carrying the app's sheet
 * (lib/ui-runtime/trusted-overlay-host): the marks, composer and popovers in the top layer over the shell, the rail
 * either there too or inside an element the shell gives (`open(panel)`). On a phone the rail is a bottom sheet.
 *
 * Access: nothing here decides anything the doors do not decide again. The reader's role, sign-in and the served open
 * count come from the app page's own admission door (`GET /api/page/artifact/<id>`), the comments and their writes,
 * mentions, presence and the stream from the same doors the app's document page calls, as this origin's session.
 *
 * ACTING (`acting`, contracts acting): one backend over lib/artifact-backend acting-transport makes every one of those
 * requests, the stream and every image at that role, as the person: they read what the role reads, and post as
 * themselves where the role may. The admission must say it was decided at exactly that role (its `acting`); any other
 * answer (a front door that dropped the header, a refusal of the role) shows no discussion at all
 * (`af-document-comments-unavailable`), never one at the person's own access.
 *
 * Look: the shell's theme tokens (the documented contract, `/af/manifest.json` `theme`) when it sets them on its page
 * (`--background` and the rest): they are read at each root's host and mapped onto the app's own tokens; without them
 * the app's own look. Light or dark is the shell's `setMode`, else the page's `data-theme`.
 *
 * Events on the shell's container: `af-document-comments` {open, unread, panel} (unread: open threads that changed on
 * the stream while the rail was closed, since this mount: a count this module keeps, not a server one),
 * `af-document-thread` {id}, `af-document-presence` {viewers, total}, `af-document-sign-in` (cancelable: the reader
 * needs to sign in to comment or react; the default goes to the sign-in page).
 */
import { createEffect, createSignal, on, untrack } from 'solid-js';
import { render } from 'solid-js/web';
import type { ArtifactRole } from '@artifactbin/contracts/sharing';
import { createHttpBackend } from '@/lib/artifact-backend';
import { actingTransport } from '@/lib/artifact-backend/acting-transport';
import { loginHref } from '@/lib/http/login-href';
import { SessionProvider, useSession } from '@/solid/lib/session';
import type { DocumentRuntimeRef } from '@/lib/html-reader/document-endpoint';
import type { HostComments, HostCommentsOptions, HostMode } from '@/lib/html-reader/host-comments-contract';
import { createTrustedOverlayHost } from '@/lib/ui-runtime/trusted-overlay-host';
import { configureTrustedUiStyles } from '@/lib/ui-runtime/trusted-ui-styles';
import { createLiveArtifact } from '../editor/create-live-artifact';
import { documentAdmissionReader } from './refresh-admission';
import { createReaderDiscussion } from './create-reader-discussion';
import { createReaderPresence } from './create-reader-presence';
import { HOST_THEME_ATTR, HOST_THEME_CSS, hostSetsTheme } from './host-theme';
import { ReaderDiscussion } from './ReaderDiscussion';

/** What the admission door answers that the discussion reads (lib/document-serving/artifact-page). */
interface PageAnswer { role?: ArtifactRole; kind?: string; archived?: unknown; acting?: { group?: unknown; role?: unknown } | null; surface?: { openAnnotations?: number; version?: number; editId?: string } }

type TrustedRoot = ReturnType<typeof createTrustedOverlayHost>;

export function mountHostComments(options: HostCommentsOptions): HostComments {
  const { win, id, bridge } = options;
  const doc = win.document;
  configureTrustedUiStyles(options.stylesheet);
  let mode: HostMode | null = options.mode;
  const roots = new Set<TrustedRoot>();
  /** Each root gets the token bridge beside the app's sheet, its light or dark, and the shell's tokens when it sets them. */
  const dress = (root: TrustedRoot, themed: HTMLElement) => {
    const style = doc.createElement('style');
    style.textContent = HOST_THEME_CSS;
    root.host.shadowRoot!.append(style);
    const inner = root.content.parentElement!;
    if (hostSetsTheme(win, themed)) inner.setAttribute(HOST_THEME_ATTR, '');
    if (mode) root.setTheme(mode);
    roots.add(root);
    return root;
  };
  // Marks, the composer and every popover: the top layer over the shell (the "navigation" root popovers find).
  const overlay = dress(createTrustedOverlayHost({ doc, layer: 'navigation', overlay: true }), doc.documentElement);
  const [railOpen, setRailOpen] = createSignal(false);
  const [panel, setPanel] = createSignal<TrustedRoot | null>(null);
  const [nonce, setNonce] = createSignal(options.nonce() || null);
  const stopNonce = options.onNonce((next) => setNonce(next || null));
  const runtimeRef: DocumentRuntimeRef = { current: bridge };
  const acting = options.acting ?? null;
  const transport = acting ? actingTransport(acting, win) : null;
  /** An admission decided at another access than the one asked for is no admission here. */
  const asAsked = (answer: PageAnswer | null): PageAnswer | null => {
    if (!answer) return null;
    const applied = answer.acting ?? null;
    return (acting ? applied?.group === acting.group && applied?.role === acting.role : applied === null) ? answer : null;
  };
  let unavailable = false;

  // The app's session context, as its own pages have it: the discussion reads who is signed in from it (reacting,
  // a reader's own comments), and without it every reader would look signed out.
  const unmount = render(() => <SessionProvider>{(() => {
    // Every request the discussion makes, its stream and its images: one backend, at the mount's access.
    const backend = createHttpBackend(id, transport ? { transport } : {});
    const [page, setPage] = createSignal<PageAnswer | null>(null);
    const refreshAdmission = documentAdmissionReader<PageAnswer>(win, id, next => {
      const admitted = asAsked(next);
      // Acting, a refusal of the role or an answer at another access: no discussion, and the host is told once.
      if ((next || acting) && !admitted && !unavailable) { unavailable = true; options.emit('af-document-comments-unavailable', {}); }
      setPage(admitted);
    }, transport ? { send: transport.fetch, acting: true } : {});
    void refreshAdmission();
    const [head, setHead] = createSignal({ version: options.version, editId: options.editId });
    const discussion = createReaderDiscussion({
      reader: () => ({ role: page()?.role ?? 'viewer', accountSession: page()?.kind === 'account', archived: !!page()?.archived }),
      railOpen, onRailOpenChange: (open) => { if (open) hostComments.open(lastPanel); else hostComments.close(); },
      servedCount: () => page()?.surface?.openAnnotations, win,
    });
    const [membershipRevision, setMembershipRevision] = createSignal(0);
    const ready = () => !!page() && !!nonce();
    const presence = options.presence
      ? createReaderPresence({ id, revision: () => String(head().version || 1), runtimeRef, nonce, backend, enabled: ready })
      : null;
    createLiveArtifact({
      backend, id, initialEditId: options.editId, initialVersion: options.version,
      // Acting, the stream is the transport's own (an EventSource could not carry the role).
      get enabled() { return !!page() && (transport ? typeof ReadableStream === 'function' : typeof EventSource === 'function'); },
      // The frame draws a new version itself (the host module's followVersion); this page keeps the head comments are made on.
      onPublication: (version, editId, _title, liveRevision) => {
        if (editId && version >= untrack(head).version) setHead({ version, editId });
        options.followVersion(version, liveRevision ?? 0);
      },
      onConnectionChange: () => { setMembershipRevision(n => n + 1); void refreshAdmission(); },
      onData: (event) => {
        if (event.datasets.includes('_members')) setMembershipRevision((n) => n + 1);
        options.notifyData(event.datasets);
      },
      onAnnotations: discussion.setLiveAnnotations,
      ...(presence ? { onPresence: presence.receive } : {}),
    });
    // Unread: an open thread whose newest comment, by someone else, arrived while the rail was closed (since this mount).
    const { session } = useSession();
    const me = () => session()?.user?.id ?? null;
    const seen = new Map<string, string>();
    let primed = false;
    const [unread, setUnread] = createSignal<ReadonlySet<string>>(new Set());
    createEffect(on([discussion.openRows, discussion.railOpen], ([rows, open]) => {
      if (!rows) return;
      const next = new Set<string>();
      for (const row of rows) {
        const newest = row.thread.at(-1);
        const signature = newest?.id ?? row.id;
        if (!primed || open || newest?.author?.user_id === untrack(me)) seen.set(row.id, signature);
        else if (seen.get(row.id) !== signature) next.add(row.id);
      }
      primed = true;
      setUnread(next);
    }));
    createEffect(() => options.emit('af-document-comments', { open: discussion.openCount(), unread: unread().size, panel: discussion.railOpen() }));
    if (presence) createEffect(() => options.emit('af-document-presence', { viewers: presence.viewers().map(({ id: viewer, label, colorId }) => ({ id: viewer, label, colorId })), total: presence.total() }));
    const signIn = () => { if (options.emit('af-document-sign-in', {}, true)) win.location.assign(loginHref(win.location, 'comment')); };
    return <>{page() && <ReaderDiscussion id={id} backend={backend} discussion={discussion}
      runtimeRef={runtimeRef} ready={ready()} nonce={nonce()} editId={head().editId} canDeleteAny={page()!.role === 'owner'}
      onOpenThreadChange={(thread) => options.emit('af-document-thread', { id: thread })} onSignIn={signIn}
      membershipRevision={membershipRevision()} topOffset={Math.max(0, Math.round(bridge.getViewportRect().top))}
      railHost={panel()?.content} frame={options.frame} />}</>;
  })()}</SessionProvider>, overlay.content);

  /** The element the shell last gave the rail: a rail the comments open themselves (a mark pressed) opens there too. */
  let lastPanel: HTMLElement | null = null;
  const dropPanel = () => { const root = panel(); if (!root) return; roots.delete(root); root.dispose(); setPanel(null); };
  const hostComments: HostComments = {
    open(target) {
      lastPanel = target ?? null;
      if (!target) dropPanel();
      else if (panel()?.host.parentElement !== target) { dropPanel(); setPanel(dress(createTrustedOverlayHost({ doc, parent: target }), target)); }
      setRailOpen(true);
    },
    close() { setRailOpen(false); dropPanel(); },
    setMode(next) {
      mode = next;
      for (const root of roots) {
        root.setTheme(next);
        // A shell may set (or change) its tokens with its mode.
        const inner = root.content.parentElement!;
        inner.toggleAttribute(HOST_THEME_ATTR, hostSetsTheme(win, root.host.parentElement ?? doc.documentElement));
      }
    },
    destroy() { stopNonce(); unmount(); dropPanel(); overlay.dispose(); roots.clear(); transport?.dispose(); },
  };
  return hostComments;
}
