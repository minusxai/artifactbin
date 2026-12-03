/**
 * `mountDraft` (lib/html-reader/host-shell, /af/host.js) through the real app server: a host page at the app's own origin
 * frames the reader's own draft on its draft origin; the bridge relays nothing of the app; a refusal keeps its code.
 * The server's half (POST /api/page/drafts, the draft origin) is services/app/__tests__/page-drafts.test.ts.
 */
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { attachActor } from '@artifactbin/utils';
import type { Actor } from '@artifactbin/contracts/actor';
import { pagesSite } from '@/lib/http';
import { resetDrafts } from '@/lib/page-drafts';
import { createGroup } from '@/lib/groups';
import { mountDraft, HostShellError } from '../host-shell';
import { STORY_FRAME_BRIDGE_MESSAGE } from '../contract';
import { FRAME_SANDBOX } from '../frame-markup';
import { createAppServer } from '@/server/app';
import { mintAccountToken, useAppHarness } from '@/__tests__/harness';

const site = pagesSite();
const APP = site.app;
const app = createAppServer({ indexHtml: async () => '<!doctype html><html><body></body></html>', pagesSite: site });
useAppHarness();
afterEach(() => resetDrafts());
const session = (who: { userId: string | null; email: string | null }): Actor =>
  ({ credential: 'session', sessionId: `draft-${who.userId}`, userId: who.userId!, email: who.email ?? '', emailVerified: true });
const PAGE = '<!doctype html><html><head><link rel="af-dataset" data-af-name="orders" href="./orders.csv"></head><body><h1>Orders</h1></body></html>';
const FILES = [{ path: 'orders.csv', bytes: new TextEncoder().encode('region,amount\nWest,10\n') }];

