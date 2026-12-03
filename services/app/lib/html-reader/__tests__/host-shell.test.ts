/**
 * THE DOCUMENT HOST MODULE (lib/html-reader/host-shell, /af/host.js) through the real app server: a plain HTML host
 * page on the app's own origin mounts a document, and the page's `sql` reaches the real door as
 * the signed-in reader, pinned to the served revision exactly as the app page's bridge pins them. A signed-out or
 * unauthorised reader gets the app page's refusals; a host page on another origin is refused by the module.
 *
 * The browser is a JSDOM window at the host page's address whose `fetch` is the app server with the reader's session
 * (what a same-origin `credentials: 'same-origin'` request carries); the framed document's side of the bridge is
 * played by messages from the frame's window on the document's origin, as its door sends them.
 */
import { JSDOM, VirtualConsole } from 'jsdom';
import { storePolicy } from '@/__tests__/artifact-fixtures';
import { beforeAll, describe, expect, it } from 'vitest';
import { attachActor } from '@artifactbin/utils';
import type { Actor } from '@artifactbin/contracts/actor';
import { setServices } from '@/lib/platform';
import { createArtifactFromBody } from '@/lib/publish';
import { identityForUser } from '@/lib/accounts';
import { pagesOriginFor, pagesSite } from '@/lib/http';
import { mountDocument, HostShellError, type MountedDocument } from '../host-shell';
import { FRAME_SANDBOX } from '../frame-markup';
import { ACTING_HEADER } from '@artifactbin/contracts/acting';
import { createGroup } from '@/lib/groups';
import type { HostComments, HostCommentsModule, HostCommentsOptions } from '../host-comments-contract';
import { STORY_FRAME_BRIDGE_MESSAGE, STORY_NAVIGATE_MESSAGE, STORY_NAVIGATING_MESSAGE } from '../contract';
import { createAppServer } from '@/server/app';
import { mintAccountToken, useAppHarness } from '@/__tests__/harness';
import { guideExamples } from '@/test/helpers/skill-docs';

/** This deployment's pages site, as the frame endpoint reads it: the app's public origin frames its documents. */
const site = pagesSite();
const APP = site.app;
const app = createAppServer({ indexHtml: async () => '<!doctype html><html><body><div id="root"></div></body></html>', pagesSite: site });

const harness = useAppHarness();
beforeAll(() => { setServices({ humanSessions: { live: async (ref) => ref.startsWith('host-') } }); });

const world = harness.shared(async () => {
  const owner = await mintAccountToken('host_owner'), stranger = await mintAccountToken('host_stranger');
  const actor = identityForUser(owner.userId, owner.id, owner.email);
  const dataset = await createArtifactFromBody({ access: 'readwrite', visibility: 'unlisted', dataset: [{ name: 'ada' }, { name: 'bo' }], title: 'People' }, actor, APP);
  const people = (dataset.body as { id: string }).id;
  await storePolicy(people, { version: 3, tables: [{ table: { schema: 'public', name: 'rows' }, select_permissions: [
    { role: 'signed_in', permission: { columns: '*', filter: {} } }, { role: 'anonymous', permission: { columns: ['name'], filter: {} } }] }] });
  const head = `<link rel="af-dataset" data-af-name="people" href="ref:${people}">`;
  const publish = async (visibility: string) => {
    const created = await createArtifactFromBody({ visibility, html: `<html><head>${head}</head><body><h1 data-af-id="title">Plan</h1></body></html>` }, actor, APP);
    const body = created.body as { id: string };
    expect(created.status, JSON.stringify(body)).toBe(201);
    return body.id;
  };
  return { owner, stranger, privatePage: await publish('private'), publicPage: await publish('public') };
});

const session = (who: { userId: string | null; email: string | null } | null): Actor | null =>
  who?.userId ? { credential: 'session', sessionId: `host-${who.userId}`, userId: who.userId, email: who.email ?? '', emailVerified: true } : null;

/** A host page at `origin` whose same-origin requests are the app server's, carrying `reader`'s session. */
function hostPage(reader: Actor | null, origin = APP, virtualConsole?: VirtualConsole) {
  const dom = new JSDOM('<!doctype html><html><body><main id="host"></main></body></html>', { url: `${origin}/shell`, ...(virtualConsole ? { virtualConsole } : {}) });
  const win = dom.window as unknown as Window & typeof globalThis;
  win.fetch = (async (input: string | URL, init?: RequestInit) => {
    const request = new Request(new URL(String(input), APP), init);
    return app.request(reader ? attachActor(request, reader) : request);
  }) as typeof fetch;
  return { win, container: win.document.getElementById('host')! };
}

