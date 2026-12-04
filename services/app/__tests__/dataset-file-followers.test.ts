/**
 * DATASET FILES FOLLOW THEIR DATASET (lib/document-data/dataset-files, lib/artifact-access leader): an upload by
 * someone the dataset's rules let insert is stored as a `dataset_images` row (its `dfile:` id, unchanged) AND a private
 * file artifact following the dataset, stored under the dataset's owner with the uploader as its creator. Neither
 * account quota moves (dataset uploads stay outside them, as before); the per-dataset caps stay the only limit. The
 * file reads exactly as the dataset does, goes to the trash with it, and the operator migration gives every older row
 * its follower without rewriting a single `dfile:` reference.
 */
import { identityForUser } from '@/lib/accounts';
import { createUser } from '@/lib/accounts/testing';
import { mintAccountToken as mintToken, params, setDatasetPolicy, request, useAppHarness } from '@/__tests__/harness';
import { artifactQuotaExceeded, canReadArtifact, changeMembership, getArtifactById, updateSharingFor } from '@/lib/artifacts';
import { assetBytesForToken, setArtifactQuotaForTests } from '@/lib/artifacts/testing';
import { postArtifact } from '@/__tests__/artifact-fixtures';
import { POST as uploadFile } from '@/app/api/artifacts/[id]/datasets/[datasetId]/files/route';
import { GET as readFile } from '@/app/a/[id]/datasets/[datasetId]/files/[fileId]/route';
import { getDb, generateInternalId } from '@/lib/platform';
import { objectStore } from '@/lib/object-store';
import { restoreArtifactFor, trashArtifactFor } from '@/lib/workspace';
import { migrateDatasetFile } from '@/lib/document-data';
import { expect, it } from 'vitest';

useAppHarness();
const sql = async <T = Record<string, unknown>>(text: string, values: unknown[] = []) => (await (await getDb()).query<T>(text, values)).rows;
const ROWS = { schema: 'public', name: 'rows' };
const READ_ALL = { columns: '*', filter: {}, allow_aggregations: true };
const viewerInsert = () => ({ version: 3, tables: [{ table: ROWS, select_permissions: [{ role: 'viewer', permission: READ_ALL }], insert_permissions: [{ role: 'viewer', permission: { columns: '*', check: {} } }] }] });

/** An owner's private dataset, a public page declaring it, and a reporter shared as viewer who may insert. */
async function world() {
  const owner = await createUser({ email: 'mxmx_test_dsf_owner@example.test' }), reporter = await createUser({ email: 'mxmx_test_dsf_reporter@example.test' });
  const token = await mintToken('dsf-owner', owner.id), reporterToken = await mintToken('dsf-reporter', reporter.id);
  const ownerActor = identityForUser(owner.id, token.id);
  const make = async (body: Record<string, unknown>) => { const response = await postArtifact(token.token, body); expect(response.status, await response.clone().text()).toBe(201); return response.json(); };
  const dataset = await make({ dataset: [{ message: 'initial' }], visibility: 'private', access: 'readwrite' });
  const document = await make({ visibility: 'public', html: `<!doctype html><html><head><link rel="af-dataset" data-af-name="feedback" href="ref:${dataset.id}"></head><body><p>Feedback</p></body></html>` });
  await updateSharingFor(ownerActor, dataset.id, { shares: [{ email: reporter.email!, role: 'viewer' }] });
  await setDatasetPolicy(ownerActor, dataset.id, viewerInsert(), 0);
  await changeMembership(identityForUser(reporter.id, null), document.id, { action: 'join' });
  await changeMembership(ownerActor, document.id, { action: 'approve', userId: reporter.id });
  const filePost = (filename = 'note.txt', body = 'hello', key = 'follower-upload-123') => uploadFile(request(`/api/artifacts/${document.id}/datasets/${dataset.id}/files`, { method: 'POST', token: reporterToken.token, headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(filename), 'X-Edit-Id': document.edit_id, 'Idempotency-Key': key }, body }), params({ id: document.id, datasetId: dataset.id }));
  const fileGet = (fileId: string, token = reporterToken.token) => readFile(request(`/a/${document.id}/datasets/${dataset.id}/files/${fileId}`, { token }), params({ id: document.id, datasetId: dataset.id, fileId }));
  return { owner, reporter, token, ownerActor, dataset, document, filePost, fileGet };
}
const count = async (tokenId: string) => (await sql<{ n: number }>('SELECT count(*)::int AS n FROM artifacts WHERE token_id=$1', [tokenId]))[0]!.n;

