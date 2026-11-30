/**
 * THE LIVE RESULT CACHE through the real handlers (lib/query-results, wired into the page SQL door's live-dataset
 * part): a live dataset's read is kept, one row per distinct query and reader, and answered from the row after the
 * door's access checks passed; a row older than the refresh interval still answers at once while ONE background
 * refresh runs; a refresh that changes the answer stores it and wakes the page's `data` stream, one that does not stays
 * quiet; the page's owner and editors drop the rows by hand; stored datasets are never cached. The database is a real
 * Postgres engine on a loopback socket (test-support pglite-wire), so every connector run is a Parse message on the
 * wire, counted by the statement's text.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { artifactChannel } from '@artifactbin/contracts/live-channels';
import { startPgliteWire, type PgliteWire } from '@artifactbin/test-support/pglite-wire';
import { overrideConfig } from '@/lib/platform/config';
import { validateDeploymentConfiguration } from '@/lib/deployment';
import { getDb } from '@/lib/platform';
import { getArtifactById, updateSharingFor } from '@/lib/artifacts';
import { writeDatasetPermissions } from '@/lib/dataset-access';
import { closeLiveDatasetConnections, updateLiveConnection } from '@/lib/live-datasets';
import { settleQueryRefreshes } from '@/lib/query-results';
import { trashArtifactFor } from '@/lib/workspace';
import { POST as sqlPost } from '@/app/api/artifacts/[id]/sql/route';
import { POST as refreshPost } from '@/app/api/artifacts/[id]/data/refresh/route';
import { GET as eventsRoute } from '@/app/a/[id]/events/route';
import { GET as pageAnswer } from '@/app/api/page/artifact/[id]/route';
import { request, setSession, useAppHarness } from './harness';
import { params, person, publish, sql, type Person } from './page-sql-door-fixture';
import { sseStream } from './sse';

useAppHarness();
let wire: PgliteWire;
beforeAll(async () => {
  wire = await startPgliteWire(`
    create schema sales;
    create table sales.orders(id int primary key, owner_email text not null, item text, amount int);`);
});
afterAll(async () => { await closeLiveDatasetConnections(); await wire?.close(); });
beforeEach(() => { setSession(null); overrideConfig({}, { DATASETS__ALLOW_PRIVATE_NETWORK: '1' }); });
// A refresh is never awaited by the read that started it: every test waits for its own before the next begins.
afterEach(async () => { await settleQueryRefreshes(); });

const config = () => ({ connector: 'postgres', host: '127.0.0.1', port: wire.port, database: 'postgres', user: 'postgres', password: 'pw-cache-Zq9', tls: 'disable' });
const SCRIPT = (name: string, text: string) => `<script type="application/sql" data-af-query="${name}" data-af-dataset="shop">${text}</script>`;
const PAGE = (id: string, extra = '') => `<html><head><link rel="af-dataset" data-af-name="shop" href="ref:${id}">${extra}</head><body>Orders</body></html>`;
/** Each statement carries a marker, so its runs on the wire can be counted apart from every other test's. */
const TOTAL = (mark: string) => SCRIPT('total', `select sum(amount)::int as total, '${mark}' as mark from sales.orders`);
const MINE = (mark: string) => SCRIPT('mine', `select item, '${mark}' as mark from sales.orders where owner_email = :viewer_email order by id`);
const runs = (mark: string) => wire.messages.filter((m) => m.type === 'P' && m.sql?.includes(`'${mark}'`)).length;
const RULE = { version: 3, tables: [{ table: { schema: 'public', name: 'queries' }, select_permissions: [{ role: 'signed_in', permission: { columns: '*', filter: {} } }] }] };
const NO_RULE = { version: 3, tables: [] };
async function rule(owner: Person, id: string, policy: unknown) {
  const saved = await writeDatasetPermissions(owner.actor, id, { policy, expectedPolicyRevision: (await getArtifactById(id))!.policy_revision ?? 0 });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
}
async function door(page: string, who: Person | null, query: string) {
  const response = await sqlPost(request(`/api/artifacts/${page}/sql`, { method: 'POST', json: { revision: '1', params: {}, query }, ...(who ? { token: who.token } : {}) }), params(page));
  return { status: response.status, body: await response.json() as Record<string, any> };
}
async function refresh(page: string, who: Person | null) {
  const response = await refreshPost(request(`/api/artifacts/${page}/data/refresh`, { method: 'POST', ...(who ? { token: who.token } : {}) }), params(page));
  return { status: response.status, body: await response.json() as Record<string, any> };
}
const cachedRows = async (datasetId: string) => (await (await getDb()).query<{ query_key: string; computed_at: string; refreshing_since: string | null }>(
  'SELECT query_key, computed_at, refreshing_since FROM live_query_results WHERE dataset_id = $1', [datasetId])).rows;