/** The framed document's side: its door's hello and ready, then the page's own `fetch` calls, answered through the bridge. */
function framedDocument(win: Window & typeof globalThis, mounted: MountedDocument) {
  const posted: Array<{ message: { key: string; payload: Record<string, unknown> }; target: string }> = [];
  const frameWindow = mounted.frame.contentWindow!;
  frameWindow.postMessage = ((message: never, target: string) => { posted.push({ message, target }); }) as Window['postMessage'];
  const send = (payload: unknown, key?: string) => win.dispatchEvent(new win.MessageEvent('message', { data: { type: STORY_FRAME_BRIDGE_MESSAGE, ...(key ? { key } : {}), payload }, origin: mounted.origin, source: frameWindow }));
  send({ kind: 'hello' });
  const attach = posted.find((entry) => entry.message.payload.kind === 'attach')!;
  send({ kind: 'ready', nonce: 'n'.repeat(16) }, attach.message.key);
  let call = 0;
  const fetchThrough = async (path: string, method: 'GET' | 'POST', body: string | null) => {
    const id = ++call;
    send({ kind: 'fetch', call: id, path, method, headers: { 'content-type': 'application/json' }, body }, attach.message.key);
    await expect.poll(() => posted.some((entry) => entry.message.payload.kind === 'fetch-result' && entry.message.payload.call === id), { timeout: 10_000 }).toBe(true);
    const result = posted.find((entry) => entry.message.payload.kind === 'fetch-result' && entry.message.payload.call === id)!.message.payload as { status?: number; body?: string; error?: string };
    return { status: result.status, error: result.error, body: (result.body === undefined ? null : JSON.parse(result.body)) as Record<string, unknown> };
  };
  return { posted, attach, fetchThrough };
}

