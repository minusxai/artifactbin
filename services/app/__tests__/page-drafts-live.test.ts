/**
 * A DRAFT'S LIVE DATA (lib/page-drafts, POST /api/page/drafts/sql): a draft's `default:` links read the install's default
 * connection only when the embedding app allowed it for that mount, and then as the signed-in reader, read-only, through
 * the same code a published page's door runs (lib/connections pageConnectionSql). The database is a real Postgres engine
 * on a loopback socket (test-support pglite-wire) whose view shows each reader only their own rows.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { startPgliteWire, type PgliteWire } from '@artifactbin/test-support/pglite-wire';
import type { Actor } from '@artifactbin/contracts/actor';
import { pagesSite } from '@/lib/http';
import { overrideConfig } from '@/lib/platform/config';
import { closeDefaultConnection } from '@/lib/connections';
import { createGroup, setAccountPreferences } from '@/lib/groups';
import { resetDrafts } from '@/lib/page-drafts';
import { createAppServer } from '@/server/app';
import { request, useAppHarness } from './harness';
import { person, type Person } from './page-sql-door-fixture';

const site = pagesSite();
const APP = site.app;
const app = createAppServer({ indexHtml: async () => '<!doctype html><html><body></body></html>', pagesSite: site });
useAppHarness();
let wire: PgliteWire, setting: string;
beforeAll(async () => {
  wire = await startPgliteWire(`
    create schema sales;
    create table sales.orders(id int primary key, owner text not null, item text);
    create view sales.mine as select id, item from sales.orders where owner = current_setting('app.viewer_id', true);`);
  setting = JSON.stringify({ connector: 'postgres', host: '127.0.0.1', port: wire.port, database: 'postgres', user: 'postgres', password: 'draft-live-secret', tls: 'disable' });
});
afterAll(async () => { await closeDefaultConnection(); await wire?.close(); });
beforeEach(() => overrideConfig({}, { DATASETS__DEFAULT_CONNECTION: setting, DATASETS__ALLOW_PRIVATE_NETWORK: '1' }));
afterEach(() => resetDrafts());

const session = (who: Person): Actor => ({ credential: 'session', sessionId: `live-${who.userId}`, userId: who.userId!, email: who.email ?? '', emailVerified: true });
const call = (who: Person | null, path: string, body: unknown, origin = APP) =>
  app.request(request(path, { method: 'POST', json: body, origin, headers: { 'sec-fetch-site': origin === APP ? 'same-origin' : 'same-site' }, ...(who ? { actor: session(who) } : {}) }));
const PAGE = '<html><head><link rel="af-dataset" data-af-name="wh" href="default:warehouse/finance"><link rel="af-dataset" data-af-name="orders" href="./orders.csv"></head><body></body></html>';
const FILES = [{ path: 'orders.csv', base64: Buffer.from('n\n1\n').toString('base64') }];
async function readers() {
  const alice = await person('alice'), bob = await person('bob');
  await wire.db.query('delete from sales.orders');
  await wire.db.query("insert into sales.orders values (1,$1,'tea'),(2,$2,'cake'),(3,$1,'pie')", [alice.userId, bob.userId]);
  return { alice, bob };
}
const draft = async (who: Person, liveSql?: boolean) => {
  const response = await call(who, '/api/page/drafts', { html: PAGE, files: FILES, ...(liveSql === undefined ? {} : { liveSql }) });
  const body = await response.json() as { origin: string; src: string; connections: string[]; liveSql: boolean };
  expect(response.status, JSON.stringify(body)).toBe(200);
  return { ...body, label: new URL(body.origin).hostname.split('.')[0]! };
};
const live = async (who: Person | null, label: string, sql: string, origin = APP) => { const r = await call(who, '/api/page/drafts/sql', { draft: label, sql, params: {} }, origin); return { status: r.status, body: await r.json() as Record<string, unknown> }; };

it('names its live links and reads none of them unless the embedding app allowed it for this mount', async () => {
  const { alice } = await readers();
  const closed = await draft(alice);
  expect(closed).toMatchObject({ connections: ['wh'], liveSql: false });
  const page = await (await app.request(closed.src)).text();
  expect(JSON.parse(/data-af="runtime">([^<]*)</.exec(page)![1]!)).toMatchObject({ draftConnections: ['wh'], draftLive: false });
  // The reader's own draft, not yet allowed: paused, with its own code; anyone else's answers as a missing one.
  expect(await live(alice, closed.label, 'select item from wh.sales.mine')).toMatchObject({ status: 403, body: { error: 'consent_required', notice: expect.stringMatching(/paused until you allow it/) } });
  const { bob } = await readers();
  expect(await live(bob, closed.label, 'select item from wh.sales.mine')).toMatchObject({ status: 404, body: { error: 'unavailable' } });
  const open = await draft(alice, true);
  expect(open.origin).not.toBe(closed.origin);
  expect(JSON.parse(/data-af="runtime">([^<]*)</.exec(await (await app.request(open.src)).text())![1]!)).toMatchObject({ draftConnections: ['wh'], draftLive: true });
});

it('reads as the signed-in reader who is shown the draft, read-only, and only that reader\'s own draft', async () => {
  const { alice, bob } = await readers();
  const mine = await draft(alice, true), theirs = await draft(bob, true);
  expect(await live(alice, mine.label, 'select item from wh.sales.mine order by id')).toMatchObject({ status: 200, body: { rows: [{ item: 'tea' }, { item: 'pie' }], source: { kind: 'live', at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) } } });
  expect(await live(bob, theirs.label, 'select item from wh.sales.mine order by id')).toMatchObject({ status: 200, body: { rows: [{ item: 'cake' }] } });
  // Another reader's draft answers as a missing one; a signed-out caller, another origin and the draft's own origin are refused.
  expect((await live(bob, mine.label, 'select item from wh.sales.mine')).status).toBe(404);
  expect((await live(null, mine.label, 'select 1')).status).toBe(401);
  expect((await live(alice, mine.label, 'select 1 from wh.sales.mine', 'https://elsewhere.example')).status).toBe(403);
  expect(await live(alice, mine.label, 'select 1 from wh.sales.mine', mine.origin)).toMatchObject({ status: 403, body: { error: 'forbidden_origin' } });
  // Read-only, as on a published page; a statement naming no live link is not this door's.
  expect(await live(alice, mine.label, "insert into wh.sales.orders values (9,'x','y')")).toMatchObject({ status: 403, body: { error: 'permission_denied' } });
  expect(await live(alice, mine.label, 'select * from orders')).toMatchObject({ status: 400, body: { error: 'validation_failed' } });
  expect(Number((await wire.db.query<{ n: number }>('select count(*)::int n from sales.orders')).rows[0]!.n)).toBe(3);
});

it('reads a link that names a group as that group when the reader holds it, whatever their default group', async () => {
  const { alice } = await readers();
  const first = await createGroup(alice.userId!, { handle: 'first_team', name: 'First' });
  const second = await createGroup(alice.userId!, { handle: 'second_team', name: 'Second' });
  const outside = await createGroup((await person('carol')).userId!, { handle: 'outside_team', name: 'Outside' });
  await setAccountPreferences(alice.userId!, { type: 'group', id: first.id });
  overrideConfig({}, { DATASETS__DEFAULT_CONNECTION: setting, DATASETS__ALLOW_PRIVATE_NETWORK: '1', DATASETS__GROUP_SCOPED_CONNECTIONS: '@default' });
  const read = async (database: string) => {
    const response = await call(alice, '/api/page/drafts', { html: PAGE.replace('default:warehouse/finance', `default:${database}`), files: FILES, liveSql: true });
    const shown = await response.json() as { origin: string };
    expect(response.status, JSON.stringify(shown)).toBe(200);
    const before = wire.databases.length;
    const answer = await live(alice, new URL(shown.origin).hostname.split('.')[0]!, 'select count(*)::int as n from wh.sales.orders');
    return { ...answer, opened: wire.databases.slice(before) };
  };
  // A draft has no page and no reader's choice: the group its link names is the group it reads as, by id or handle.
  expect(await read(`warehouse/${second.id}`)).toMatchObject({ status: 200, body: { rows: [{ n: 3 }] }, opened: [`warehouse/${second.id}`] });
  // By handle: the session already open for that group, no new one (the default group's is not open yet).
  expect(await read('warehouse/second_team')).toMatchObject({ status: 200, body: { rows: [{ n: 3 }] }, opened: [] });
  // A link naming no group reads as the reader's default group; one naming a group they do not hold reaches nothing.
  expect(await read('warehouse')).toMatchObject({ status: 200, opened: [`warehouse/${first.id}`] });
  expect(await read(`warehouse/${outside.id}`)).toMatchObject({ status: 403, body: { error: 'permission_denied' }, opened: [] });
});

it('shown acting at a lower role in one group, reads as that seat alone, and only at the access it was shown with', async () => {
  const { alice } = await readers();
  const team = await createGroup(alice.userId!, { handle: 'acting_team', name: 'Team' });
  const wider = await createGroup(alice.userId!, { handle: 'acting_wider', name: 'Wider' });
  await setAccountPreferences(alice.userId!, { type: 'group', id: wider.id });
  overrideConfig({}, { DATASETS__DEFAULT_CONNECTION: setting, DATASETS__ALLOW_PRIVATE_NETWORK: '1', DATASETS__GROUP_SCOPED_CONNECTIONS: '@default' });
  const member = `${team.id}; role=member`;
  const send = (path: string, body: unknown, acting?: string) =>
    app.request(request(path, { method: 'POST', json: body, origin: APP, headers: { 'sec-fetch-site': 'same-origin', ...(acting ? { 'x-artifactbin-acting': acting } : {}) }, actor: session(alice) }));
  const show = async (database: string, acting?: string) => {
    const response = await send('/api/page/drafts', { html: PAGE.replace('default:warehouse/finance', `default:${database}`), files: FILES, liveSql: true }, acting);
    const shown = await response.json() as { origin: string; acting: unknown };
    expect(response.status, JSON.stringify(shown)).toBe(200);
    return { ...shown, label: new URL(shown.origin).hostname.split('.')[0]! };
  };
  const read = async (label: string, acting?: string) => {
    const before = wire.databases.length;
    const response = await send('/api/page/drafts/sql', { draft: label, sql: 'select count(*)::int as n from wh.sales.orders', params: {} }, acting);
    return { status: response.status, body: await response.json() as Record<string, unknown>, opened: wire.databases.slice(before) };
  };
  // The same bytes at her own access and as a Member of Team are two drafts, each saying the access it reads at.
  const own = await show('warehouse'), team_ = await show('warehouse', member);
  expect(team_.origin).not.toBe(own.origin);
  expect([own.acting, team_.acting]).toEqual([null, { group: team.id, role: 'member' }]);
  // A link naming no group: her own access reads as her default group (Wider); as a Member of Team, as Team alone.
  expect(await read(own.label)).toMatchObject({ status: 200, opened: [`warehouse/${wider.id}`] });
  expect(await read(team_.label, member)).toMatchObject({ status: 200, body: { rows: [{ n: 3 }] }, opened: [`warehouse/${team.id}`] });
  // A link naming the group only her own wider access reaches: read at her own, refused as a Member of Team.
  expect(await read((await show(`warehouse/${wider.id}`)).label)).toMatchObject({ status: 200 });
  expect(await read((await show(`warehouse/${wider.id}`, member)).label, member)).toMatchObject({ status: 403, body: { error: 'permission_denied' }, opened: [] });
  // A draft reads only at the access it was shown with: never at her own, at another role, or the other way round.
  for (const [label, acting] of [[team_.label, undefined], [team_.label, `${team.id}; role=admin`], [own.label, member]] as const)
    expect(await read(label, acting), `${label} at ${acting ?? 'her own access'}`).toMatchObject({ status: 403, body: { error: 'forbidden' }, opened: [] });
  // A group she cannot act in is refused before any draft is made.
  const outside = await createGroup((await person('dana')).userId!, { handle: 'acting_outside', name: 'Outside' });
  expect((await send('/api/page/drafts', { html: PAGE, files: FILES }, `${outside.id}; role=member`)).status).toBe(400);
});
