/**
 * `collab.value` against the real page SQL door and the real document event stream: the page module
 * (lib/html-runtime/collab-value) over the `sql` tag, each reader's requests sent to POST /api/artifacts/<page>/sql
 * under its own sign-in, and every reader's invalidations read from its own GET /a/<page>/events, as the app frame
 * relays them. The binding to elements is ./collab-value.ui.test.ts.
 */
import { beforeEach, expect, it } from 'vitest';
import type { SqlWriteAccess } from '@artifactbin/contracts/sql';
import { POST as sqlPost } from '@/app/api/artifacts/[id]/sql/route';
import { GET as eventsGet } from '@/app/a/[id]/events/route';
import { createSql } from '../apollo/sql';
import { createValueCells, type CollabValue, type CollabValueError, type ValuePort } from '../collab-value';
import { storePolicy } from '@/__tests__/artifact-fixtures';
import { request, setSession, useAppHarness } from '@/__tests__/harness';
import { params, person, publish, stored, type Person } from '@/__tests__/page-sql-door-fixture';

useAppHarness();
beforeEach(() => setSession(null));

const ROWS = { schema: 'public', name: 'rows' };
/** Signed-in readers may tick and score any task; a viewer share reads only. */
const POLICY = { version: 3, tables: [{
  table: ROWS,
  select_permissions: [
    { role: 'viewer', permission: { columns: '*', filter: {} } },
    { role: 'signed_in', permission: { columns: '*', filter: {} } },
    { role: 'anonymous', permission: { columns: '*', filter: {} } },
  ],
  update_permissions: [{ role: 'signed_in', permission: { columns: ['done', 'points'], filter: {}, check: {} } }],
}] };

async function page() {
  const owner = await person('cv_owner'), ada = await person('cv_ada'), bo = await person('cv_bo'), viewer = await person('cv_viewer');
  const dataset = await publish(owner, { dataset: [{ title: 'Write', done: false, points: 3 }, { title: 'Ship', done: true, points: 5 }], title: 'Tasks' });
  await storePolicy(dataset.body.id, POLICY);
  const { seedShares } = await import('@/__tests__/rows');
  const { getDb } = await import('@/lib/platform');
  await seedShares(await getDb(), { artifact_id: dataset.body.id, user_id: viewer.userId, email: viewer.email, role: 'viewer' });
  const html = await publish(owner, { html: `<html><head><link rel="af-dataset" data-af-name="tasks" href="ref:${dataset.body.id}"></head><body>Tasks</body></html>` });
  expect(html.status, JSON.stringify(html.body)).toBe(201);
  const id = html.body.id;
  const read = await sqlPost(request(`/api/artifacts/${id}/sql`, { method: 'POST', json: { sql: 'select _id from tasks order by title desc', params: {}, revision: '1' }, token: owner.token }), params(id));
  const [write, ship] = ((await read.json()) as { rows: { _id: string }[] }).rows.map((row) => row._id);
  return { id, dataset: dataset.body.id, ada, bo, viewer, write: write!, ship: ship! };
}

const opened: Array<() => void> = [];
const live: CollabValue[] = [];
beforeEach(() => { for (const close of opened.splice(0)) close(); for (const value of live.splice(0)) value.destroy(); });

