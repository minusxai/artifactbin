/**
 * A STORED DATASET OF SEVERAL TABLES (a catalog, such as a shared chat's `entries` and `turns`) has no rows of its own:
 * its page previews each table, the first rows of each as the reader's role sees them, and the first table's rows are
 * the page's row preview, so a reader never sees "no rows" for a dataset that has them.
 */
import { expect, it } from 'vitest';
import { useAppHarness, request, mintAccountToken, params } from './harness';
import { createUser } from '@/lib/accounts/testing';
import { POST as publish } from '@/app/api/artifacts/route';
import { GET as pageRoute } from '@/app/api/page/artifact/[id]/route';

useAppHarness();

it('previews every table of a multi-table stored dataset, capped per table', async () => {
  const owner = await createUser({ email: 'mxmx_test_dataset_page_tables@example.com' });
  const token = await mintAccountToken('tables', owner.id);
  const entries = Array.from({ length: 60 }, (_, seq) => ({ seq, kind: 'message' }));
  const created = await publish(request('/api/artifacts', { method: 'POST', token: token.token, json: { visibility: 'unlisted', dataset: { kind: 'stored', defaultSchema: 'public', tables: [
    { schema: 'public', name: 'entries', rows: entries }, { schema: 'public', name: 'turns', rows: [{ turn: 1, status: 'done' }] },
  ] } } }));
  const { id } = await created.json() as { id: string };
  expect(created.status).toBe(201);
  const res = await pageRoute(request(`/api/page/artifact/${id}`), params(id));
  expect(res.status).toBe(200);
  const { surface } = await res.json() as { surface: Record<string, any> };
  expect(surface.dataTables.map((table: { name: string }) => table.name)).toEqual(['entries', 'turns']);
  expect(surface.dataTables[0]).toMatchObject({ truncated: true, columns: [{ name: 'seq' }, { name: 'kind' }] });
  expect(surface.dataTables[0].rows).toHaveLength(50);
  expect(surface.dataTables[1].rows).toEqual([{ turn: 1, status: 'done' }]);
  expect(JSON.parse(surface.dataPreview)).toHaveLength(50);
  expect(surface.columns.map((column: { name: string }) => column.name)).toEqual(['seq', 'kind']);
});
