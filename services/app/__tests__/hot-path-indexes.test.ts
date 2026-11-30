/**
 * THE FOUR HOT-PATH INDEXES, proven on the planner (lib/platform/schema): each query the app really issues is
 * EXPLAINed on a database big enough that a scan is the wrong answer, and must choose the index declared for it.
 * No enable_seqscan override: the planner picks these on its own once the tables are real-sized. Identity's tables
 * are planned through the read views the app queries (thin views inline into the plan).
 */
import { expect, it } from 'vitest';
import { useAppHarness } from './harness';
import { getDb, TITLE_SLUG_SQL } from '@/lib/platform';
import { LIVE_ARTIFACT_SQL } from '@/lib/artifact-access';

useAppHarness();

async function plan(sql: string, params: unknown[]): Promise<string> {
  const db = await getDb();
  const rows = (await db.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`, params)).rows;
  return rows.map((row) => row['QUERY PLAN']).join('\n');
}

async function seed() {
  const db = await getDb();
  await db.query(`INSERT INTO artifacts (id, token_id, user_id, group_id, format, updated_at, deleted_at)
    SELECT 'a' || n, 'tok', CASE WHEN n % 5 = 0 THEN 'user' || (n % 40) END, CASE WHEN n % 5 <> 0 THEN 'group' || (n % 60) END,
           'markup', now() - (n || ' minutes')::interval, CASE WHEN n % 11 = 0 THEN now() END
    FROM generate_series(1, 12000) n`);
  await db.query(`INSERT INTO artifact_shares (artifact_id, email, role, user_id)
    SELECT 'a' || n, 'person' || (n % 300) || '@example.com', 'viewer', CASE WHEN n % 4 = 0 THEN 'user' || (n % 200) END
    FROM generate_series(1, 6000) n`);
  await db.query(`INSERT INTO groups (id, handle, name, created_by) SELECT 'group' || n, 'g' || n, 'G' || n, 'user1' FROM generate_series(1, 60) n`);
  await db.query(`INSERT INTO group_invitations (id, group_id, email, role, invited_by)
    SELECT 'gin_' || n, 'group' || (n % 60 + 1), 'invitee' || n || '@example.com', 'viewer', 'user1' FROM generate_series(1, 3000) n`);
  // Identity's base tables sit behind the read views of the same names (the app's reads plan through them).
  for (const table of ['artifacts', 'artifact_shares', 'auth.groups', 'auth.group_invitations']) await db.query(`ANALYZE ${table}`);
}

it('chooses each new index for the query that motivated it', async () => {
  await seed();
  // The group workspace listing (lib/workspace/inventory workspaceDocumentsFor).
  const inventory = await plan(`SELECT id, title, format, version, visibility, ancestor_ids, updated_at FROM artifacts
    WHERE group_id = $1 AND ${LIVE_ARTIFACT_SQL} AND format IN ('markup', 'folder') ORDER BY updated_at DESC, id DESC LIMIT 1000`, ['group7']);
  expect(inventory).toContain('idx_artifacts_group_updated');
  expect(inventory).not.toMatch(/Seq Scan on artifacts/);

  // "Shared with me" (lib/workspace/listings listSharedWithEmail): the address, whether or not it is resolved yet.
  const shared = await plan(`SELECT a.id, s.role FROM artifacts a JOIN artifact_shares s ON s.artifact_id = a.id
    WHERE s.email = $1 AND a.${LIVE_ARTIFACT_SQL} ORDER BY a.updated_at DESC LIMIT 200`, ['person7@example.com']);
  expect(shared).toContain('idx_artifact_shares_email');

  // What an account was shared by its resolved id.
  expect(await plan('SELECT artifact_id, role FROM artifact_shares WHERE user_id = $1', ['user8'])).toContain('idx_artifact_shares_user');

  // Pending invitations of a verified address (lib/groups acceptGroupInvitations).
  const invitations = await plan(`SELECT i.id, i.group_id, i.role FROM group_invitations i JOIN groups g ON g.id = i.group_id
    WHERE i.email = $1 AND g.deleted_at IS NULL ORDER BY i.group_id`, ['invitee42@example.com']);
  expect(invitations).toContain('idx_group_invitations_by_email');
  expect(invitations).not.toMatch(/Seq Scan on group_invitations/);
});

it('chooses the launch indexes', async () => {
  const db = await getDb();
  await seed();
  await db.query(`INSERT INTO auth.tokens (id, token_hash, user_id, deleted_at)
    SELECT 'tok' || n, 'hash' || n, 'user' || (n % 2000), CASE WHEN n % 9 = 0 THEN now() END FROM generate_series(1, 12000) n`);
  await db.query(`INSERT INTO member_notifications (id, artifact_id, user_id, recipient_id, sender_id, kind, source)
    SELECT 'mn' || n, 'a' || (n % 3000), 'user' || (n % 400), 'user' || (n % 400), 'user1', 'reply', 'comment:t' || (n % 4000)
    FROM generate_series(1, 12000) n`);
  await db.query(`INSERT INTO event_outbox (id, envelope, created_at)
    SELECT 'ev' || n, '{}'::jsonb, now() - (n || ' seconds')::interval FROM generate_series(1, 12000) n`);
  for (const table of ['auth.tokens', 'member_notifications', 'event_outbox']) await db.query(`ANALYZE ${table}`);

  // An account's live tokens (lib/accounts/tokens).
  expect(await plan('SELECT id FROM tokens WHERE user_id = $1 AND deleted_at IS NULL', ['user8'])).toContain('idx_tokens_live_account');
  // An account's own documents (lib/workspace/listings).
  expect(await plan(`SELECT id FROM artifacts WHERE group_id IS NULL AND user_id = $1 AND ${LIVE_ARTIFACT_SQL} ORDER BY updated_at DESC LIMIT 200`, ['user5']))
    .toContain('idx_artifacts_user_updated');
  // A title-slug address (lib/artifacts/slug-address): an owner's pages carrying one slug, earliest first.
  expect(await plan(`SELECT id FROM artifacts WHERE user_id = $1 AND group_id IS NULL AND deleted_at IS NULL AND title IS NOT NULL AND ${TITLE_SLUG_SQL} = $2 ORDER BY created_at, id LIMIT 20`, ['user5', 'notes']))
    .toContain('idx_artifacts_user_slug');
  expect(await plan(`SELECT id FROM artifacts WHERE group_id = $1 AND group_id IS NOT NULL AND deleted_at IS NULL AND title IS NOT NULL AND ${TITLE_SLUG_SQL} = $2 ORDER BY created_at, id LIMIT 20`, ['group7', 'notes']))
    .toContain('idx_artifacts_group_slug');
  // An owner host's root page (lib/user-pages homePageId): the earliest page titled "index".
  expect(await plan(`SELECT id, visibility, format FROM artifacts WHERE user_id = $1 AND group_id IS NULL AND deleted_at IS NULL AND title IS NOT NULL AND ${TITLE_SLUG_SQL} = 'index' ORDER BY created_at, id LIMIT 1`, ['user5']))
    .toContain('idx_artifacts_user_slug');
  expect(await plan(`SELECT id, visibility, format FROM artifacts WHERE group_id = $1 AND group_id IS NOT NULL AND deleted_at IS NULL AND title IS NOT NULL AND ${TITLE_SLUG_SQL} = 'index' ORDER BY created_at, id LIMIT 1`, ['group7']))
    .toContain('idx_artifacts_group_slug');
  // A thread's notifications (lib/notifications/write).
  expect(await plan('SELECT id, recipient_id, revision FROM member_notifications WHERE artifact_id = $1 AND source = $2', ['a7', 'comment:t7']))
    .toContain('idx_member_notifications_source');
  // The outbox drain (lib/platform/event-outbox).
  expect(await plan('SELECT id, envelope FROM event_outbox ORDER BY created_at, id LIMIT 50', [])).toContain('idx_event_outbox_created');
});

it('keeps a dataset\'s kept reads under their cap through the primary key, never a scan', async () => {
  const db = await getDb();
  await db.query(`INSERT INTO live_query_results (dataset_id, query_key, result, computed_at)
    SELECT 'ds' || (n % 600), 'q' || n, '{}'::jsonb, now() - (n || ' seconds')::interval FROM generate_series(1, 12000) n`);
  await db.query('ANALYZE live_query_results');
  // The eviction half of the statement that keeps a new read (lib/query-results keptRead).
  const evict = await plan(`DELETE FROM live_query_results WHERE dataset_id = $1 AND query_key IN (
    SELECT query_key FROM live_query_results WHERE dataset_id = $1 AND query_key <> $2
    ORDER BY computed_at DESC, query_key OFFSET 199)`, ['ds7', 'q7']);
  expect(evict).toContain('live_query_results_pkey');
  expect(evict).not.toMatch(/Seq Scan on live_query_results/);
});