/** One reader's page: its `sql` and edit hints through the real door, its invalidations from its own event stream. */
async function reader(pageId: string, who: Person, options: { hints?: (real: SqlWriteAccess) => SqlWriteAccess } = {}) {
  const door = async (json: Record<string, unknown>, key?: string) => (await sqlPost(request(`/api/artifacts/${pageId}/sql`, { method: 'POST', json: { revision: '1', ...json }, token: who.token, ...(key ? { headers: { 'Idempotency-Key': key } } : {}) }), params(pageId))).json();
  const sql = createSql({ run: ({ sql: text, params: values, idempotencyKey }) => door({ sql: text, params: values }, idempotencyKey) as never, subscribe: () => () => {} });
  const listeners = new Set<(names: readonly string[], reason?: string) => void>();
  const response = await eventsGet(request(`/a/${pageId}/events`, { token: who.token }), params(pageId));
  expect(response.status).toBe(200);
  // Read every frame as it comes (no read budget, so no chunk is ever dropped) and hand `data` frames on.
  const body = response.body!.getReader();
  opened.push(() => void body.cancel().catch(() => {}));
  void (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    for (let chunk = await body.read(); !chunk.done; chunk = await body.read()) {
      buffer += decoder.decode(chunk.value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        if (!/^event: data$/m.test(block)) continue;
        const data = JSON.parse(/^data: (.*)$/m.exec(block)![1]!) as { datasets: string[] };
        for (const listener of [...listeners]) listener(data.datasets, 'data');
      }
    }
  })().catch(() => {});
  const port: ValuePort = {
    sql,
    writeAccess: async (link, hint) => {
      const real = ((await door({ params: {}, writeAccess: { ...hint, link } })) as { writeAccess: SqlWriteAccess }).writeAccess;
      return options.hints ? options.hints(real) : real;
    },
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    readOnly: null,
  };
  const cells = createValueCells(Promise.resolve(port));
  return (rowId: string, column: string) => { const value = cells.cell('tasks', rowId, column); live.push(value); return value; };
}

async function until(test: () => boolean, what: string, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const rowOf = async (dataset: string, title: string) => (await stored(dataset)).find((row) => row.title === title)!;

it('two readers on one cell see each other\'s change without reload, typed, through the door and the event stream', async () => {
  const f = await page();
  const ada = await reader(f.id, f.ada), bo = await reader(f.id, f.bo);
  const mine = ada(f.write, 'done'), theirs = bo(f.write, 'done'), points = bo(f.write, 'points');
  await until(() => mine.status === 'synced' && theirs.status === 'synced' && points.status === 'synced', 'both readers to load');
  expect([mine.value, theirs.value, points.value]).toEqual([false, false, 3]);
  expect(await mine.set(true)).toBe(true);
  expect((await rowOf(f.dataset, 'Write')).done).toBe(true);
  await until(() => theirs.value === true, 'the other reader to see the tick');
  expect(theirs.value).toBe(true);
  expect(await ada(f.write, 'points').set(8)).toBe(true);
  await until(() => points.value === 8, 'the other reader to see the number');
  expect((await rowOf(f.dataset, 'Write')).points).toBe(8);
});

it('a reader without the update rule is read-only, and a write it sends anyway is refused, reverted and reported', async () => {
  const f = await page();
  const viewer = await reader(f.id, f.viewer);
  const done = viewer(f.ship, 'done');
  await until(() => done.value !== undefined && done.status !== 'offline', 'the viewer to load');
  expect([done.status, done.value]).toEqual(['readonly', true]);
  expect(await done.set(false)).toBe(false);
  // A hint that says yes (stale, or forged by the page) changes nothing: the door decides, and the cell reverts.
  const forged = await reader(f.id, f.viewer, { hints: (real) => ({ ...real, rows: real.rows.map(() => ({ update: 'allowed', delete: false })) }) });
  const sneaky = forged(f.ship, 'done');
  await until(() => sneaky.status === 'synced', 'the forged reader to load');
  const errors: CollabValueError[] = [];
  sneaky.on('error', (error) => errors.push(error));
  expect(await sneaky.set(false)).toBe(false);
  expect([sneaky.value, sneaky.status]).toEqual([true, 'synced']);
  expect(errors).toEqual([expect.objectContaining({ reason: 'access', unsaved: false })]);
  expect((await rowOf(f.dataset, 'Ship')).done).toBe(true);
});

it('concurrent writes from two readers end with one value everywhere', async () => {
  const f = await page();
  const ada = await reader(f.id, f.ada), bo = await reader(f.id, f.bo);
  const a = ada(f.ship, 'points'), b = bo(f.ship, 'points');
  await until(() => a.status === 'synced' && b.status === 'synced', 'both readers to load');
  await Promise.all([a.set(1), b.set(9), a.set(4)]);
  const final = (await rowOf(f.dataset, 'Ship')).points;
  await until(() => a.value === final && b.value === final && a.status === 'synced' && b.status === 'synced', `both readers to settle on ${final}`);
  expect([a.value, b.value]).toEqual([final, final]);
});