it('an upload is also a private follower of the dataset, under its owner, the uploader its creator, outside both quotas', async () => {
  const { owner, reporter, token, dataset, filePost, fileGet } = await world();
  const bytesBefore = await assetBytesForToken(token.id), rowsBefore = await count(token.id);
  // The cap sits exactly at the owner token's rows plus one: one more counted row would exceed it.
  setArtifactQuotaForTests(rowsBefore + 1);
  try {
    const created = await filePost();
    expect(created.status, await created.clone().text()).toBe(201);
    const { ref } = await created.json() as { ref: string };
    const imageId = ref.slice('dfile:'.length);
    const [mapped] = await sql<{ artifact_id: string | null }>('SELECT artifact_id FROM dataset_images WHERE id=$1', [imageId]);
    expect(mapped!.artifact_id).toBeTruthy();
    const file = (await getArtifactById(mapped!.artifact_id!))!;
    expect(file).toMatchObject({ leader_id: dataset.id, visibility: 'private', user_id: owner.id, creator_user_id: reporter.id, format: 'file' });
    expect(file.meta).toMatchObject({ bytes: 5, contentType: 'text/plain', filename: 'note.txt' });
    expect(typeof file.meta.objectKey).toBe('string');
    // Neither quota moved, though the follower is stored under the owner's token and account.
    expect(await assetBytesForToken(token.id)).toBe(bytesBefore);
    expect(await artifactQuotaExceeded(token.id)).toBe(false);
    // The dfile: reference still resolves, by its old id.
    const read = await fileGet(imageId);
    expect(read.status).toBe(200);
    expect(await read.text()).toBe('hello');
  } finally { setArtifactQuotaForTests(null); }
});

it('reads exactly as the dataset does, and goes to the trash and back with it', async () => {
  const { reporter, ownerActor, dataset, filePost } = await world();
  const stranger = await createUser({ email: 'mxmx_test_dsf_stranger@example.test' });
  const { ref } = await (await filePost()).json() as { ref: string };
  const [mapped] = await sql<{ artifact_id: string }>('SELECT artifact_id FROM dataset_images WHERE id=$1', [ref.slice(6)]);
  const file = (await getArtifactById(mapped!.artifact_id))!;
  expect(await canReadArtifact(file, identityForUser(reporter.id, null))).toBe(true);
  expect(await canReadArtifact(file, ownerActor)).toBe(true);
  expect(await canReadArtifact(file, identityForUser(stranger.id, null))).toBe(false);
  // The reporter's share gone: the dataset reads to them no more, and nor does its file.
  await updateSharingFor(ownerActor, dataset.id, { shares: [] });
  expect(await canReadArtifact((await getArtifactById(file.id))!, identityForUser(reporter.id, null))).toBe(false);
  await trashArtifactFor(ownerActor, dataset.id);
  expect(await getArtifactById(file.id)).toBeNull();
  await restoreArtifactFor(ownerActor, dataset.id);
  expect((await getArtifactById(file.id))?.leader_id).toBe(dataset.id);
});

