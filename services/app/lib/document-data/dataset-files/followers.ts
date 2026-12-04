/**
 * A DATASET'S FILES AS ITS FOLLOWERS (lib/artifact-access leader): every file a page's reader uploads into a stored
 * dataset is a `dataset_images` row (its `dfile:`/`dimg:` id, which page rows store and the file doors serve by) AND a
 * file artifact that FOLLOWS the dataset, created in the same transaction through the creation seam
 * (lib/artifacts `createArtifact` with a leader): private by its own settings, stored under the dataset's owner, the
 * uploader its creator (a bare token uploader, which has no person, is kept as `meta.uploaderTokenId`). Its bytes are
 * the row's own object key: nothing is put again. Its access is the dataset's; the account quotas skip it (lib/artifacts
 * `COUNTED_ARTIFACT_SQL`), so uploads stay inside the per-dataset caps alone, as before.
 *
 * Rows stored before this existed get their follower from the operator migration (`migrateDatasetFile`,
 * services/app/scripts/migrate-dataset-files.ts): dry run by default, one row per transaction, a ledger row each.
 */
import type { Queryable } from '@/lib/platform';
import type { ArtifactFormat } from '@artifactbin/contracts/artifact-format';
import { createArtifact } from '@/lib/artifacts';
import { getDb } from '@/lib/platform';

interface Uploader { userId: string | null; tokenId: string | null }

/** The follower of `datasetId` holding upload `imageId`'s bytes; maps the upload to it. Inside the upload's transaction. */
export async function createDatasetFileFollower(tx: Queryable, uploader: Uploader, datasetId: string, imageId: string, meta: Record<string, unknown>): Promise<string> {
  const format: ArtifactFormat = meta.format === 'pdf' || meta.format === 'file' ? meta.format : 'image';
  const row = await createArtifact(uploader.tokenId, uploader.userId, {
    format, source: null, title: typeof meta.filename === 'string' ? meta.filename : null,
    meta: { ...meta, ...(uploader.userId ? {} : { uploaderTokenId: uploader.tokenId }) },
  }, { tx, leader: { id: datasetId, may: 'door' } });
  await tx.query('UPDATE dataset_images SET artifact_id=$2 WHERE id=$1', [imageId, row.id]);
  return row.id;
}

/** What one row's migration did (or, dry, would do). */
export type DatasetFileMigration = 'not_found' | 'already_migrated' | 'skipped_dataset_unavailable' | 'would_migrate' | 'migrated';

/**
 * Give the older upload `imageId` its follower, once: idempotent on `artifact_id IS NULL`. A dataset in the trash (or
 * gone) is skipped, its row left as it was: the doors refuse it already, and restoring it makes it migratable.
 */
export async function migrateDatasetFile(imageId: string, { apply }: { apply: boolean }): Promise<DatasetFileMigration> {
  return (await getDb()).transaction(async (tx) => {
    const row = (await tx.query<{ id: string; dataset_id: string; actor_id: string; meta: Record<string, unknown>; artifact_id: string | null }>(
      'SELECT id, dataset_id, actor_id, meta, artifact_id FROM dataset_images WHERE id=$1 FOR UPDATE', [imageId])).rows[0];
    if (!row) return 'not_found';
    if (row.artifact_id) return 'already_migrated';
    if (!(await tx.query("SELECT 1 FROM artifacts WHERE id=$1 AND format='dataset' AND deleted_at IS NULL", [row.dataset_id])).rows.length) return 'skipped_dataset_unavailable';
    if (!apply) return 'would_migrate';
    // The uploader: a person's id, else the token that uploaded (the upload door records `userId ?? tokenId`).
    const person = (await tx.query('SELECT 1 FROM users WHERE id=$1', [row.actor_id])).rows.length > 0;
    const artifactId = await createDatasetFileFollower(tx, person ? { userId: row.actor_id, tokenId: null } : { userId: null, tokenId: row.actor_id }, row.dataset_id, row.id, row.meta);
    await tx.query('INSERT INTO dataset_file_migrations (image_id, artifact_id, dataset_id) VALUES ($1, $2, $3)', [row.id, artifactId, row.dataset_id]);
    return 'migrated';
  });
}