describe('a host page on the app\'s own origin', () => {
  it('preserves the trusted revision and scope for a write hint, and forwards only its decisions', async () => {
    const w = world();
    const {win, container} = hostPage(session(w.owner));
    const path = '/api/artifacts/' + w.privatePage + '/sql';
    const server = win.fetch;
    win.fetch = async (url, init) => {
      if (url !== path) return server(url, init);
      expect(JSON.parse(String(init?.body))).toEqual({revision:'1', writeAccess:{link:'people', ids:['visible']}});
      return Response.json({writeAccess:{insert:'denied', policy:'private', rows:[{
        update:'allowed', delete:true, row:{name:'hidden'},
      }]}});
    };
    const mounted = await mountDocument(container,{id:w.privatePage},win);
    const frame = framedDocument(win,mounted);
    const answer = await frame.fetchThrough(path,'POST',JSON.stringify({
      revision:'spoofed', readOnly:false, reader_id:'spoofed', writeAccess:{link:'people',ids:['visible']},
    }));
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({writeAccess:{insert:'denied',rows:[{update:'allowed',delete:true}]}});
    mounted.destroy();
  });
  it.each([false, true])('requires a click for eligible and link-required groups (link-required %s)', async required => {
    const w = world();
    const {win, container} = hostPage(session(w.owner));
    const path = '/api/artifacts/' + w.privatePage + '/sql';
    const sent: Record<string,unknown>[] = [];
    const row = {reader_id:'dataset reader', viewing_as:'dataset context', required_group:'dataset pin',
      eligible_groups:'dataset labels', eligible_group_ids:'dataset ids'};
    const columns = Object.keys(row).map(name => ({name,type:'string'}));
    const server = win.fetch;
    win.fetch = async (url, init) => {
      if (url !== path) return server(url, init);
      sent.push(JSON.parse(String(init?.body)));
      const current = {id:'group_a',name:'Analytics'}, other = {id:'group_b',name:'Operations'};
      const metadata = {reader_id:w.owner.userId, viewing_as:current, eligible_group_ids:[other.id]};
      if (sent.length === 2) return Response.json({...metadata, viewing_as:other, rows:[row],
        columns:columns.map(column => ({...column,...metadata})), source:{kind:'live',at:'now',...metadata}});
      return Response.json({error:'permission_denied', message:'denied as group_a (Analytics)',
        notice:'Ask Operations for access', ...metadata,
        ...(required ? {required_group:other} : {eligible_groups:[other]})}, {status:403});
    };
    const mounted = await mountDocument(container,{id:w.privatePage},win);
    const frame = framedDocument(win,mounted);
    const original = mounted.frame.src;
    const query = required ? {query:'counted'} : {sql:'select 1'};
    const refused = await frame.fetchThrough(path,'POST',JSON.stringify({...query, reader_group_id:'spoof'}));
    const notice = "You don't have access to this data. Ask the page's owner for access.";
    expect(refused.body).toEqual({error:'permission_denied',message:notice,notice});
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty('reader_group_id');
    expect(container.textContent).toContain('Viewing as Analytics');
    const button = container.querySelector('button')!;
    expect(button.textContent).toBe(required ? 'Request access as Operations' : 'Switch to Operations');
    button.click();
    await expect.poll(() => mounted.frame.src).not.toBe(original);
    const answer = await framedDocument(win,mounted).fetchThrough(path,'POST',JSON.stringify(query));
    expect(answer.body).toEqual({rows:[row],columns,source:{kind:'live',at:'now'}});
    expect(sent[1]).toMatchObject({reader_group_id:'group_b',reader_scope_user:w.owner.userId});
    mounted.destroy();
    expect(container.textContent).toBe('');
    const next = await mountDocument(container,{id:w.privatePage},win);
    await framedDocument(win,next).fetchThrough(path,'POST',JSON.stringify({sql:'select 1'}));
    expect(sent[2]).not.toHaveProperty('reader_group_id');
    next.destroy();
  });

  it('mounts a private document for its signed-in reader, whose sql runs as that reader on the served revision', async () => {
    const w = world();
    const { win, container } = hostPage(session(w.owner));
    const ready: unknown[] = [];
    container.addEventListener('af-document-ready', (event) => ready.push((event as CustomEvent).detail));
    const mounted = await mountDocument(container, { id: w.privatePage, title: 'Plan' }, win);
    // Exactly the app page's frame: the document's own origin, its sandbox and permissions, a one-time ticket.
    expect(mounted.origin).toBe(pagesOriginFor(w.privatePage, site));
    expect(mounted.frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation allow-downloads');
    expect(mounted.frame.getAttribute('allow')).toBe('fullscreen; clipboard-write');
    expect(new URL(mounted.frame.src).origin).toBe(mounted.origin);
    expect(new URL(mounted.frame.src).searchParams.get('_pt')).toBeTruthy();
    expect(mounted.revision).toBe('1');
    const doc = framedDocument(win, mounted);
    // Every message to the frame goes to the document's origin, never '*'.
    expect(new Set(doc.posted.map((entry) => entry.target))).toEqual(new Set([mounted.origin]));
    expect(doc.attach.message.payload).toMatchObject({ kind: 'attach', id: w.privatePage });
    expect(ready).toEqual([{ nonce: 'n'.repeat(16) }]);

    const rows = await doc.fetchThrough(`/api/artifacts/${w.privatePage}/sql`, 'POST', JSON.stringify({ sql: 'select name from people order by name', params: {} }));
    expect(rows.status, JSON.stringify(rows.body)).toBe(200);
    expect(rows.body.rows).toEqual([{ name: 'ada' }, { name: 'bo' }]);
    // The relays stay pinned as on the app page: another document's door is never reached.
    expect(await doc.fetchThrough(`/api/artifacts/${w.publicPage}/sql`, 'POST', JSON.stringify({ sql: 'select 1', params: {} }))).toMatchObject({ error: 'refused' });
    // A path no relay knows (a page function's, which no longer exists) is refused, never reached.
    expect(await doc.fetchThrough(`/api/artifacts/${w.privatePage}/fn/whoami`, 'POST', '{}')).toMatchObject({ error: 'refused' });
    // The parent's commands reach the frame through the bridge.
    mounted.setMode('dark');
    mounted.select('title', { reveal: true });
    mounted.scrollToHash('#plan');
    // The host's own Back or Forward: the page's route follows the `$` values it hands over.
    mounted.setUrlValues('?$screen=list');
    const commands = doc.posted.map((entry) => entry.message as unknown as { type?: string; payload?: { kind: string; command?: unknown } });
    expect(commands.some((message) => (message.payload?.command as { type?: string })?.type === 'mx:reader-mode')).toBe(true);
    expect(commands.some((message) => (message.payload?.command as { type?: string; path?: string })?.path === 'title')).toBe(true);
    expect(commands.some((message) => message.type === 'mx:frame-hash')).toBe(true);
    expect(doc.posted.map((entry) => entry.message)).toContainEqual({ type: 'mx:url-values', search: '?$screen=list' });
    mounted.destroy();
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('gives a signed-out or unauthorised reader the app page\'s refusals', async () => {
    const w = world();
    for (const reader of [null, session(w.stranger)]) {
      const { win, container } = hostPage(reader);
      const refused = await mountDocument(container, { id: w.privatePage }, win).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(HostShellError);
      expect((refused as HostShellError).code).toBe('not_found');
      expect(container.querySelector('iframe')).toBeNull();
    }
    // A public document mounts signed out, and its sql reads the anonymous view.
    const { win, container } = hostPage(null);
    const mounted = await mountDocument(container, { id: w.publicPage }, win);
    const doc = framedDocument(win, mounted);
    const rows = await doc.fetchThrough(`/api/artifacts/${w.publicPage}/sql`, 'POST', JSON.stringify({ sql: 'select name from people order by name', params: {} }));
    expect(rows.status, JSON.stringify(rows.body)).toBe(200);
    expect(rows.body.rows).toEqual([{ name: 'ada' }, { name: 'bo' }]);
    mounted.destroy();
  });
});

describe('a host page that asks for comments', () => {
  /** A comments module that records what the host module hands it, arriving when `arrive` is called. */
  function commentsModule() {
    const calls: string[] = [];
    let handed: HostCommentsOptions | null = null;
    let arrive!: () => void;
    const comments: HostComments = {
      open: (panel) => { calls.push(`open:${panel ? panel.id : 'overlay'}`); }, close: () => { calls.push('close'); },
      setMode: (mode) => { calls.push(`mode:${mode}`); }, destroy: () => { calls.push('destroy'); },
    };
    const loaded = new Promise<HostCommentsModule>((resolve) => { arrive = () => resolve({ stylesheet: '.sheet{}', mountHostComments: (options) => { handed = options; return comments; } }); });
    return { calls, handed: () => handed, arrive, loadComments: () => loaded };
  }

  it('loads its comments module only when asked, and hands it the bridge, the served head and what the shell asked before it arrived', async () => {
    const w = world();
    const plain = hostPage(session(w.owner));
    const unused = commentsModule();
    let asked = 0;
    const without = await mountDocument(plain.container, { id: w.privatePage }, plain.win, { loadComments: () => { asked++; return unused.loadComments(); } });
    without.openComments(null);
    expect(asked).toBe(0);
    without.destroy();

    const { win, container } = hostPage(session(w.owner));
    const module = commentsModule();
    const mounted = await mountDocument(container, { id: w.privatePage, comments: true, presence: true }, win, { loadComments: module.loadComments });
    const panel = Object.assign(win.document.createElement('aside'), { id: 'panel' });
    // Asked before the module arrives: kept and handed over.
    mounted.setMode('dark');
    mounted.openComments(panel);
    const nonces: string[] = [];
    module.arrive();
    await expect.poll(() => module.handed()).not.toBeNull();
    const handed = module.handed()!;
    expect(handed).toMatchObject({ id: w.privatePage, stylesheet: '.sheet{}', version: 1, mode: 'dark', presence: true, bridge: mounted.bridge, frame: mounted.frame });
    expect(handed.editId).toBeTruthy();
    expect(module.calls).toEqual(['open:panel']);
    handed.onNonce((nonce) => nonces.push(nonce));
    // The frame's controller signs its events: the comments hear its nonce, as the app page's discussion does.
    framedDocument(win, mounted);
    expect(nonces).toEqual(['n'.repeat(16)]);
    expect(handed.nonce()).toBe('n'.repeat(16));
    // Its events go to the shell's container.
    const heard: unknown[] = [];
    container.addEventListener('af-document-comments', (event) => heard.push((event as CustomEvent).detail));
    handed.emit('af-document-comments', { open: 2, unread: 0, panel: true });
    expect(heard).toEqual([{ open: 2, unread: 0, panel: true }]);
    mounted.setMode('light');
    mounted.closeComments();
    mounted.destroy();
    expect(module.calls).toEqual(['open:panel', 'mode:light', 'close', 'destroy']);
  });
});

describe('the host-page guide\'s example', () => {
  it('mounts a document as written, on a host page at the app\'s origin', async () => {
    const w = world();
    const [example] = guideExamples('host-pages', 'A document in a shell on the app\'s origin', 'js', APP);
    expect(example).toMatch(/^import \{ mountDocument \} from '\/af\/host\.js';\n/);
    // The module the example imports is the one this test exercises, at the address it names.
    const served = await app.request(`${APP}/af/host.js`);
    expect(served.status).toBe(200);
    expect(await served.text()).toContain('mountDocument');
    const { win } = hostPage(session(w.owner));
    win.document.body.insertAdjacentHTML('beforeend', '<section id="doc"></section>');
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...values: unknown[]) => Promise<void>;
    const body = example!.replace(/^import .*\n/, '');
    const selections: unknown[] = [];
    const logged = { log: (value: unknown) => selections.push(value) };
    const run = new AsyncFunction('mountDocument', 'document', 'documentId', 'console', body);
    await run((container: HTMLElement, options: { id: string }) => mountDocument(container, options, win), win.document, w.privatePage, logged);
    const frame = win.document.querySelector('#doc > iframe') as HTMLIFrameElement;
    expect(new URL(frame.src).origin).toBe(pagesOriginFor(w.privatePage, site));
    // Its selection listener hears the frame's answer to its `select`.
    const posted: Array<{ key: string; payload: { kind: string } }> = [];
    frame.contentWindow!.postMessage = ((message: never) => { posted.push(message); }) as Window['postMessage'];
    const fromFrame = (data: unknown) => win.dispatchEvent(new win.MessageEvent('message', { data, origin: pagesOriginFor(w.privatePage, site), source: frame.contentWindow }));
    fromFrame({ type: STORY_FRAME_BRIDGE_MESSAGE, payload: { kind: 'hello' } });
    const key = posted.find((message) => message.payload.kind === 'attach')!.key;
    fromFrame({ type: STORY_FRAME_BRIDGE_MESSAGE, key, payload: { kind: 'ready', nonce: 'r'.repeat(16) } });
    const commands = posted.filter((message) => message.payload.kind === 'send').map((message) => (message.payload as unknown as { command: { type: string } }).command.type);
    expect(commands).toEqual(['mx:reader-mode', 'mx:select']);
    fromFrame({ type: STORY_FRAME_BRIDGE_MESSAGE, key, payload: { kind: 'event', event: { type: 'mx:selection', nonce: 'r'.repeat(16), selection: { path: 'title' } } } });
    expect(selections).toEqual([{ path: 'title' }]);
  });
});

describe('a host page showing the document at a lower role (contracts acting)', () => {
  it('asks for the frame and relays the page\'s sql acting, says so, and tells an acting refusal apart', async () => {
    const w = world();
    const group = await createGroup(w.owner.userId!, { handle: `host_acting_${Date.now().toString(36)}`, name: 'Acting' });
    const { win, container } = hostPage(session(w.owner));
    const sent: Array<{ path: string; acting: string | null }> = [];
    const server = win.fetch;
    win.fetch = (async (input: string | URL, init?: RequestInit) => {
      sent.push({ path: String(input), acting: new Headers(init?.headers).get(ACTING_HEADER) });
      return server(input, init);
    }) as typeof fetch;
    const mounted = await mountDocument(container, { id: w.privatePage, acting: { group: group.id, role: 'member' } }, win);
    expect(mounted.acting).toEqual({ group: group.id, role: 'member' });
    const rows = await framedDocument(win, mounted).fetchThrough(`/api/artifacts/${w.privatePage}/sql`, 'POST', JSON.stringify({ sql: 'select name from people order by name', params: {} }));
    expect(rows.status, JSON.stringify(rows.body)).toBe(200);
    expect(sent.map(({ path }) => path)).toEqual([`/api/page/frame/${w.privatePage}`, `/api/artifacts/${w.privatePage}/sql`]);
    expect(sent.every(({ acting }) => acting === `${group.id}; role=member`)).toBe(true);
    mounted.destroy();
    // Without it, nothing is sent and nothing is said.
    sent.length = 0;
    const plain = await mountDocument(container, { id: w.privatePage }, win);
    expect(plain.acting).toBeNull();
    expect(sent.map(({ acting }) => acting)).toEqual([null]);
    plain.destroy();
    // A header the server cannot apply (a group out of reach) and a malformed one: refused.
    for (const acting of [{ group: 'nope', role: 'member' }, { group: 'bad id', role: 'member' }, { group: group.id, role: 'editor' }]) {
      const refused = await mountDocument(container, { id: w.privatePage, acting: acting as never }, win).catch((error: unknown) => error);
      expect((refused as HostShellError).code, JSON.stringify(acting)).toBe('acting_invalid');
    }
    // With comments, the discussion is handed the same acting (its module reads at it: solid/document host-comments test).
    let handed: HostCommentsOptions | null = null;
    const withComments = await mountDocument(container, { id: w.privatePage, comments: true, acting: { group: group.id, role: 'member' } }, win, {
      loadComments: async () => ({ stylesheet: '', mountHostComments: (options) => { handed = options; return { open() {}, close() {}, setMode() {}, destroy() {} }; } }),
    });
    await expect.poll(() => handed).not.toBeNull();
    expect(handed!.acting).toEqual({ group: group.id, role: 'member' });
    withComments.destroy();
    // A document the person reads, refused at that access: told apart from one they may not read at all.
    win.fetch = (async () => Response.json({ error: 'not_found', acting_role: 'member' }, { status: 403 })) as typeof fetch;
    const lowered = await mountDocument(container, { id: w.privatePage, acting: { group: group.id, role: 'member' } }, win).catch((error: unknown) => error);
    expect((lowered as HostShellError).code).toBe('acting_refused');
    expect(container.querySelector('iframe')).toBeNull();
  });
});

describe('an acting mount\'s containment', () => {
  it('opens nothing and leaves nothing by itself unless the host opts in, and follows no link read at the role at the person\'s own access', async () => {
    const w = world();
    const group = await createGroup(w.owner.userId!, { handle: `host_contain_${Date.now().toString(36)}`, name: 'Contained' });
    const acting = { group: group.id, role: 'member' as const };
    // jsdom does not load another document: each load the page starts is reported here instead.
    const assigned: string[] = [], virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', (error) => { if (/navigation/i.test(error.message)) assigned.push('load'); });
    const { win, container } = hostPage(session(w.owner), APP, virtualConsole);
    const opened: unknown[][] = [];
    win.open = ((...args: unknown[]) => { opened.push(args); return null; }) as Window['open'];
    const mounted = await mountDocument(container, { id: w.privatePage, acting }, win);
    expect([mounted.popups, mounted.topNavigation]).toEqual([false, false]);
    expect(mounted.frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-forms allow-downloads');
    const frameWindow = mounted.frame.contentWindow!;
    const answers: unknown[] = [];
    frameWindow.postMessage = ((data: unknown) => { answers.push(data); }) as Window['postMessage'];
    const heard: Array<[string, string]> = [];
    for (const name of ['af-document-open', 'af-document-navigate']) container.addEventListener(name, (event) => heard.push([name, (event as CustomEvent<{ path: string }>).detail.path]));
    const ask = (href: string, newTab: boolean) => win.dispatchEvent(new win.MessageEvent('message', { data: { type: STORY_NAVIGATE_MESSAGE, href, newTab }, origin: mounted.origin, source: frameWindow }));
    for (const href of ['/a/B/download', '/a/B/export?format=pdf', '/a/B/raw', '/api/artifacts/B', '/a/B']) { ask(href, true); ask(href, false); }
    // The host hears every one and may take it; left to the page, only the document itself is opened or loaded.
    expect(heard.filter(([name]) => name === 'af-document-open').map(([, path]) => path)).toEqual(['/a/B/download', '/a/B/export?format=pdf', '/a/B/raw', '/api/artifacts/B', '/a/B']);
    expect(heard.filter(([name]) => name === 'af-document-navigate').map(([, path]) => path)).toEqual(['/a/B/download', '/a/B/export?format=pdf', '/a/B/raw', '/api/artifacts/B', '/a/B']);
    expect(opened).toEqual([[`${APP}/a/B`, '_blank', 'noopener']]);
    expect(assigned).toEqual(['load']);
    // Every one was answered, so the frame's own fallback never opens it either.
    expect(answers).toHaveLength(10);
    mounted.destroy();
    // The host opts back in explicitly.
    const open = await mountDocument(container, { id: w.privatePage, acting, popups: true, topNavigation: true }, win);
    expect([open.popups, open.topNavigation]).toEqual([true, true]);
    expect(open.frame.getAttribute('sandbox')).toBe(FRAME_SANDBOX);
    open.destroy();
  });
});

describe('a host page that keeps the frame from opening windows itself (`popups: false`)', () => {
  it('frames the document without the popup permissions, says so, and still hears the reader\'s new tab', async () => {
    const w = world();
    const { win, container } = hostPage(session(w.owner));
    const mounted = await mountDocument(container, { id: w.privatePage, popups: false }, win);
    expect(mounted.frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-forms allow-top-navigation-by-user-activation allow-downloads');
    expect(mounted.popups).toBe(false);
    const opened: string[] = [];
    container.addEventListener('af-document-open', (event) => { opened.push((event as CustomEvent<{ path: string }>).detail.path); event.preventDefault(); });
    win.dispatchEvent(new win.MessageEvent('message', { data: { type: STORY_NAVIGATE_MESSAGE, href: '/a/other?x=1', newTab: true }, origin: mounted.origin, source: mounted.frame.contentWindow }));
    expect(opened).toEqual(['/a/other?x=1']);
    mounted.destroy();
    const plain = await mountDocument(container, { id: w.privatePage }, win);
    expect(plain.frame.getAttribute('sandbox')).toBe(FRAME_SANDBOX);
    expect([plain.popups, plain.topNavigation, plain.linkSearch]).toEqual([true, true, null]);
    plain.destroy();
  });
});

describe('a host page that keeps the frame from leaving by itself (`topNavigation: false`) and carries a query on its links (`linkSearch`)', () => {
  it('frames the document without top navigation, tells the frame so with the query when it attaches, and hears a link to another site', async () => {
    const w = world();
    const { win, container } = hostPage(session(w.owner));
    const mounted = await mountDocument(container, { id: w.privatePage, popups: false, topNavigation: false, linkSearch: '?group=g1&as=member' }, win);
    expect(mounted.frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-forms allow-downloads');
    expect([mounted.popups, mounted.topNavigation, mounted.linkSearch]).toEqual([false, false, 'group=g1&as=member']);
    // The frame learns it when the bridge attaches: before its link listener exists, so no link is ever missed.
    const posted: Array<{ payload?: { kind?: string; links?: unknown } }> = [];
    const frameWindow = mounted.frame.contentWindow!;
    frameWindow.postMessage = ((message: never) => { posted.push(message); }) as Window['postMessage'];
    win.dispatchEvent(new win.MessageEvent('message', { data: { type: STORY_FRAME_BRIDGE_MESSAGE, payload: { kind: 'hello' } }, origin: mounted.origin, source: frameWindow }));
    expect(posted.find((entry) => entry.payload?.kind === 'attach')?.payload?.links).toEqual({ contained: true, search: 'group=g1&as=member' });
    // A link to another site the reader followed: the host hears it, and may take it; left to it, the page opens it.
    const outside: Array<{ href: string; newTab: boolean }> = [];
    const opened: unknown[][] = [];
    win.open = ((...args: unknown[]) => { opened.push(args); return null; }) as typeof win.open;
    let take = true;
    container.addEventListener('af-document-outside', (event) => { outside.push((event as CustomEvent<{ href: string; newTab: boolean }>).detail); if (take) event.preventDefault(); });
    const ask = (data: Record<string, unknown>) => win.dispatchEvent(new win.MessageEvent('message', { data: { type: STORY_NAVIGATE_MESSAGE, ...data }, origin: mounted.origin, source: frameWindow }));
    ask({ href: 'https://elsewhere.test/x?y=1', outside: true });
    ask({ href: 'https://elsewhere.test/t', outside: true, newTab: true });
    // Not another site: the app's own origin, a path, another scheme.
    for (const href of [`${win.location.origin}/a/x`, '/a/x', 'javascript:alert(1)']) ask({ href, outside: true, newTab: true });
    expect(outside).toEqual([{ href: 'https://elsewhere.test/x?y=1', newTab: false }, { href: 'https://elsewhere.test/t', newTab: true }]);
    expect(opened).toEqual([]);
    take = false;
    ask({ href: 'https://elsewhere.test/t', outside: true, newTab: true });
    expect(opened).toEqual([['https://elsewhere.test/t', '_blank', 'noopener']]);
    mounted.destroy();
  });
});

describe('a lower-access mount whose document keeps sending its frame onto the app', () => {
  it('is stopped once its fresh tickets are spent: the frame emptied, a plain notice beside it, the host told; a mount at the reader\'s own access is not', async () => {
    const w = world();
    const { win, container } = hostPage(session(w.owner));
    // The frame's document is readable from the host page (the jsdom frame is on its origin): the frame left its document.
    const escape = async (mounted: MountedDocument, times: number) => {
      for (let n = 0; n < times; n++) { mounted.frame.dispatchEvent(new win.Event('load')); await new Promise((resolve) => setTimeout(resolve, 20)); }
    };
    const heard: string[] = [];
    container.addEventListener('af-document-stopped', () => heard.push('stopped'));
    const lowered = await mountDocument(container, { id: w.privatePage, linkSearch: 'via=host' }, win);
    await escape(lowered, 3);
    expect(lowered.frame.getAttribute('src')).toBe('about:blank');
    expect(container.querySelector('[data-af-frame-stopped]')?.textContent).toBe('This page tried to leave its frame, so it was stopped.');
    expect(heard).toEqual(['stopped']);
    lowered.destroy();
    container.querySelector('[data-af-frame-stopped]')?.remove();
    const own = await mountDocument(container, { id: w.privatePage }, win);
    await escape(own, 3);
    expect(own.frame.getAttribute('src')).not.toBe('about:blank');
    expect(container.querySelector('[data-af-frame-stopped]')).toBeNull();
    expect(heard).toEqual(['stopped']);
    own.destroy();
  });
});

describe('a host page asked for a new tab by its frame', () => {
  it('hears it as a cancellable af-document-open for every address, and opens the tab only when the host leaves it', async () => {
    const w = world();
    const { win, container } = hostPage(session(w.owner));
    const opened: unknown[][] = [];
    win.open = ((...args: unknown[]) => { opened.push(args); return null; }) as Window['open'];
    const mounted = await mountDocument(container, { id: w.privatePage }, win);
    const heard: Array<{ path: string }> = [];
    container.addEventListener('af-document-open', (event) => {
      const detail = (event as CustomEvent<{ path: string }>).detail;
      heard.push(detail);
      if (detail.path.endsWith('/download')) event.preventDefault();
    });
    const answers: unknown[] = [];
    mounted.frame.contentWindow!.postMessage = ((data: unknown) => { answers.push(data); }) as Window['postMessage'];
    for (const href of ['/a/B?x=1#h', '/a/B/download', '/'])
      win.dispatchEvent(new win.MessageEvent('message', { data: { type: STORY_NAVIGATE_MESSAGE, href, newTab: true }, origin: mounted.origin, source: mounted.frame.contentWindow }));
    expect(heard).toEqual([{ path: '/a/B?x=1#h' }, { path: '/a/B/download' }, { path: '/' }]);
    expect(opened).toEqual([[`${APP}/a/B?x=1#h`, '_blank', 'noopener'], [`${APP}/`, '_blank', 'noopener']]);
    expect(answers).toEqual(['/a/B?x=1#h', '/a/B/download', '/'].map((href) => ({ type: STORY_NAVIGATING_MESSAGE, href })));
    mounted.destroy();
  });
});

describe('a host page on another origin', () => {
  it('is refused by the module (the document\'s door refuses it too: lib/html-runtime/__tests__/frame-door-host.test.ts)', async () => {
    const w = world();
    const { win, container } = hostPage(session(w.owner), 'https://shell.other.test');
    const refused = await mountDocument(container, { id: w.privatePage }, win).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(HostShellError);
    expect((refused as HostShellError).code).toBe('wrong_origin');
    expect((refused as Error).message).toContain(APP);
    expect(container.querySelector('iframe')).toBeNull();
  });
});
