/* @jsxImportSource solid-js */
/**
 * The host comments module (../browser-host-comments): what a shell on the app's origin gets with `comments: true`
 * (lib/html-reader/host-shell). The frame's selection actions follow the reader's role as the app's own document page
 * grants them (../ReaderDiscussion); the served open count reaches the shell's events; the rail opens inside the shell's
 * panel, in a trusted root wearing the shell's theme tokens and its light or dark. The frame is a fake bridge, every
 * request the real backends over a stubbed `fetch` (./annotation-rig).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import type { ArtifactRole } from '@artifactbin/contracts/sharing';
import { OPTIONAL_THEME_TOKENS, THEME_TOKENS } from '@/lib/html-systems';
import type { FrameBridgeParent } from '@/lib/html-reader/frame-bridge/parent';
import type { HostComments } from '@/lib/html-reader/host-comments-contract';
import { cleanup } from '@/solid/__tests__/helpers';
import { ANN, NONCE, RESOLVED, fetchCalls, flush, installAnnotationFetch, knobs } from './annotation-rig';
import { mountHostComments } from '../browser-host-comments';
import { HOST_THEME_ATTR, HOST_THEME_CSS } from '../host-theme';
import { replaceComment } from './comment-input';
import { stubFetch } from '@/test/helpers/fetch-stub';

const mounted: HostComments[] = [];
beforeEach(() => installAnnotationFetch());
afterEach(() => {
  for (const comments of mounted.splice(0)) comments.destroy();
  cleanup(); sessionStorage.clear(); document.documentElement.removeAttribute('style'); document.body.replaceChildren(); vi.unstubAllGlobals();
});

type Acting = { group: string; role: 'member' | 'admin' };
/** The admission door's answer for this reader, and the session's, in front of the rig's annotation doors. */
function serve(page: { role: ArtifactRole; kind: 'account' | 'none'; openAnnotations?: number; acting?: Acting | null }, routes: Parameters<typeof stubFetch>[0] = {}, onCall?: (url: string, init?: RequestInit) => void) {
  const annotations = globalThis.fetch;
  stubFetch({
    '/api/page/artifact/*': { role: page.role, kind: page.kind, archived: null, ...(page.acting ? { acting: page.acting } : {}), surface: { openAnnotations: page.openAnnotations ?? 0 } },
    '/api/page/session': { kind: page.kind, user: page.kind === 'account' ? { id: 'usr_me' } : null },
    ...routes,
  }, { fallback: (url, init) => annotations(url, init), ...(onCall ? { onCall } : {}) });
}

