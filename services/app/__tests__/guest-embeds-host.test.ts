/**
 * A DOCUMENT AS A GUEST EMBED, through the real app server (server/pages-host): `<af-embed>` frames the document's own
 * guest origin, `<hex(id)>-embed.<pages host>`, where every request is nobody's. The guest load never reads, sets or ends
 * a pages session, whatever cookie the browser sends; only an embed response may be framed by another document; the
 * origin answers no write, and its `sql` reads at its own guest door as nobody, read-only. Service workers are refused on
 * every pages host.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { Actor } from '@artifactbin/contracts/actor';
import { useAppHarness, request, testPagesSite as pagesSiteFor, mintAccountToken as mintToken } from '@/__tests__/harness';
import { nativeHtml } from '@/__tests__/native-html-fixture';
import { fixture, stored } from '@/__tests__/page-sql-door-fixture';
import { POST as createRoute } from '@/app/api/artifacts/route';
import { issuePagesTicket, pagesSessionOf } from '@/lib/accounts';
import { createUser } from '@/lib/accounts/testing';
import { setServices } from '@/lib/platform';
import { pagesEmbedOriginFor, pagesOriginFor } from '@/lib/http';
import { createAppServer } from '../server/app';

useAppHarness();
beforeEach(() => setServices({ humanSessions: { live: async (ref) => ref === 'test-session' } }));

const APP = 'https://app.example.test';
const site = pagesSiteFor('pages.example.test', APP)!;
const PAGES = 'https://*.pages.example.test';
const COOKIE = '__Host-afbin_pages';
const SHELL = '<!doctype html><html><head><title>artifactbin</title></head><body><div id="root"></div></body></html>';
const framing = () => createAppServer({ indexHtml: async () => SHELL, pagesSite: site });
const directive = (res: Response, name: string) => (res.headers.get('content-security-policy') ?? '').split('; ').find((d) => d.startsWith(`${name} `));
const runtime = (html: string): Record<string, unknown> | null => { const match = /<script[^>]*data-af="runtime"[^>]*>([\s\S]*?)<\/script>/.exec(html); return match ? JSON.parse(match[1]!) : null; };
const cookieOf = (res: Response): string | null => new RegExp(`${COOKIE}=([^;]+)`).exec(res.headers.get('set-cookie') ?? '')?.[1] ?? null;

async function world() {
  const user = await createUser({ email: 'embed-owner@example.com' });
  const t = await mintToken('embed-owner', user.id);
  const publish = async (markup: string, visibility: string) => {
    const res = await createRoute(request('/api/artifacts', { method: 'POST', token: t.token, json: { html: nativeHtml(markup), visibility } }));
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const open = await publish('<h1>Open embedded body</h1>', 'unlisted');
  const secret = await publish('<h1>Private embedded body</h1>', 'private');
  const actor: Actor = { credential: 'session', sessionId: 'test-session', userId: user.id, email: 'embed-owner@example.com', emailVerified: true };
  return { user, actor, open, secret };
}
/** The owner's pages session at the document's OWN origin, bought as the app page's frame buys it. */
async function sessionAt(app: ReturnType<typeof framing>, actor: Actor, id: string): Promise<string> {
  const ticket = (await issuePagesTicket(actor as never, {}, Date.now(), { artifactId: id, origin: pagesOriginFor(id, site) }))!;
  const res = await app.request(`${pagesOriginFor(id, site)}/?_pt=${ticket}`);
  expect(res.status).toBe(200);
  return cookieOf(res)!;
}

