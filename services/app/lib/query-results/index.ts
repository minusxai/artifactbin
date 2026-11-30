/**
 * KEPT LIVE READS: the answers of a live dataset's queries (lib/live-datasets, a database queried in place through
 * `@artifactbin/connectors`, up to the 30 s query deadline), kept in `live_query_results`, one row per distinct query.
 * Server-only. Stored datasets are never kept here: they answer in milliseconds from their own rows.
 *
 * WHERE IT SITS. Only the page SQL door's live part calls `keptRead`, and only AFTER the door, and the dataset's own
 * rules, admitted this reader for this request; nothing here decides access, so a row never answers a read the
 * checks refused. The door's after-read fences still run on a kept answer.
 *
 * THE KEY (`queryKey`): the connection's revision, the statement as run, its parameters and THE READER'S VALUES,
 * always (`readerPart`). Every connector names the reader on the database session for every statement (contracts
 * connectors, THE VIEWER), so a database's own row policies may answer each reader differently even when the
 * statement never names `:viewer_*`; the text cannot prove an answer is the same for everyone, so no row is shared
 * between readers. Anonymous readers share one row, as they share one set of values.
 *
 * WHAT IS KEPT: a successful read's `{columns, rows, truncated?}` within the door's output budget, nothing else (a
 * refusal, a write's reply or an oversized answer is answered and forgotten). Keeping never fails a read.
 *
 * FRESHNESS. A kept row answers at once however old (`source: {kind: 'cached', at}`). When it is older than
 * DATASETS__LIVE_REFRESH_SECONDS (lib/platform `liveRefreshSeconds`), the read also starts ONE background refresh,
 * which the read never waits for: a claim (`refreshing_since`, expired after twice the read deadline, so a crashed
 * refresh frees it) admits one at a time across processes. A refresh with a different answer stores it and wakes the
 * dataset's channel (`pg_notify` in the same transaction, delivered at commit), which a page's events stream turns
 * into a `data` frame so its `sql.watch` reads run again (lib/publish/realtime dataset-follower); the same answer
 * only moves `computed_at`. A refresh the database refuses as this reader drops the row; any other failure keeps it
 * and frees the claim.
 *
 * DROPPED with the dataset (trash), with its connection's change (inside that transaction: the revision in the key
 * already makes old rows unreachable) and by hand (`forgetKeptReads`, the page's "Refresh data").
 *
 * BOUNDED: at most ROWS_PER_DATASET rows per dataset. The statement that keeps a new row also drops that dataset's
 * oldest rows past the cap (by `computed_at`), reading only the dataset's own rows through the primary key's
 * `dataset_id` prefix; only a new read adds a row (a refresh rewrites its own), so the count never grows elsewhere.
 * Two first reads racing may leave one row over the cap until the dataset's next kept read.
 */
import { createHash } from 'node:crypto';
import type { Queryable } from '@artifactbin/contracts/db';
import { artifactChannel } from '@artifactbin/contracts/live-channels';
import { SQL_READ_LIMITS } from '@artifactbin/contracts/sql';
import { getDb, liveRefreshSeconds, SQL_READ_WALL_TIMEOUT_MS } from '@/lib/platform';

/** A connector read's reply, as lib/live-datasets answers it. */
export interface KeptReadReply { status: number; body: Record<string, unknown> }
/** What a live read is kept under. */
export interface KeptQuery {
  /** The live dataset the statement runs on. */
  datasetId: string;
  /** Its stored connection's revision (dataset_connections.revision). */
  revision: number;
  /** The statement exactly as it runs on the connection. */
  statement: string;
  /** The parameters the caller sent (the server's viewer values are the reader's part). */
  params: unknown;
  /** The reader's values, as the connector binds and names them on the session. */
  reader: unknown;
}

/** THE SHARING DECISION, in one place: every row belongs to exactly one reader's values (see the header). */
const readerPart = (query: KeptQuery): unknown => query.reader;

/** JSON with object keys sorted, so the same parameters always hash the same. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}
const queryKey = (query: KeptQuery): string =>
  createHash('sha256').update(stable([query.revision, query.statement, query.params ?? {}, readerPart(query)])).digest('hex');

/** The answer worth keeping, or null: a successful read's columns, rows and truncation, within the output budget. */
function keepable(reply: KeptReadReply): { columns: unknown[]; rows: unknown[]; truncated?: true } | null {
  const { columns, rows, truncated } = reply.body;
  if (reply.status !== 200 || !Array.isArray(columns) || !Array.isArray(rows)) return null;
  const result = { columns, rows, ...(truncated === true ? { truncated: true as const } : {}) };
  return Buffer.byteLength(JSON.stringify(result)) <= SQL_READ_LIMITS.outputBytes ? result : null;
}
/** The database refused THIS reader (its grants or row policies): their kept answer must not outlive that. */
const refusesReader = (reply: KeptReadReply): boolean =>
  reply.status === 401 || reply.status === 403 || ['permission_denied', 'sign_in_required'].includes(String(reply.body.error));

/** The most kept reads one dataset holds: a new read past it drops the dataset's oldest. */
const ROWS_PER_DATASET = 200;

/** A claim older than this is a refresh that never finished: the next stale read may take it. */
const CLAIM_EXPIRY_SECONDS = Math.ceil((2 * SQL_READ_WALL_TIMEOUT_MS) / 1000);
const refreshing = new Set<Promise<void>>();