function mount(page: Parameters<typeof serve>[0], { signIn = true, presence = false, acting = null as Acting | null, routes = {} as Parameters<typeof stubFetch>[0], onCall = undefined as ((url: string, init?: RequestInit) => void) | undefined } = {}) {
  serve(page, routes, onCall);
  const sent: Array<Record<string, unknown>> = [];
  const listeners = new Set<(event: unknown) => void>();
  const bridge = {
    nonce: NONCE, send: (command: Record<string, unknown>) => sent.push(command), invalidate: vi.fn(),
    subscribe: (listener: (event: unknown) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    getViewportRect: () => new DOMRect(0, 56, 800, 600), dispose: () => {},
  } as unknown as FrameBridgeParent;
  const events: Array<{ name: string; detail: unknown }> = [];
  const signInEvents: CustomEvent[] = [];
  const container = document.createElement('div');
  if (!signIn) container.addEventListener('af-document-sign-in', (event) => event.preventDefault());
  const comments = mountHostComments({
    win: window, id: 'doc1', stylesheet: '', bridge, frame: document.createElement('iframe'), version: 3, editId: 'e3', mode: null, presence, acting,
    emit: (name, detail, cancelable) => {
      const event = new CustomEvent(name, { detail, cancelable });
      const allowed = container.dispatchEvent(event);
      events.push({ name, detail });
      if (name === 'af-document-sign-in') signInEvents.push(event);
      return allowed;
    },
    nonce: () => NONCE, onNonce: () => () => {}, followVersion: vi.fn(), notifyData: vi.fn(),
  });
  mounted.push(comments);
  const fromFrame = (event: unknown) => { for (const listener of [...listeners]) listener(event); };
  const grants = () => sent.filter((command) => command.type === 'mx:selection-actions');
  return { comments, sent, events, fromFrame, grants, signInEvents };
}

const selection = { kind: 'text', path: '1', nodeId: 'p1', tag: 'p', rect: { x: 0, y: 0, width: 10, height: 10 }, className: '', style: '', ancestors: [], quote: 'Revenue' };

it('grants the frame its comment action exactly as the app page does: a commenter and a signed-out reader, never a signed-in viewer', async () => {
  const commenter = mount({ role: 'commenter', kind: 'account' });
  await waitFor(() => expect(commenter.grants().at(-1)).toEqual({ type: 'mx:selection-actions', edit: false, annotate: true }));
  commenter.comments.destroy();

  const viewer = mount({ role: 'viewer', kind: 'account' });
  await waitFor(() => expect(viewer.grants().at(-1)).toEqual({ type: 'mx:selection-actions', edit: false, annotate: false }));
  // A forged action from the frame is refused by the same recheck.
  viewer.fromFrame({ type: 'mx:selection-action', nonce: NONCE, action: 'annotate', selection });
  await flush();
  expect(viewer.events.some((event) => event.name === 'af-document-sign-in')).toBe(false);
  viewer.comments.destroy();

  // Signed out, the action is offered and asks the shell to sign the reader in (the shell took it: preventDefault).
  const guest = mount({ role: 'viewer', kind: 'none' }, { signIn: false });
  await waitFor(() => expect(guest.grants().at(-1)).toEqual({ type: 'mx:selection-actions', edit: false, annotate: true }));
  guest.fromFrame({ type: 'mx:selection-action', nonce: NONCE, action: 'annotate', selection });
  expect(guest.events.filter((event) => event.name === 'af-document-sign-in')).toHaveLength(1);
});

it('keeps selection eager on an empty document and follows a resolved reply link in the mounted rail', async () => {
  const { comments, events, grants } = mount({ role: 'commenter', kind: 'account' });
  await waitFor(() => expect(grants().at(-1)?.annotate).toBe(true));
  await flush();
  expect(fetchCalls.some(({ url }) => url.includes('/annotations'))).toBe(false);

  const panel = document.body.appendChild(document.createElement('aside'));
  comments.open(panel);
  const shadow = panel.querySelector('[data-trusted-ui]')!.shadowRoot as unknown as HTMLElement;
  await within(shadow).findByRole('region', { name: 'Annotation sidebar' });

  const initial = window.location.href;
  try {
    window.history.pushState(null, '', '?comment=ann_reply');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await waitFor(() => expect(events).toContainEqual({ name: 'af-document-thread', detail: { id: RESOLVED.id } }));
    expect(await within(shadow).findByText('verified and corrected')).toBeVisible();
  } finally {
    window.history.replaceState(null, '', initial);
  }
});

it('reports the open threads, draws the rail inside the shell\'s panel in the shell\'s tokens, and follows its light or dark', async () => {
  // The shell sets the documented tokens on its page.
  document.documentElement.style.setProperty('--background', 'rgb(247, 243, 234)');
  const { comments, events, sent, fromFrame } = mount({ role: 'commenter', kind: 'account', openAnnotations: 1 });
  await waitFor(() => expect(events).toContainEqual({ name: 'af-document-comments', detail: { open: 1, unread: 0, panel: false } }));
  // The open thread is pinned in the frame.
  await waitFor(() => expect(sent.some((command) => command.type === 'mx:annotations' && (command.pins as Array<{ id: string }>)?.some((pin) => pin.id === ANN.id))).toBe(true));

  const panel = document.body.appendChild(document.createElement('aside'));
  comments.open(panel);
  const host = panel.querySelector('[data-trusted-ui]')!;
  expect(host).not.toBeNull();
  const rail = await within(host.shadowRoot as unknown as HTMLElement).findByRole('region', { name: 'Annotation sidebar' });
  expect(rail).toBeTruthy();
  await waitFor(() => expect(events.at(-1)).toEqual({ name: 'af-document-comments', detail: { open: 1, unread: 0, panel: true } }));
  const root = host.shadowRoot!.querySelector('[data-trusted-ui-root]')!;
  expect(root.hasAttribute(HOST_THEME_ATTR)).toBe(true);
  comments.setMode('dark');
  expect(root.getAttribute('data-theme')).toBe('dark');
  comments.close();
  expect(panel.querySelector('[data-trusted-ui]')).toBeNull();
  expect(events.at(-1)).toEqual({ name: 'af-document-comments', detail: { open: 1, unread: 0, panel: false } });
  // A mark pressed in the frame opens the thread in the shell's panel again, never in a column of its own.
  fromFrame({ type: 'mx:annotation-pin', nonce: NONCE, id: ANN.id, rect: { x: 0, y: 0, width: 1, height: 1 } });
  const again = await waitFor(() => { const root = panel.querySelector('[data-trusted-ui]'); expect(root).not.toBeNull(); return root!; });
  await within(again.shadowRoot as unknown as HTMLElement).findByRole('region', { name: 'Annotation sidebar' });
  await waitFor(() => expect(events.at(-1)).toEqual({ name: 'af-document-comments', detail: { open: 1, unread: 0, panel: true } }));
  knobs.open = [];
});

it('keeps the app\'s own look for a shell that sets no tokens, and maps only the documented ones', () => {
  const { comments } = mount({ role: 'viewer', kind: 'account' });
  const panel = document.body.appendChild(document.createElement('aside'));
  comments.open(panel);
  const root = panel.querySelector('[data-trusted-ui]')!.shadowRoot!.querySelector('[data-trusted-ui-root]')!;
  expect(root.hasAttribute(HOST_THEME_ATTR)).toBe(false);
  const read = [.../^:host\{([^}]*)\}/.exec(HOST_THEME_CSS)![1]!.matchAll(/:var\(--([a-z0-9-]+)\)/g)].map((match) => match[1]!);
  expect(read.length).toBeGreaterThan(10);
  for (const token of read) expect([...THEME_TOKENS, ...OPTIONAL_THEME_TOKENS], token).toContain(`--${token}`);
});