describe('mountDraft (/af/host.js)', () => {
  function hostPage(reader: Actor | null, origin = APP) {
    const dom = new JSDOM('<!doctype html><html><body><main id="host"></main></body></html>', { url: `${origin}/shell` });
    const win = dom.window as unknown as Window & typeof globalThis;
    const asked: Array<[path: string, acting: string | null]> = [];
    win.fetch = (async (input: string | URL, init?: RequestInit) => {
      const request = new Request(new URL(String(input), APP), { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers).entries()), origin } });
      asked.push([new URL(request.url).pathname, request.headers.get('x-artifactbin-acting')]);
      return app.request(reader ? attachActor(request, reader) : request);
    }) as typeof fetch;
    return { win, asked, container: win.document.getElementById('host')! };
  }

  it('frames the draft on its own origin, reads nothing of the app through the bridge, and offers no writes', async () => {
    const owner = await mintAccountToken('draft_owner');
    const { win, container } = hostPage(session(owner));
    const mounted = await mountDraft(container, { html: PAGE, files: FILES, title: 'Orders' }, win);
    expect(new URL(mounted.origin).hostname.startsWith('draft-')).toBe(true);
    expect(mounted.frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation allow-downloads');
    expect(mounted.frame.title).toBe('Orders');
    expect(new URL(mounted.frame.src).origin).toBe(mounted.origin);
    const posted: Array<{ payload: Record<string, unknown> }> = [];
    const frameWindow = mounted.frame.contentWindow!;
    frameWindow.postMessage = ((message: never) => { posted.push(message); }) as Window['postMessage'];
    const send = (payload: unknown, key?: string) => win.dispatchEvent(new win.MessageEvent('message', { data: { type: STORY_FRAME_BRIDGE_MESSAGE, ...(key ? { key } : {}), payload }, origin: mounted.origin, source: frameWindow }));
    send({ kind: 'hello' });
    const attach = posted.find((entry) => (entry as unknown as { payload: { kind: string } }).payload.kind === 'attach') as unknown as { key: string };
    send({ kind: 'ready', nonce: 'n'.repeat(16) }, attach.key);
    send({ kind: 'fetch', call: 1, path: '/api/my/artifacts', method: 'GET', headers: {}, body: null }, attach.key);
    await expect.poll(() => posted.some((entry) => entry.payload?.kind === 'fetch-result')).toBe(true);
    expect(posted.find((entry) => entry.payload?.kind === 'fetch-result')!.payload).toMatchObject({ error: 'refused' });
    mounted.setMode('dark');
    mounted.destroy();
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('relays a statement naming a default: link to the draft\'s own door only when this mount allowed live data', async () => {
    const owner = await mintAccountToken('draft_owner');
    const html = '<html><head><link rel="af-dataset" data-af-name="wh" href="default:warehouse"></head><body></body></html>';
    for (const liveSql of [false, true]) {
      const { win, container } = hostPage(session(owner));
      const mounted = await mountDraft(container, { html, files: [], liveSql }, win);
      expect({ connections: mounted.connections, liveSql: mounted.liveSql }).toEqual({ connections: ['wh'], liveSql });
      const posted: Array<{ payload: Record<string, unknown> }> = [];
      const frameWindow = mounted.frame.contentWindow!;
      frameWindow.postMessage = ((message: never) => { posted.push(message); }) as Window['postMessage'];
      const send = (payload: unknown, key?: string) => win.dispatchEvent(new win.MessageEvent('message', { data: { type: STORY_FRAME_BRIDGE_MESSAGE, ...(key ? { key } : {}), payload }, origin: mounted.origin, source: frameWindow }));
      send({ kind: 'hello' });
      const attach = posted.find((entry) => entry.payload?.kind === 'attach') as unknown as { key: string; payload: { id: string } };
      expect(attach.payload.id).toBe(`draft:${new URL(mounted.origin).hostname.split('.')[0]}`);
      send({ kind: 'ready', nonce: 'n'.repeat(16) }, attach.key);
      send({ kind: 'fetch', call: 1, path: `/api/artifacts/${encodeURIComponent(attach.payload.id)}/sql`, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sql: 'select 1 from wh.t', params: {} }) }, attach.key);
      await expect.poll(() => posted.some((entry) => entry.payload?.kind === 'fetch-result')).toBe(true);
      const result = posted.find((entry) => entry.payload?.kind === 'fetch-result')!.payload as { status: number; body: string };
      // Allowed: the draft's door answers (this test install has no default connection); not allowed: the relay refuses.
      if (liveSql) expect({ status: result.status, error: JSON.parse(result.body).error }).toEqual({ status: 404, error: 'dataset_not_found' });
      else expect(result.status).toBe(403);
      mounted.destroy();
    }
  });

  it('with acting, asks for the draft, its reloads and every relayed live statement at that access, and says so', async () => {
    const owner = await mintAccountToken('draft_owner');
    const team = await createGroup(owner.userId!, { handle: 'draft_team', name: 'Team' });
    const html = '<html><head><link rel="af-dataset" data-af-name="wh" href="default:warehouse"></head><body></body></html>';
    const { win, asked, container } = hostPage(session(owner));
    const acting = { group: team.id, role: 'member' as const };
    // Comments are the host's own on a draft, so they go with acting.
    const mounted = await mountDraft(container, { html, files: [], liveSql: true, comments: true, acting }, win);
    expect(mounted.acting).toEqual(acting);
    // Acting, it is contained unless the host opts in: no popups, no top navigation.
    expect([mounted.popups, mounted.topNavigation, mounted.frame.getAttribute('sandbox')]).toEqual([false, false, 'allow-scripts allow-same-origin allow-forms allow-downloads']);
    const open = await mountDraft(hostPage(session(owner)).container, { html, files: [], acting, popups: true, topNavigation: true }, win);
    expect([open.popups, open.topNavigation, open.frame.getAttribute('sandbox')]).toEqual([true, true, FRAME_SANDBOX]);
    open.destroy();
    // Kept from opening windows itself (top navigation opted back in): no popup permissions in its sandbox, and the mount says so.
    const contained = await mountDraft(hostPage(session(owner)).container, { html, files: [], acting, popups: false, topNavigation: true }, win);
    expect([contained.popups, contained.frame.getAttribute('sandbox')]).toEqual([false, 'allow-scripts allow-same-origin allow-forms allow-top-navigation-by-user-activation allow-downloads']);
    contained.destroy();
    // Nor leave by itself, its links carrying the query: the frame is told when it attaches.
    const kept = await mountDraft(hostPage(session(owner)).container, { html, files: [], acting, popups: false, topNavigation: false, linkSearch: 'group=g1&as=member' }, win);
    expect([kept.topNavigation, kept.linkSearch, kept.frame.getAttribute('sandbox')]).toEqual([false, 'group=g1&as=member', 'allow-scripts allow-same-origin allow-forms allow-downloads']);
    const keptPosts: Array<{ payload?: { kind?: string; links?: unknown } }> = [];
    kept.frame.contentWindow!.postMessage = ((message: never) => { keptPosts.push(message); }) as Window['postMessage'];
    win.dispatchEvent(new win.MessageEvent('message', { data: { type: STORY_FRAME_BRIDGE_MESSAGE, payload: { kind: 'hello' } }, origin: kept.origin, source: kept.frame.contentWindow }));
    expect(keptPosts.find((entry) => entry.payload?.kind === 'attach')?.payload?.links).toEqual({ contained: true, search: 'group=g1&as=member' });
    kept.destroy();
    const own = await mountDraft(hostPage(session(owner)).container, { html, files: [], liveSql: true }, win);
    expect(own.acting).toBeNull();
    expect(own.origin, 'the same bytes at her own access are another draft').not.toBe(mounted.origin);
    own.destroy();
    asked.length = 0;
    const posted: Array<{ payload: Record<string, unknown> }> = [];
    const frameWindow = mounted.frame.contentWindow!;
    frameWindow.postMessage = ((message: never) => { posted.push(message); }) as Window['postMessage'];
    const send = (payload: unknown, key?: string) => win.dispatchEvent(new win.MessageEvent('message', { data: { type: STORY_FRAME_BRIDGE_MESSAGE, ...(key ? { key } : {}), payload }, origin: mounted.origin, source: frameWindow }));
    send({ kind: 'hello' });
    const attach = posted.find((entry) => entry.payload?.kind === 'attach') as unknown as { key: string; payload: { id: string } };
    send({ kind: 'ready', nonce: 'n'.repeat(16) }, attach.key);
    send({ kind: 'fetch', call: 1, path: `/api/artifacts/${encodeURIComponent(attach.payload.id)}/sql`, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sql: 'select 1 from wh.t', params: {} }) }, attach.key);
    await expect.poll(() => posted.some((entry) => entry.payload?.kind === 'fetch-result')).toBe(true);
    const result = posted.find((entry) => entry.payload?.kind === 'fetch-result')!.payload as { status: number; body: string };
    expect({ status: result.status, error: JSON.parse(result.body).error }, 'admitted at that access: this install has no default connection').toEqual({ status: 404, error: 'dataset_not_found' });
    mounted.reload();
    await expect.poll(() => asked.length).toBe(2);
    expect(asked).toEqual([['/api/page/drafts/sql', `${team.id}; role=member`], ['/api/page/drafts', `${team.id}; role=member`]]);
    mounted.destroy();
    // A group this reader cannot act in, or a malformed acting, is refused before anything is shown.
    const outside = await createGroup((await mintAccountToken('draft_other')).userId!, { handle: 'draft_outside', name: 'Outside' });
    for (const wrong of [{ group: outside.id, role: 'member' }, { group: team.id, role: 'viewer' }, { group: '', role: 'member' }]) {
      const page = hostPage(session(owner));
      expect(await mountDraft(page.container, { html, files: [], acting: wrong as never }, page.win).catch((error: unknown) => (error as HostShellError).code), JSON.stringify(wrong)).toBe('acting_invalid');
      expect(page.container.querySelector('iframe')).toBeNull();
    }
  });

  it('shows a draft the server forgot again, the same bytes at the same access, and asks its live statement again', async () => {
    const owner = await mintAccountToken('draft_owner');
    const team = await createGroup(owner.userId!, { handle: 'draft_again', name: 'Team' });
    const { win, asked, container } = hostPage(session(owner));
    const mounted = await mountDraft(container, { html: '<html><head><link rel="af-dataset" data-af-name="wh" href="default:warehouse"></head><body></body></html>', files: [], liveSql: true, acting: { group: team.id, role: 'member' } }, win);
    const posted: Array<{ payload: Record<string, unknown> }> = [];
    const frameWindow = mounted.frame.contentWindow!;
    frameWindow.postMessage = ((message: never) => { posted.push(message); }) as Window['postMessage'];
    const send = (payload: unknown, key?: string) => win.dispatchEvent(new win.MessageEvent('message', { data: { type: STORY_FRAME_BRIDGE_MESSAGE, ...(key ? { key } : {}), payload }, origin: mounted.origin, source: frameWindow }));
    send({ kind: 'hello' });
    const attach = posted.find((entry) => entry.payload?.kind === 'attach') as unknown as { key: string; payload: { id: string } };
    send({ kind: 'ready', nonce: 'n'.repeat(16) }, attach.key);
    resetDrafts();
    asked.length = 0;
    send({ kind: 'fetch', call: 1, path: `/api/artifacts/${encodeURIComponent(attach.payload.id)}/sql`, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sql: 'select 1 from wh.t', params: {} }) }, attach.key);
    await expect.poll(() => posted.some((entry) => entry.payload?.kind === 'fetch-result')).toBe(true);
    const result = posted.find((entry) => entry.payload?.kind === 'fetch-result')!.payload as { status: number; body: string };
    expect({ status: result.status, error: JSON.parse(result.body).error }).toEqual({ status: 404, error: 'dataset_not_found' });
    const member = `${team.id}; role=member`;
    expect(asked).toEqual([['/api/page/drafts/sql', member], ['/api/page/drafts', member], ['/api/page/drafts/sql', member]]);
    mounted.destroy();
  });

  it('tells the host the page\'s height and, with fitHeight, sizes the frame to it', async () => {
    const owner = await mintAccountToken('draft_owner');
    for (const fitHeight of [false, true]) {
      const { win, container } = hostPage(session(owner));
      const mounted = await mountDraft(container, { html: '<p>x</p>', files: [], fitHeight }, win);
      mounted.frame.style.height = '560px';
      const posted: Array<{ key: string; payload: Record<string, unknown> }> = [];
      const frameWindow = mounted.frame.contentWindow!;
      frameWindow.postMessage = ((message: never) => { posted.push(message); }) as Window['postMessage'];
      const send = (payload: unknown, key?: string) => win.dispatchEvent(new win.MessageEvent('message', { data: { type: STORY_FRAME_BRIDGE_MESSAGE, ...(key ? { key } : {}), payload }, origin: mounted.origin, source: frameWindow }));
      const sizes: unknown[] = [];
      container.addEventListener('af-draft-size', (event) => sizes.push((event as CustomEvent).detail));
      send({ kind: 'hello' });
      const { key } = posted.find((entry) => entry.payload?.kind === 'attach')!;
      send({ kind: 'ready', nonce: 'n'.repeat(16) }, key);
      send({ kind: 'size', height: 1234.6 }, key);
      send({ kind: 'size', height: -5 }, key);
      expect(sizes).toEqual([{ height: 1235 }]);
      expect(mounted.frame.style.height).toBe(fitHeight ? '1235px' : '560px');
      mounted.destroy();
    }
  });

  it('with comments, grants every new controller Comment without Select and hands the host the reader\'s choice', async () => {
    const owner = await mintAccountToken('draft_owner');
    for (const comments of [false, true]) {
      const { win, container } = hostPage(session(owner));
      const mounted = await mountDraft(container, { html: '<p>x</p>', files: [], comments }, win);
      const posted: Array<{ key: string; payload: Record<string, unknown> }> = [];
      const frameWindow = mounted.frame.contentWindow!;
      frameWindow.postMessage = ((message: never) => { posted.push(message); }) as Window['postMessage'];
      const send = (payload: unknown, key?: string) => win.dispatchEvent(new win.MessageEvent('message', { data: { type: STORY_FRAME_BRIDGE_MESSAGE, ...(key ? { key } : {}), payload }, origin: mounted.origin, source: frameWindow }));
      const chosen: unknown[] = [];
      container.addEventListener('af-draft-comment', (event) => chosen.push((event as CustomEvent).detail));
      const grants = () => posted.filter((entry) => (entry.payload?.command as { type?: string } | undefined)?.type === 'mx:selection-actions').map((entry) => entry.payload.command);
      const selection = { path: 'af-4', tag: 'af-chart', label: 'Weekly revenue', source: { line: 3, column: 5 } };
      send({ kind: 'hello' });
      let { key } = posted.find((entry) => entry.payload?.kind === 'attach')!;
      send({ kind: 'ready', nonce: 'n'.repeat(16) }, key);
      expect(grants()).toEqual(comments ? [{ type: 'mx:selection-actions', edit: false, annotate: true, select: false }] : []);
      send({ kind: 'event', event: { type: 'mx:selection-action', nonce: 'n'.repeat(16), action: 'annotate', selection } }, key);
      // Another controller's nonce, and the Select action, are no comment.
      send({ kind: 'event', event: { type: 'mx:selection-action', nonce: 'm'.repeat(16), action: 'annotate', selection } }, key);
      send({ kind: 'event', event: { type: 'mx:selection-action', nonce: 'n'.repeat(16), action: 'select', selection } }, key);
      expect(chosen).toEqual(comments ? [selection] : []);
      // The document loaded again: its new controller is granted again.
      send({ kind: 'hello' });
      ({ key } = posted.filter((entry) => entry.payload?.kind === 'attach').at(-1)!);
      send({ kind: 'ready', nonce: 'p'.repeat(16) }, key);
      expect(grants()).toHaveLength(comments ? 2 : 0);
      mounted.destroy();
    }
  });

  it('rejects with the refusal the embedding app can show', async () => {
    const owner = await mintAccountToken('draft_owner');
    const { win, container } = hostPage(session(owner));
    const failure = await mountDraft(container, { html: PAGE, files: [] }, win).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HostShellError);
    expect(failure).toMatchObject({ code: 'unresolved_draft_files', message: expect.stringContaining('orders.csv') });
    const signedOut = hostPage(null);
    expect(await mountDraft(signedOut.container, { html: '<p>x</p>', files: [] }, signedOut.win).catch((error: unknown) => (error as HostShellError).code)).toBe('unauthorized');
  });
});

