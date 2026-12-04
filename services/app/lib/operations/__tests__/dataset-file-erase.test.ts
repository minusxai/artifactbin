/**
 * ERASING A TEST USER erases its datasets' files whole: every `dataset_images` row (by its dataset, migrated or not)
 * and every file artifact following the dataset (lib/artifact-access leader), whoever uploaded it.
 */
import { expect, it } from 'vitest';
import { useAppHarness, mintAccountToken as mintToken } from '@/__tests__/harness';
import { createTestUser, identityForUser } from '@/lib/accounts';
import { createUser } from '@/lib/accounts/testing';
import { createArtifact } from '@/lib/artifacts';
import { getDb, generateInternalId } from '@/lib/platform';
import { migrateDatasetFile } from '@/lib/document-data';
import { eraseTestUser } from '../testuser-erase';

useAppHarness();
const sql = async <T = Record<string, unknown>>(text: string, values: unknown[] = []) => (await (await getDb()).query<T>(text, values)).rows;

it('erases the dataset files of an erased test user\'s dataset: rows and their followers', async () => {
  const acct = await createUser({ email: 'mxmx_test_dsf_erase@example.com' });
  const token = await mintToken('acct', acct.id);
  const minted = await createTestUser(identityForUser(acct.id, token.id));
  if (!minted.ok) throw new Error(minted.error);
  const dataset = await createArtifact(minted.tokenId, minted.userId, { format: 'dataset', source: null, meta: {}, title: 'Data', access: 'readwrite' });
  const page = await createArtifact(minted.tokenId, minted.userId, { format: 'html', source: '<p>p</p>', meta: {} });
  const rows = [generateInternalId(), generateInternalId()];
  for (const [index, id] of rows.entries()) await sql('INSERT INTO dataset_images (id,dataset_id,document_id,actor_id,operation_key,sha256,meta) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
    [id, dataset.id, page.id, acct.id, `erase-operation-${index}`, 'c'.repeat(64), JSON.stringify({ objectKey: 'image/' + 'c'.repeat(64), bytes: 3, contentType: 'image/png' })]);
  expect(await migrateDatasetFile(rows[0]!, { apply: true })).toBe('migrated');
  const [{ artifact_id: follower }] = await sql<{ artifact_id: string }>('SELECT artifact_id FROM dataset_images WHERE id=$1', [rows[0]]) as [{ artifact_id: string }];
  expect((await eraseTestUser(minted.userId)).erased).toBe(true);
  expect(await sql('SELECT id FROM dataset_images WHERE id = ANY($1::text[])', [rows])).toEqual([]);
  expect(await sql('SELECT id FROM artifacts WHERE id = ANY($1::text[])', [[follower, dataset.id, page.id]])).toEqual([]);
});