it('knows a signed-in reader in the rail: reacting is offered, never a sign-in', async () => {
  knobs.open = [ANN];
  const { comments } = mount({ role: 'commenter', kind: 'account', openAnnotations: 1 });
  const panel = document.body.appendChild(document.createElement('aside'));
  comments.open(panel);
  const shadow = panel.querySelector('[data-trusted-ui]')!.shadowRoot as unknown as HTMLElement;
  await within(shadow).findByRole('button', { name: 'React with thumbs up' });
  expect(within(shadow).queryByRole('button', { name: 'Sign in to react' })).toBeNull();
  knobs.open = [];
});

it('lets the host cancel both the rail sign-in and a guest reaction', async () => {
  const { comments, signInEvents } = mount({ role: 'viewer', kind: 'none', openAnnotations: 1 }, { signIn: false });
  const panel = document.body.appendChild(document.createElement('aside'));
  comments.open(panel);
  const shadow = panel.querySelector('[data-trusted-ui]')!.shadowRoot as unknown as HTMLElement;
  fireEvent.click(await within(shadow).findByRole('button', { name: 'Sign in to comment' }));
  fireEvent.click(await within(shadow).findByRole('button', { name: 'Sign in to react' }));
  expect(signInEvents.map((event) => [event.cancelable, event.defaultPrevented])).toEqual([[true, true], [true, true]]);
  expect(fetchCalls.some(({ init }) => init?.method === 'PUT')).toBe(false);
});

it('lets the host cancel sign-in after an expired composer save and preserves the draft', async () => {
  knobs.createRefusal = { error: 'unauthorized' };
  knobs.createRefusalStatus = 401;
  const { fromFrame, grants, signInEvents } = mount({ role: 'commenter', kind: 'account' }, { signIn: false });
  await waitFor(() => expect(grants().at(-1)?.annotate).toBe(true));
  fromFrame({ type: 'mx:selection-action', nonce: NONCE, action: 'annotate', selection });
  const shadow = document.querySelector('[data-trusted-ui]')!.shadowRoot as unknown as HTMLElement;
  const field = await within(shadow).findByRole('textbox', { name: 'Annotation comment' });
  replaceComment(field, 'Keep this after sign-in');
  fireEvent.click(within(shadow).getByRole('button', { name: 'Save annotation' }));
  await waitFor(() => expect(signInEvents.map((event) => [event.cancelable, event.defaultPrevented])).toEqual([[true, true]]));
  expect(field).toHaveTextContent('Keep this after sign-in');
  expect(sessionStorage.getItem('artifactbin:draft:doc1:comment')).toBe('Keep this after sign-in');
});