/**
 * One live read, kept: the kept answer when there is one (starting one background refresh when it is stale), else
 * `run(signal)`, whose successful answer is kept. Call only after the read's access checks passed.
 */
export async function keptRead(query: KeptQuery, run: (signal: AbortSignal) => Promise<KeptReadReply>, signal: AbortSignal): Promise<KeptReadReply> {
  const key = queryKey(query), db = await getDb();
  const hit = await db.query<{ result: Record<string, unknown>; at: string; stale: boolean }>(
    `SELECT result, to_char(computed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
       computed_at <= now() - make_interval(secs => $3) AS stale
     FROM live_query_results WHERE dataset_id = $1 AND query_key = $2`, [query.datasetId, key, liveRefreshSeconds()]).then((r) => r.rows[0], () => undefined);
  if (hit) {
    if (hit.stale) {
      const pending = refresh(query.datasetId, key, run).catch(() => {});
      refreshing.add(pending);
      void pending.finally(() => refreshing.delete(pending));
    }
    return { status: 200, body: { ...hit.result, source: { kind: 'cached', at: hit.at } } };
  }
  const reply = await run(signal);
  const result = keepable(reply);
  // Only while the connection is still the revision read and the dataset still live: a read racing a change or a
  // deletion keeps nothing. One statement keeps the row and drops the dataset's oldest past the cap: the DELETE reads
  // the snapshot before the insert, so it keeps the newest ROWS_PER_DATASET - 1 others beside the one written.
  if (result) await db.query(
    `WITH kept AS (
       INSERT INTO live_query_results (dataset_id, query_key, result)
       SELECT $1, $2, $3::jsonb WHERE EXISTS (SELECT 1 FROM dataset_connections c JOIN artifacts a ON a.id = c.dataset_id
         WHERE c.dataset_id = $1 AND c.revision = $4 AND a.deleted_at IS NULL)
       ON CONFLICT (dataset_id, query_key) DO UPDATE SET result = EXCLUDED.result, computed_at = now(), refreshing_since = NULL
       RETURNING 1)
     DELETE FROM live_query_results WHERE dataset_id = $1 AND query_key IN (
       SELECT query_key FROM live_query_results WHERE dataset_id = $1 AND query_key <> $2 AND EXISTS (SELECT 1 FROM kept)
       ORDER BY computed_at DESC, query_key OFFSET ${ROWS_PER_DATASET - 1})`,
    [query.datasetId, key, JSON.stringify(result), query.revision]).catch(() => {});
  return reply;
}

/** The background refresh of one stale row: claimed, run on its own deadline, outside any transaction, then settled. */
async function refresh(datasetId: string, key: string, run: (signal: AbortSignal) => Promise<KeptReadReply>): Promise<void> {
  const db = await getDb();
  const claimed = await db.query(
    `UPDATE live_query_results SET refreshing_since = now()
     WHERE dataset_id = $1 AND query_key = $2 AND computed_at <= now() - make_interval(secs => $3)
       AND (refreshing_since IS NULL OR refreshing_since < now() - make_interval(secs => $4)) RETURNING 1`,
    [datasetId, key, liveRefreshSeconds(), CLAIM_EXPIRY_SECONDS]);
  if (!claimed.rowCount) return;
  const reply = await run(AbortSignal.timeout(SQL_READ_WALL_TIMEOUT_MS)).catch(() => null);
  const result = reply && keepable(reply);
  if (!result) {
    await db.query(reply && refusesReader(reply)
      ? 'DELETE FROM live_query_results WHERE dataset_id = $1 AND query_key = $2'
      : 'UPDATE live_query_results SET refreshing_since = NULL WHERE dataset_id = $1 AND query_key = $2', [datasetId, key]);
    return;
  }
  await db.transaction(async (tx) => {
    // Dropped meanwhile (by hand, a connection change, the dataset's deletion): the refresh keeps nothing.
    const kept = (await tx.query<{ same: boolean }>('SELECT result = $3::jsonb AS same FROM live_query_results WHERE dataset_id = $1 AND query_key = $2 FOR UPDATE', [datasetId, key, JSON.stringify(result)])).rows[0];
    if (!kept) return;
    await tx.query('UPDATE live_query_results SET result = $3::jsonb, computed_at = now(), refreshing_since = NULL WHERE dataset_id = $1 AND query_key = $2', [datasetId, key, JSON.stringify(result)]);
    if (!kept.same) await tx.query('SELECT pg_notify($1, $2)', [artifactChannel(datasetId), 'results']);
  });
}

/** Drops every kept read of `datasetIds`, inside the caller's transaction (a connection change, a deletion). */
export async function dropKeptReads(q: Queryable, datasetIds: readonly string[]): Promise<void> {
  if (datasetIds.length) await q.query('DELETE FROM live_query_results WHERE dataset_id = ANY($1::text[])', [[...datasetIds]]);
}

/** "Refresh data": drops every kept read of `datasetIds` and wakes each one's readers, who read them afresh. */
export async function forgetKeptReads(datasetIds: readonly string[]): Promise<void> {
  if (!datasetIds.length) return;
  await (await getDb()).transaction(async (tx) => {
    await dropKeptReads(tx, datasetIds);
    for (const id of new Set(datasetIds)) await tx.query('SELECT pg_notify($1, $2)', [artifactChannel(id), 'results']);
  });
}

/** Tests: every background refresh started so far, finished. */
export async function settleQueryRefreshes(): Promise<void> {
  while (refreshing.size) await Promise.allSettled([...refreshing]);
}