it('the migration gives an older row its follower: dry run changes nothing, apply maps it once, dfile: resolves throughout', async () => {
  const { owner, reporter, token, dataset, document, fileGet } = await world();
  // An older upload: bytes stored, a dataset_images row, no follower (artifact_id NULL).
  const objectKey = 'file/' + 'a'.repeat(64);
  await objectStore().put(objectKey, Buffer.from('legacy bytes'), 'text/plain');
  const imageId = generateInternalId();
  await sql('INSERT INTO dataset_images (id,dataset_id,document_id,actor_id,operation_key,sha256,meta) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
    [imageId, dataset.id, document.id, reporter.id, 'legacy-operation-1', 'a'.repeat(64), JSON.stringify({ objectKey, bytes: 12, contentType: 'text/plain', format: 'file', filename: 'legacy.txt', sha256: 'a'.repeat(64) })]);
  expect((await fileGet(imageId)).status).toBe(200);
  const bytesBefore = await assetBytesForToken(token.id), rowsBefore = await count(token.id);
  expect(await migrateDatasetFile(imageId, { apply: false })).toBe('would_migrate');
  expect((await sql('SELECT artifact_id FROM dataset_images WHERE id=$1', [imageId]))[0]).toEqual({ artifact_id: null });
  expect(await sql('SELECT 1 FROM dataset_file_migrations WHERE image_id=$1', [imageId])).toEqual([]);
  expect(await migrateDatasetFile(imageId, { apply: true })).toBe('migrated');
  const [mapped] = await sql<{ artifact_id: string }>('SELECT artifact_id FROM dataset_images WHERE id=$1', [imageId]);
  const file = (await getArtifactById(mapped!.artifact_id))!;
  expect(file).toMatchObject({ leader_id: dataset.id, visibility: 'private', user_id: owner.id, creator_user_id: reporter.id, format: 'file' });
  expect(file.meta).toMatchObject({ objectKey, bytes: 12, filename: 'legacy.txt' });
  expect(await sql('SELECT image_id, artifact_id FROM dataset_file_migrations WHERE image_id=$1', [imageId])).toEqual([{ image_id: imageId, artifact_id: file.id }]);
  expect(await migrateDatasetFile(imageId, { apply: true })).toBe('already_migrated');
  expect(await count(token.id)).toBe(rowsBefore + 1);
  expect(await assetBytesForToken(token.id)).toBe(bytesBefore);
  const read = await fileGet(imageId);
  expect(read.status).toBe(200);
  expect(await read.text()).toBe('legacy bytes');
  expect(await migrateDatasetFile(generateInternalId(), { apply: true })).toBe('not_found');
});

it('the migration keeps a bare token uploader in metadata, and skips a dataset in the trash', async () => {
  const { token, ownerActor, dataset, document } = await world();
  const insert = async (actor: string, key: string) => {
    const id = generateInternalId();
    await sql('INSERT INTO dataset_images (id,dataset_id,document_id,actor_id,operation_key,sha256,meta) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
      [id, dataset.id, document.id, actor, key, 'b'.repeat(64), JSON.stringify({ objectKey: 'image/' + 'b'.repeat(64), bytes: 3, contentType: 'image/png' })]);
    return id;
  };
  const byToken = await insert(token.id, 'token-operation-1');
  expect(await migrateDatasetFile(byToken, { apply: true })).toBe('migrated');
  const [mapped] = await sql<{ artifact_id: string }>('SELECT artifact_id FROM dataset_images WHERE id=$1', [byToken]);
  const file = (await getArtifactById(mapped!.artifact_id))!;
  expect(file.format).toBe('image');
  expect(file.creator_user_id).toBeNull();
  expect(file.meta.uploaderTokenId).toBe(token.id);
  const later = await insert(token.id, 'token-operation-2');
  await trashArtifactFor(ownerActor, dataset.id);
  expect(await migrateDatasetFile(later, { apply: true })).toBe('skipped_dataset_unavailable');
  expect((await sql('SELECT artifact_id FROM dataset_images WHERE id=$1', [later]))[0]).toEqual({ artifact_id: null });
});
