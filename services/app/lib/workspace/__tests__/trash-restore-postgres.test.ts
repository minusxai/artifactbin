/**
 * RESTORE MATCHES THE DELETION'S STAMP IN SQL, on a real PostgreSQL 17 (a disposable `postgres:17-alpine`): its
 * `timestamptz` keeps microseconds, which a JavaScript Date (milliseconds) drops, so a stamp read into the app and sent
 * back would match no row the delete took: a leader would come back without its followers, a folder without its
 * contents. PGLite's stamps can hide that, so this runs where they cannot. Runs in the `integration-databases` project;
 * skipped without the image, except in CI, which provides it (test-support/docker).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import * as platform from '@/lib/platform';
import { PostgresDb } from '@/lib/platform/db';
import { SCHEMA_STATEMENTS } from '@/lib/platform/testing';
import { identityViewStatements } from '@artifactbin/auth/identity-store/views';
import { dockerImage, startPostgres, type DisposablePostgres } from '@artifactbin/test-support/docker';
import { listTrashFor, restoreArtifactFor } from '..';

const ADA = { userId: 'ada', tokenId: null, email: null, documentEditor: false };
type Projection = { __artifact_bin_event_projection__?: unknown };

describe.skipIf(!dockerImage('postgres:17-alpine'))('restoring from the trash on PostgreSQL', () => {
  let server: DisposablePostgres | undefined, pool: pg.Pool, db: PostgresDb, projection: unknown;
  beforeAll(async () => {
    server = await startPostgres();
    pool = new pg.Pool({ connectionString: server.url, max: 4 });
    for (const sql of SCHEMA_STATEMENTS) await pool.query(sql);
    await pool.query(`CREATE TABLE users(id text PRIMARY KEY,email text,kind text);
      CREATE TABLE groups(id text PRIMARY KEY,deleted_at timestamptz,parent_id text);
      CREATE TABLE group_members(group_id text,user_id text,role text,PRIMARY KEY(group_id,user_id));
      INSERT INTO users(id,kind) VALUES('ada','account')`);
    await pool.query(identityViewStatements({ auth: 'public', app: 'public', read: 'public' }, { sessions: false }).find((sql) => sql.includes('VIEW public.group_admins'))!);
    db = new PostgresDb(pool as never);
    vi.spyOn(platform, 'getDb').mockResolvedValue(db);
    projection = (globalThis as unknown as Projection).__artifact_bin_event_projection__;
    (globalThis as unknown as Projection).__artifact_bin_event_projection__ = async () => {};
  }, 120_000);
  afterAll(async () => { (globalThis as unknown as Projection).__artifact_bin_event_projection__ = projection; vi.restoreAllMocks(); await db?.close(); server?.stop(); });

  it('brings a leader\'s followers and a folder\'s contents back at a stamp with microseconds', async () => {
    const row = (id: string, format: string, extra = '') => pool.query(`INSERT INTO artifacts(id,user_id,format,source,meta,visibility,ancestor_ids${extra ? ',' + extra.split('=')[0] : ''}) VALUES($1,'ada',$2,'',$3,'private',$4${extra ? ',$5' : ''})`,
      extra ? [id, format, '{}', id === 'Inside' ? '{Folder}' : '{}', extra.split('=')[1]] : [id, format, '{}', id === 'Inside' ? '{Folder}' : '{}']);
    await row('Page', 'file');
    await row('FollowA', 'file', 'leader_id=Page');
    await row('FollowB', 'file', 'leader_id=Page');
    await row('Folder', 'folder');
    await row('Inside', 'file');
    // One delete's stamp, as Postgres keeps it: microseconds a JavaScript Date cannot hold.
    await pool.query("UPDATE artifacts SET deleted_at='2026-12-04 13:30:01.822086+00'");
    expect((await listTrashFor(ADA)).map((entry) => [entry.id, entry.followers]).sort()).toEqual([['Folder', 0], ['Inside', 0], ['Page', 2]]);
    await restoreArtifactFor(ADA, 'Page');
    await restoreArtifactFor(ADA, 'Folder');
    expect((await pool.query('SELECT id FROM artifacts WHERE deleted_at IS NOT NULL ORDER BY id')).rows).toEqual([]);
  }, 60_000);
});