/** Every cached row of `datasetId` older than any refresh interval. */
const age = async (datasetId: string) => { await (await getDb()).query("UPDATE live_query_results SET computed_at = now() - interval '2 days' WHERE dataset_id = $1", [datasetId]); };
/**
 * The NOTIFYs on a dataset's channel while `during` runs (lib/publish/realtime: what wakes a page's data stream):
 * waits for `expected` of them, or, expecting none, gives a stray one a moment to arrive.
 */
async function notified(datasetId: string, expected: number, during: () => Promise<unknown>): Promise<string[]> {
  const heard: string[] = [];
  const stop = await (await getDb()).listen(artifactChannel(datasetId), (payload) => heard.push(payload));
  try {
    await during(); await settleQueryRefreshes();
    if (expected) await vi.waitFor(() => expect(heard.length).toBeGreaterThanOrEqual(expected));
    else await new Promise((r) => setTimeout(r, 50));
  } finally { await stop(); }
  return heard;
}
async function shop(mark: string, extra: (mark: string) => string = TOTAL) {
  const alice = await person('alice'), bob = await person('bob'), carol = await person('carol');
  await wire.db.query('delete from sales.orders');
  await wire.db.query("insert into sales.orders values (1,$1,'tea',4),(2,$2,'cake',12)", [alice.email, bob.email]);
  const id = (await publish(alice, { connection: config(), title: 'Shop' })).body.id;
  await rule(alice, id, RULE);
  const page = (await publish(alice, { html: PAGE(id, extra(mark)) })).body.id;
  return { alice, bob, carol, id, page };
}