describe('the guest embed origin', () => {
  it('serves a document anyone with the link may read, as nobody, under an embed policy and an embed runtime', async () => {
    const w = await world();
    const res = await framing().request(`${pagesEmbedOriginFor(w.open, site)}/?mx-mode=dark`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Open embedded body');
    expect(runtime(html)).toMatchObject({ pageId: w.open, embedded: true, appOrigin: APP });
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(directive(res, 'frame-ancestors')).toBe(`frame-ancestors ${APP} ${PAGES}`);
    // Depth one: an embed frames no other document.
    expect(directive(res, 'frame-src')).not.toContain(PAGES);
    expect(directive(res, 'worker-src')).toBe(`worker-src blob: ${pagesEmbedOriginFor(w.open, site)}/basemap/worker.mjs`);
  });

  it('widens frame-ancestors on embed responses only: the document\'s own origin is framed by the app alone', async () => {
    const w = await world();
    const app = framing();
    const plain = await app.request(`${pagesOriginFor(w.open, site)}/`);
    expect(plain.status).toBe(200);
    expect(directive(plain, 'frame-ancestors')).toBe(`frame-ancestors ${APP}`);
    expect(directive(plain, 'frame-src')).toContain(PAGES);
  });

  it('answers a document nobody may read, or none, with the uniform refusal its embed shows as a card', async () => {
    const w = await world();
    const app = framing();
    for (const id of [w.secret, 'Nope1234']) {
      const res = await app.request(`${pagesEmbedOriginFor(id, site)}/`);
      // The card is the embed working as meant: no failed load for a page check to report.
      expect(res.status, id).toBe(200);
      const html = await res.text();
      expect(html).not.toContain('Private embedded body');
      expect(html).toContain("type:'af-embed',state:'unavailable'");
      expect(directive(res, 'frame-ancestors')).toBe(`frame-ancestors ${APP} ${PAGES}`);
      expect(directive(res, 'script-src')).toMatch(/^script-src 'sha256-[A-Za-z0-9+/=]+'$/);
    }
    // The two refusals are the same bytes: nothing tells a private document from a missing one.
    const [a, b] = await Promise.all([app.request(`${pagesEmbedOriginFor(w.secret, site)}/`), app.request(`${pagesEmbedOriginFor('Nope1234', site)}/`)]);
    expect(await a.text()).toBe(await b.text());
  });

  it('never reads, replaces or ends the session the browser holds at the document\'s own origin', async () => {
    const w = await world();
    const app = framing();
    const cookie = await sessionAt(app, w.actor, w.secret);
    const before = await pagesSessionOf(cookie, Date.now(), w.secret);
    expect(before?.actor.userId).toBe(w.user.id);
    // Even if the browser sent that cookie here (it never does: it is host-only), the embed is nobody's.
    for (const path of ['/', `/?_pt=-`, `/?_pt=${cookie}`]) {
      const res = await app.request(`${pagesEmbedOriginFor(w.secret, site)}${path}`, { headers: { cookie: `${COOKIE}=${cookie}` } });
      expect(await res.text(), path).not.toContain('Private embedded body');
      expect(res.headers.get('set-cookie'), path).toBeNull();
    }
    expect((await pagesSessionOf(cookie, Date.now(), w.secret))?.actor.userId).toBe(w.user.id);
    const still = await app.request(`${pagesOriginFor(w.secret, site)}/`, { headers: { cookie: `${COOKIE}=${cookie}` } });
    expect(still.status).toBe(200);
    expect(await still.text()).toContain('Private embedded body');
  });

  it('never spends a ticket: one carried to the embed origin mints nothing and stays good where it was minted', async () => {
    const w = await world();
    const app = framing();
    const ticket = (await issuePagesTicket(w.actor as never, {}, Date.now(), { artifactId: w.secret, origin: pagesOriginFor(w.secret, site) }))!;
    const embed = await app.request(`${pagesEmbedOriginFor(w.secret, site)}/?_pt=${ticket}`);
    expect(await embed.text()).not.toContain('Private embedded body');
    expect(embed.headers.get('set-cookie')).toBeNull();
    const own = await app.request(`${pagesOriginFor(w.secret, site)}/?_pt=${ticket}`);
    expect(own.status).toBe(200);
    expect(cookieOf(own)).not.toBeNull();
  });

  it('answers its doors as nobody, GET alone: no upload, no write, nothing else of the app', async () => {
    const w = await world();
    const app = framing();
    const self = pagesEmbedOriginFor(w.open, site);
    const events = await app.request(`${self}/a/${w.open}/events/frame`, { headers: { origin: self } });
    expect(events.status).toBe(200);
    expect(events.headers.get('access-control-allow-credentials')).toBeNull();
    // A private document's door, with its owner's session cookie sent: nobody's all the same.
    const cookie = await sessionAt(app, w.actor, w.secret);
    expect((await app.request(`${pagesEmbedOriginFor(w.secret, site)}/a/${w.secret}/events/frame`, { headers: { cookie: `${COOKIE}=${cookie}` } })).status).toBe(404);
    for (const [method, path] of [['POST', `/a/${w.open}/datasets/Attach01/files`], ['POST', `/a/${w.open}/datasets/Attach01/images`], ['OPTIONS', `/a/${w.open}/events/frame`], ['GET', `/a/${w.open}/fetch?url=https%3A%2F%2Fexample.org`], ['GET', '/login'], ['GET', `/a/${w.open}/raw`], ['POST', '/'], ['GET', `/a/${w.open}/events/frame?key=1.2.3`]] as const)
      expect((await app.request(`${self}${path}`, { method, headers: { origin: self } })).status, `${method} ${path}`).toBe(404);
  });

  it('is neither the document\'s own origin nor a caller of it, and no door of the app answers it', async () => {
    const w = await world();
    const app = framing();
    const embed = pagesEmbedOriginFor(w.open, site);
    const own = await app.request(`${pagesOriginFor(w.open, site)}/a/${w.open}/events/frame`, { headers: { origin: embed } });
    expect(own.status).toBe(403);
    const onApp = await app.request(`${APP}/a/${w.open}/events/frame`, { headers: { origin: embed } });
    expect(onApp.status).toBe(403);
    const other = await app.request(`${embed}/a/${w.open}/events/frame`, { headers: { origin: pagesOriginFor(w.open, site) } });
    expect(other.status).toBe(403);
  });
});

describe('service workers on the pages host', () => {
  it('refuses a service worker\'s script on a document\'s origin, its embed origin and a draft\'s, before anything is served', async () => {
    const w = await world();
    const app = framing();
    for (const url of [`${pagesOriginFor(w.open, site)}/`, `${pagesOriginFor(w.open, site)}/af/components/button.js`, `${pagesEmbedOriginFor(w.open, site)}/`, `${pagesOriginFor(w.open, site)}/a/${w.open}/assets?dependency=x`, 'https://draft-abcdefghijklmnopqrstuvwxyz.pages.example.test/sw.js'])
      expect((await app.request(url, { headers: { 'service-worker': 'script' } })).status, url).toBe(403);
    expect((await app.request(`${pagesOriginFor(w.open, site)}/`)).status).toBe(200);
  });
});

describe('the guest embed\'s sql door', () => {
  const ask = (app: ReturnType<typeof framing>, page: string, sql: string, headers: Record<string, string> = {}) => {
    const self = pagesEmbedOriginFor(page, site);
    return app.request(`${self}/a/${page}/sql`, { method: 'POST', headers: { origin: self, 'content-type': 'text/plain;charset=UTF-8', ...headers }, body: JSON.stringify({ sql, params: {}, revision: '1' }) });
  };

  it('reads under the dataset\'s anonymous permissions, whatever credential arrives', async () => {
    const f = await fixture();
    const app = framing();
    const res = await ask(app, f.page, 'select * from staff order by name', { authorization: `Bearer ${f.owner.token}` });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json() as { rows: Record<string, unknown>[] };
    // Anonymous reads names only; the owner would read salaries.
    expect(body.rows.map((row) => row.name)).toEqual(['ada', 'bo']);
    expect(body.rows.every((row) => !('salary' in row) && !('team' in row))).toBe(true);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('never writes, even where the dataset lets an anonymous reader insert', async () => {
    const f = await fixture();
    const app = framing();
    const before = await stored(f.staff);
    const res = await ask(app, f.page, "insert into staff(name, team) values ('guest', 'red')");
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await stored(f.staff)).toEqual(before);
  });

  it('answers only its own origin\'s page, and only to that origin', async () => {
    const f = await fixture();
    const app = framing();
    const self = pagesEmbedOriginFor(f.page, site);
    const body = JSON.stringify({ sql: 'select name from staff', params: {}, revision: '1' });
    const elsewhere = await app.request(`${self}/a/${f.page}/sql`, { method: 'POST', headers: { origin: pagesOriginFor(f.page, site) }, body });
    expect(elsewhere.status).toBe(403);
    const ownOrigin = await app.request(`${pagesOriginFor(f.page, site)}/a/${f.page}/sql`, { method: 'POST', headers: { origin: pagesOriginFor(f.page, site) }, body });
    expect(ownOrigin.status).toBe(404);
    const other = await app.request(`${self}/a/${f.staff}/sql`, { method: 'POST', headers: { origin: self }, body });
    expect(other.status).toBe(404);
  });
});

