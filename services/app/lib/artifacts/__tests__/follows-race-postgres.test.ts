/**
 * FOLLOWS STAYS FLAT UNDER CONCURRENCY, on a real PostgreSQL 17 (a disposable `postgres:17-alpine`) over independent
 * connections, which PGLite (one serialized connection) can never interleave (../follows: the writer's row locks are
 * the enforcement, not a trigger). Each case holds the contested leader on a third connection until both writers wait
 * on it, then lets them run in the database's own queue order; whatever that order is, no follower is left following
 * a follower. Runs in the `integration-databases` project; skipped without the image, except in CI, which provides it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import * as platform from '@/lib/platform';
import { PostgresDb } from '@/lib/platform/db';
import { SCHEMA_STATEMENTS } from '@/lib/platform/testing';
import { identityViewStatements } from '@artifactbin/auth/identity-store/views';
import { dockerImage, startPostgres, type DisposablePostgres } from '@artifactbin/test-support/docker';
import { leaderForCreation, setLeader } from '../follows';

const ADA = { userId: 'ada', tokenId: null, email: null, documentEditor: false };

describe.skipIf(!dockerImage('postgres:17-alpine'))('follows on PostgreSQL: the flat rule under two writers', () => {
  let server: DisposablePostgres | undefined, pool: pg.Pool, db: PostgresDb;
  beforeAll(async () => {
    server = await startPostgres();
    pool = new pg.Pool({ connectionString: server.url, max: 8 });
    for (const sql of SCHEMA_STATEMENTS) await pool.query(sql);
    // The identity rows the owner predicate reads (its views in a deployment), only the columns it touches.
    await pool.query(`CREATE TABLE users(id text PRIMARY KEY,email text,kind text);
      CREATE TABLE groups(id text PRIMARY KEY,deleted_at timestamptz,parent_id text);
      CREATE TABLE group_members(group_id text,user_id text,role text,PRIMARY KEY(group_id,user_id));
      INSERT INTO users(id,kind) VALUES('ada','account')`);
    await pool.query(identityViewStatements({ auth: 'public', app: 'public', read: 'public' }, { sessions: false }).find((sql) => sql.includes('VIEW public.group_admins'))!);
    db = new PostgresDb(pool as never);
    vi.spyOn(platform, 'getDb').mockResolvedValue(db);
  }, 120_000);
  afterAll(async () => { vi.restoreAllMocks(); await db?.close(); server?.stop(); });
  /** This disposable server's own rows, reset by each case (not the app harness database). */
  const seed = async () => {
    await pool.query('TRUNCATE artifacts');
    for (const id of ['L', 'M', 'X', 'Y']) await pool.query("INSERT INTO artifacts(id,user_id,format,source,meta,visibility,ancestor_ids) VALUES($1,'ada','html','',$2,'private','{}')", [id, '{}']);
  };

  /** Hold `id` FOR UPDATE on a connection of its own until `release` is called. */
  const hold = async (id: string) => {
    const c = await pool.connect();
    await c.query('BEGIN');
    await c.query('SELECT id FROM artifacts WHERE id=$1 FOR UPDATE', [id]);
    return async () => { await c.query('COMMIT'); c.release(); };
  };
  const waiting = async () => Number((await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND datname=current_database()")).rows[0].n);
  const until = async (n: number) => { while (await waiting() < n) await new Promise((resolve) => setTimeout(resolve, 10)); };
  const chains = async () => (await pool.query('SELECT f.id FROM artifacts f JOIN artifacts l ON l.id=f.leader_id WHERE l.leader_id IS NOT NULL')).rows;
  const leaders = async () => Object.fromEntries((await pool.query<{ id: string; leader_id: string | null }>('SELECT id, leader_id FROM artifacts ORDER BY id')).rows.map((row) => [row.id, row.leader_id]));

  it('X follows L while L starts following M: flat whichever commits first', async () => {
    await seed();
    const release = await hold('L');
    const first = setLeader(ADA, 'X', 'L');
    await until(1);
    const second = setLeader(ADA, 'L', 'M');
    await until(2);
    await release();
    const [a, b] = await Promise.allSettled([first, second]);
    expect(await chains()).toEqual([]);
    const state = await leaders();
    // L followed M in both orders; X either moved with it (rule 3) or was refused (it would have followed a follower).
    expect(state.L).toBe('M');
    if (a.status === 'fulfilled') expect(state.X).toBe('M');
    else { expect(a.reason).toMatchObject({ code: 'leader_follows' }); expect(state.X).toBeNull(); }
    expect(b.status).toBe('fulfilled');
  }, 60_000);

  it('a creation naming L while L starts following M: the new row follows M either way', async () => {
    await seed();
    const release = await hold('L');
    const creating = db.transaction(async (tx) => {
      const leader = await leaderForCreation(tx, ADA, 'L', 'door');
      await tx.query("INSERT INTO artifacts(id,user_id,format,source,meta,visibility,ancestor_ids,leader_id) VALUES('N','ada','file','',$1,'private','{}',$2)", ['{}', leader.id]);
      return leader.id;
    });
    await until(1);
    const moving = setLeader(ADA, 'L', 'M');
    await until(2);
    await release();
    const [made, moved] = await Promise.allSettled([creating, moving]);
    expect(made.status).toBe('fulfilled');
    expect(moved.status).toBe('fulfilled');
    expect(await chains()).toEqual([]);
    expect((await leaders()).N).toBe('M');
  }, 60_000);

  it('two rows following each other at once never form a cycle or a chain', async () => {
    await seed();
    const release = await hold('X');
    const one = setLeader(ADA, 'X', 'Y');
    await until(1);
    const two = setLeader(ADA, 'Y', 'X');
    await until(2);
    await release();
    const settled = await Promise.allSettled([one, two]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    expect(await chains()).toEqual([]);
  }, 60_000);
});