it('answers a second identical read from the cached row, without running it on the connection again', async () => {
  const { alice, id, page } = await shop('m-hit');
  const first = await door(page, alice, 'total');
  expect([first.status, first.body.rows, first.body.source.kind]).toEqual([200, [{ total: 16, mark: 'm-hit' }], 'live']);
  await wire.db.query('update sales.orders set amount = 100 where id = 1');
  const second = await door(page, alice, 'total');
  expect(second.body.rows).toEqual([{ total: 16, mark: 'm-hit' }]);
  expect(second.body.source).toEqual({ kind: 'cached', at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
  expect(runs('m-hit')).toBe(1);
  expect(await cachedRows(id)).toHaveLength(1);
  // A statement the connection refuses (it runs read-only) keeps nothing, and refuses again the next time.
  for (let i = 0; i < 2; i++) expect((await sql(page, alice, 'delete from shop.sales.orders')).status).toBe(403);
  expect(await cachedRows(id)).toHaveLength(1);
});

it('refuses a reader the access check refuses, even when a row for them is cached', async () => {
  const { alice, bob, id, page } = await shop('m-refuse');
  expect((await door(page, bob, 'total')).status).toBe(200);
  expect(await cachedRows(id)).toHaveLength(1);
  await rule(alice, id, NO_RULE);
  const refused = await door(page, bob, 'total');
  expect([refused.status, refused.body.error]).toEqual([403, 'permission_denied']);
  expect(refused.body.rows).toBeUndefined();
  // The page itself: a reader who can no longer read it gets the uniform 404, cached row or not.
  await rule(alice, id, RULE);
  expect((await door(page, bob, 'total')).status).toBe(200);
  await updateSharingFor(alice.actor, page, { visibility: 'private' });
  expect((await door(page, bob, 'total')).status).toBe(404);
  expect(runs('m-refuse')).toBe(1);
});

it('never answers one reader with a row another reader\'s read stored', async () => {
  const { alice, bob, carol, id, page } = await shop('m-viewer', MINE);
  expect((await door(page, alice, 'mine')).body.rows).toEqual([{ item: 'tea', mark: 'm-viewer' }]);
  expect((await door(page, bob, 'mine')).body.rows).toEqual([{ item: 'cake', mark: 'm-viewer' }]);
  expect((await door(page, carol, 'mine')).body.rows).toEqual([]);
  expect((await door(page, bob, 'mine')).body).toMatchObject({ rows: [{ item: 'cake', mark: 'm-viewer' }], source: { kind: 'cached' } });
  expect(await cachedRows(id)).toHaveLength(3);
  expect(runs('m-viewer')).toBe(3);
});

it('answers a stale row at once and runs exactly one refresh for it, whoever asks meanwhile', async () => {
  const { alice, id, page } = await shop('m-stale');
  await door(page, alice, 'total');
  await age(id);
  const before = (await cachedRows(id))[0]!.computed_at;
  await wire.db.query('update sales.orders set amount = 100 where id = 1');
  const answers = await Promise.all([door(page, alice, 'total'), door(page, alice, 'total'), door(page, alice, 'total')]);
  for (const answer of answers) expect(answer.body).toMatchObject({ rows: [{ total: 16 }], source: { kind: 'cached' } });
  await settleQueryRefreshes();
  expect(runs('m-stale')).toBe(2);
  const [row] = await cachedRows(id);
  expect([row!.computed_at > before, row!.refreshing_since]).toEqual([true, null]);
  expect((await door(page, alice, 'total')).body.rows).toEqual([{ total: 112, mark: 'm-stale' }]);
});

it('wakes the page\'s data stream when a refresh changes the answer, and stays quiet when it does not', async () => {
  const { alice, id, page } = await shop('m-wake');
  await door(page, alice, 'total');
  await age(id);
  expect(await notified(id, 0, () => door(page, alice, 'total'))).toEqual([]);
  await age(id);
  await wire.db.query('update sales.orders set amount = 50 where id = 1');
  expect(await notified(id, 1, () => door(page, alice, 'total'))).toHaveLength(1);
  // The stream a reader holds open for the page turns that wakeup into a `data` frame naming the page's link.
  const controller = new AbortController();
  const response = await eventsRoute(new Request(`http://localhost:3000/a/${page}/events`, { headers: { authorization: `Bearer ${alice.token}` }, signal: controller.signal }), params(page));
  const stream = sseStream(response.body!);
  try {
    await stream.named('message');
    await age(id);
    await wire.db.query('update sales.orders set amount = 60 where id = 1');
    await door(page, alice, 'total');
    await settleQueryRefreshes();
    const [frame] = await stream.named('data');
    expect(frame?.data).toMatchObject({ datasets: ['shop'] });
  } finally { stream.close(); controller.abort(); }
});

it('keeps the row and releases the claim when a refresh fails', async () => {
  const { alice, id, page } = await shop('m-fail');
  await door(page, alice, 'total');
  await age(id);
  await wire.db.query('alter table sales.orders rename to orders_gone');
  try {
    expect((await door(page, alice, 'total')).body).toMatchObject({ rows: [{ total: 16 }], source: { kind: 'cached' } });
    await settleQueryRefreshes();
    const [row] = await cachedRows(id);
    expect(row?.refreshing_since).toBeNull();
    expect((await door(page, alice, 'total')).body.rows).toEqual([{ total: 16, mark: 'm-fail' }]);
  } finally { await wire.db.query('alter table sales.orders_gone rename to orders'); }
});

it('lets only the page\'s owner and editors drop its cached rows, and wakes its readers when they do', async () => {
  const { alice, bob, carol, id, page } = await shop('m-manual');
  await updateSharingFor(alice.actor, page, { shares: [{ email: bob.email!, role: 'editor' }, { email: carol.email!, role: 'viewer' }] });
  // The page's controls offer "Refresh data" from this flag: its owner and editors, never a viewer.
  const flag = async (who: Person) => ((await (await pageAnswer(request(`/api/page/artifact/${page}`, { actor: { credential: 'session' as const, userId: who.userId!, email: who.email!, emailVerified: true } }), params(page))).json()) as { refreshesData?: boolean }).refreshesData;
  expect([await flag(alice), await flag(bob), await flag(carol)]).toEqual([true, true, undefined]);
  await door(page, alice, 'total');
  expect((await refresh(page, carol)).status).toBe(403);
  expect((await refresh(page, null)).status).toBe(401);
  expect(await cachedRows(id)).toHaveLength(1);
  const heard = await notified(id, 1, async () => expect((await refresh(page, bob)).status).toBe(200));
  expect([await cachedRows(id), heard.length]).toEqual([[], 1]);
  await wire.db.query('update sales.orders set amount = 1 where id = 1');
  expect((await door(page, alice, 'total')).body).toMatchObject({ rows: [{ total: 13 }], source: { kind: 'live' } });
});

it('drops a dataset\'s rows when its connection changes or it is deleted', async () => {
  const { alice, id, page } = await shop('m-purge');
  await door(page, alice, 'total');
  expect((await updateLiveConnection(alice.actor, id, { password: 'pw-cache-Zq9' })).status).toBe(200);
  expect(await cachedRows(id)).toEqual([]);
  await door(page, alice, 'total');
  expect(await cachedRows(id)).toHaveLength(1);
  await trashArtifactFor(alice.actor, id);
  expect(await cachedRows(id)).toEqual([]);
});

it('never caches a stored dataset\'s read', async () => {
  const alice = await person('alice');
  const stored = (await publish(alice, { dataset: [{ x: 1 }], title: 'Stored' })).body.id;
  const page = (await publish(alice, { html: `<html><head><link rel="af-dataset" data-af-name="kept" href="ref:${stored}"></head><body></body></html>` })).body.id;
  for (let i = 0; i < 2; i++) {
    const answer = await sql(page, alice, 'select x from kept');
    expect([answer.status, answer.body.rows, (answer.body as { source?: { kind: string } }).source?.kind]).toEqual([200, [{ x: 1 }], 'snapshot']);
  }
  expect((await (await getDb()).query('SELECT 1 FROM live_query_results')).rows).toEqual([]);
});

it('reads the refresh interval from DATASETS__LIVE_REFRESH_SECONDS, an hour by default, and refuses to boot on a bad one', async () => {
  try {
    const { alice, id, page } = await shop('m-interval');
    await door(page, alice, 'total');
    // Thirty minutes old: fresh under the default hour, stale under a ten-minute interval.
    await (await getDb()).query("UPDATE live_query_results SET computed_at = now() - interval '30 minutes' WHERE dataset_id = $1", [id]);
    await door(page, alice, 'total');
    await settleQueryRefreshes();
    expect(runs('m-interval')).toBe(1);
    overrideConfig({}, { DATASETS__ALLOW_PRIVATE_NETWORK: '1', DATASETS__LIVE_REFRESH_SECONDS: '600' });
    await door(page, alice, 'total');
    await settleQueryRefreshes();
    expect(runs('m-interval')).toBe(2);
    for (const value of ['0', '86401', '1.5', 'soon']) {
      overrideConfig({}, { DATASETS__LIVE_REFRESH_SECONDS: value });
      expect(() => validateDeploymentConfiguration(), value).toThrow('DATASETS__LIVE_REFRESH_SECONDS');
    }
  } finally { overrideConfig({}, { DATASETS__LIVE_REFRESH_SECONDS: undefined }); }
});

it('keeps at most 200 rows per dataset, dropping that dataset\'s oldest when a new read goes over', async () => {
  const { alice, id, page } = await shop('m-cap');
  const other = (await publish(alice, { connection: config(), title: 'Other' })).body.id;
  const db = await getDb();
  // 200 earlier reads of this dataset, `old-0` the oldest, and 5 of another dataset older still.
  await db.query(`INSERT INTO live_query_results (dataset_id, query_key, result, computed_at)
    SELECT $1, 'old-' || n, '{"columns":[],"rows":[]}'::jsonb, now() - (300 - n) * interval '1 minute' FROM generate_series(0, 199) n`, [id]);
  await db.query(`INSERT INTO live_query_results (dataset_id, query_key, result, computed_at)
    SELECT $1, 'other-' || n, '{"columns":[],"rows":[]}'::jsonb, now() - interval '1 day' FROM generate_series(0, 4) n`, [other]);
  expect((await door(page, alice, 'total')).body.source.kind).toBe('live');
  const keys = (await cachedRows(id)).map((row) => row.query_key);
  expect(keys).toHaveLength(200);
  expect(keys).not.toContain('old-0');
  expect(keys).toContain('old-1');
  expect(keys.filter((key) => !key.startsWith('old-'))).toHaveLength(1);
  expect(await cachedRows(other)).toHaveLength(5);
  // A read answered from its kept row writes nothing, so it drops nothing.
  expect((await door(page, alice, 'total')).body.source.kind).toBe('cached');
  expect((await cachedRows(id)).map((row) => row.query_key)).toContain('old-1');
});