describe('a discussion shown at an acting role (contracts acting)', () => {
  const ACTING: Acting = { group: 'grp_squad', role: 'member' };
  const HEADER = 'grp_squad; role=member';
  const screenshot = { id: 'cim_1', method: 'region' as const, width: 100, height: 50, capturedEditId: 'e3', capturedAt: '2026-10-10T00:00:00.000Z',
    originalUrl: '/api/my/artifacts/doc1/comment-images/cim_1?variant=original', previewUrl: '/api/my/artifacts/doc1/comment-images/cim_1?variant=preview', thumbnailUrl: '/api/my/artifacts/doc1/comment-images/cim_1?variant=thumbnail' };
  /** Every request with the acting header it carried; the stream answers one annotations event and stays open. */
  function actingWorld() {
    const calls: Array<{ url: string; acting: string | null; method: string }> = [];
    const sources: string[] = [];
    vi.stubGlobal('EventSource', class { constructor(url: string) { sources.push(url); } });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:read-at-role');
    const stream = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(': hello\n\nevent: annotations\ndata: {}\n\n')); } }), { headers: { 'content-type': 'text/event-stream' } });
    const routes = {
      '/a/doc1/events*': stream,
      '*comment-images/cim_1*': () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/webp' } }),
      '/a/doc1/assets*': (_url: string, init?: RequestInit) => new Headers(init?.headers).get('accept') === 'application/json' ? Response.json({ url: '/assets/0123abcd.png' }) : new Response(null, { status: 302, headers: { location: '/assets/0123abcd.png' } }),
    };
    const onCall = (url: string, init?: RequestInit) => { calls.push({ url, acting: new Headers(init?.headers).get('x-artifactbin-acting'), method: init?.method ?? 'GET' }); };
    return { calls, sources, routes, onCall };
  }

  it('reads, posts, streams and shows images at the role, as the person, and never at their own access', async () => {
    knobs.open = [{ ...ANN, thread: [{ ...ANN.thread[0]!, body: 'see ![chart](https://img.example/c.png)', image: screenshot }, ANN.thread[1]!] }];
    const world = actingWorld();
    const { comments, events, fromFrame, grants } = mount({ role: 'commenter', kind: 'account', openAnnotations: 1, acting: ACTING }, { presence: true, acting: ACTING, routes: world.routes, onCall: world.onCall });
    await waitFor(() => expect(grants().at(-1)?.annotate).toBe(true));
    const panel = document.body.appendChild(document.createElement('aside'));
    comments.open(panel);
    const shadow = panel.querySelector('[data-trusted-ui]')!.shadowRoot as unknown as HTMLElement;
    await within(shadow).findByRole('region', { name: 'Annotation sidebar' });
    // The live stream is read through the transport, never an EventSource (which could not carry the role).
    await waitFor(() => expect(world.calls.some(({ url }) => url.startsWith('/a/doc1/events'))).toBe(true));
    expect(world.sources).toEqual([]);
    // Images: the screenshot from its bytes read at the role (a Markdown image: comment-display.test.tsx).
    const card = await within(shadow).findByRole('img', { name: 'Screenshot attached to comment' });
    await waitFor(() => expect(card.getAttribute('src')).toBe('blob:read-at-role'));
    // A comment posted from the frame's selection is the person's, sent at the role.
    fromFrame({ type: 'mx:selection-action', nonce: NONCE, action: 'annotate', selection });
    const root = document.querySelector('[data-trusted-ui]')!.shadowRoot as unknown as HTMLElement;
    const field = await within(root).findByRole('textbox', { name: 'Annotation comment' });
    // A mention searches the people at the role too.
    replaceComment(field, 'At the role @ad');
    await waitFor(() => expect(world.calls.some(({ url }) => url.includes('/members?query='))).toBe(true));
    fireEvent.click(within(root).getByRole('button', { name: 'Save annotation' }));
    await waitFor(() => expect(world.calls.some(({ url, method }) => method === 'POST' && url.endsWith('/annotations'))).toBe(true));
    // Every request but the session's (who is signed in) carried the role; no image names an address read at own access.
    const own = world.calls.filter(({ url, acting }) => url !== '/api/page/session' && acting !== HEADER);
    expect(own, JSON.stringify(own)).toEqual([]);
    expect(world.calls.some(({ url }) => url.includes('/api/page/artifact/doc1'))).toBe(true);
    expect(world.calls.some(({ url }) => url.endsWith('/presence'))).toBe(true);
    for (const img of [...document.querySelectorAll('[data-trusted-ui]')].flatMap((host) => [...host.shadowRoot!.querySelectorAll('img')])) {
      const src = img.getAttribute('src') ?? '';
      expect(src, img.outerHTML).not.toMatch(/^\/(?:api\/(?!users\/[^/]+\/avatar)|a\/)/);
    }
    expect(events.some(({ name }) => name === 'af-document-comments-unavailable')).toBe(false);
    knobs.open = [];
  });

  it('shows no discussion when the app did not answer at exactly that role', async () => {
    const world = actingWorld();
    // A front door that dropped the header: the admission is the person's own, and says no role.
    const { events, grants } = mount({ role: 'owner', kind: 'account', openAnnotations: 1 }, { acting: ACTING, routes: world.routes, onCall: world.onCall });
    await waitFor(() => expect(events.some(({ name }) => name === 'af-document-comments-unavailable')).toBe(true));
    await flush();
    expect(grants()).toEqual([]);
    expect(world.calls.filter(({ url }) => url !== '/api/page/session' && !url.startsWith('/api/page/artifact/'))).toEqual([]);
  });
});
