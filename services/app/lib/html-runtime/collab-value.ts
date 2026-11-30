/**
 * A SHARED DATASET CELL, WHOLE VALUE (`collab.value(dataset, rowId, column)` in `@afbin/collab`): one cell of a table
 * the page links, shown and changed by everyone the dataset's rules let, last write wins. Built on the page's `sql`
 * (`@afbin/apollo`, ./apollo/sql) and nothing else: no session, no server state, the same door, rules and receipts as
 * any `sql` write. Long text people type in together is `collab.text` (./collab-binding).
 *
 *  - Names: `dataset` is the table as the page's SQL names it (`tasks`, or `crm.deals` for a link's other tables),
 *    `rowId` the row's `_id`, `column` the column's SQL name. Values are the column's type: boolean, number, date or
 *    text (ISO strings), or null.
 *  - READ: every cell bound in one table and column is read by ONE statement (`… where "_id" in (…)`, 100 ids a
 *    statement), again whenever the page's names-only invalidation names its link (another reader's write reaches
 *    this page as the dataset's `data` event, relayed by the app frame; a publishing host's page follows its own
 *    event stream, ./browser-client). A read that started before this cell's last write settled is ignored.
 *  - WRITE: `update <table> set <column> = $v where _id = $id`, sent at once (one in flight per cell; a newer value
 *    waits and replaces an older waiting one). It is stored only when the door answers `affected: 1`; anything else
 *    (`affected: 0`, a refusal, no answer) reverts the cell to what is stored and emits `error` with `unsaved`.
 *  - WHO: the door decides every write. To show a control locked first, each table and column asks the door's edit
 *    hints (`sql.writeAccess`, one request per 100 rows), again with every read (a row's data can move it into or out
 *    of the update rule's filter) and on every `authority` invalidation (sign-in, sharing, rules). A page that cannot write at all (outside the app frame, an offline copy) says why in `reason`.
 *  - `status`: `offline` (not read yet, or the page cannot reach its data), `synced`, `pending` (a write is on its
 *    way), `readonly` (this reader may not change it, or the row is gone: still updated live).
 */
import { SQL_WRITE_ACCESS_LIMIT, type SqlWriteAccess, type SqlWriteAccessRequest } from '@artifactbin/contracts/sql';
import type { CollabStatus } from '@artifactbin/contracts/region-sessions';
import { bindValueElement, type ValueTarget } from './collab-value-binding';

export type CellValue = string | number | boolean | null;
export interface CollabValueError { reason: string; message: string; unsaved?: CellValue }
/** What the page gives the cells: its `sql`, the door's edit hints, its invalidations, and why it cannot write at all. */
export interface ValuePort {
  sql(strings: TemplateStringsArray, ...values: CellValue[]): PromiseLike<unknown>;
  writeAccess(link: string, request: Omit<SqlWriteAccessRequest, 'link'>): Promise<SqlWriteAccess>;
  subscribe(listener: (names: readonly string[], reason?: string) => void): () => void;
  readOnly: string | null;
}
export interface CollabValue {
  readonly key: string;
  /** The value shown: what is stored, or the value on its way (`undefined` until first read). */
  readonly value: CellValue | undefined;
  readonly status: CollabStatus;
  /** The last error, if any. */
  readonly error: CollabValueError | null;
  /** Why this reader may not change the cell (status `readonly`), else null. */
  readonly reason: string | null;
  /** Two-way: the element shows the cell, and a person's change in it is written. */
  bind(element: Element): { destroy(): void };
  /** Writes `value`; true once the door stored it, false when it was refused (and reverted). */
  set(value: CellValue): Promise<boolean>;
  on(event: 'change', listener: (value: CellValue | undefined) => void): () => void;
  on(event: 'status', listener: (status: CollabStatus) => void): () => void;
  on(event: 'error', listener: (error: CollabValueError) => void): () => void;
  destroy(): void;
}

const MESSAGES: Record<string, string> = {
  readonly: 'You can only read this here.',
  removed: 'This row was deleted.',
  access: 'This change was refused, so it was not saved.',
  check_violation: 'The dataset does not accept this value, so it was not saved.',
  invalid: 'This value does not fit the column, so it was not saved.',
  outcome_unknown: 'This change may not have been saved; showing what is stored.',
  unavailable: 'The page could not reach its data, so this change was not saved.',
};
const messageFor = (reason: string, fallback?: string) => MESSAGES[reason] ?? fallback ?? 'This change was not saved.';
const ROW_ID = /^r_[A-Za-z0-9_-]{1,128}$/;
const LINK = /^[_A-Za-z][_0-9A-Za-z]*$/;
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
/** A tagged template's strings, built: `parts` around `count - 1` bound values. */
const template = (parts: string[]): TemplateStringsArray => Object.assign([...parts], { raw: [...parts] });
const NONE = Symbol('none');

/** A person's value as the column's type; throws when it cannot be one. */
function coerceCell(raw: unknown, type: string | undefined): CellValue {
  if (raw === null || raw === undefined) return null;
  if (type === 'boolean') {
    if (typeof raw === 'boolean') return raw;
    if (raw === 'true' || raw === 1 || raw === '1') return true;
    if (raw === 'false' || raw === 0 || raw === '0') return false;
    if (raw === '') return null;
  } else if (type === 'number') {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'boolean') return raw ? 1 : 0;
    if (typeof raw === 'string') { if (!raw.trim()) return null; const n = Number(raw); if (Number.isFinite(n)) return n; }
  } else if (type === 'string') {
    if (typeof raw === 'string') return raw;
    if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  } else {
    if (typeof raw === 'string') return raw === '' ? null : raw;
    if (typeof raw === 'boolean' || (typeof raw === 'number' && Number.isFinite(raw))) return raw;
  }
  throw new TypeError(`@afbin/collab: ${JSON.stringify(raw)} is not a ${type ?? 'cell'} value`);
}

interface Group { link: string; table?: string; column: string; from: string; cells: Map<string, Cell>; type?: string; reading: boolean; dirty: boolean; asking: boolean; askAgain: boolean }
interface Cell {
  group: Group;
  api: CollabValue;
  read(present: boolean, value: CellValue, startedAt: number): void;
  failed(code: string, message: string): void;
  access(writable: boolean): void;
}

export function createValueCells(portPromise: Promise<ValuePort>): { cell(dataset: string, rowId: string, column: string): CollabValue } {
  let port: ValuePort | null = null;
  const groups = new Map<string, Group>();
  const cells = new Map<string, CollabValue>();
  /** Orders reads against writes: a read is kept only if it started after the cell's last write settled. */
  let tick = 0;

  const read = async (group: Group) => {
    if (!port || group.reading) return;
    group.reading = true;
    try {
      while (group.dirty && group.cells.size) {
        group.dirty = false;
        const startedAt = ++tick, ids = [...group.cells.keys()];
        for (let i = 0; i < ids.length; i += SQL_WRITE_ACCESS_LIMIT) {
          const chunk = ids.slice(i, i + SQL_WRITE_ACCESS_LIMIT);
          const parts = [`select "_id", ${quote(group.column)} as "v" from ${group.from} where "_id" in (`, ...chunk.slice(1).map(() => ', '), ')'];
          let rows: Array<{ _id?: unknown; v?: unknown }> & { columns?: { name: string; type: string }[] };
          try { rows = await port.sql(template(parts), ...chunk) as typeof rows; }
          catch (error) {
            const { code = 'unavailable', message = '' } = error as { code?: string; message?: string };
            for (const id of chunk) group.cells.get(id)?.failed(code, message);
            continue;
          }
          group.type = rows.columns?.find((column) => column.name === 'v')?.type ?? group.type;
          const found = new Map(rows.map((row) => [row._id, (row.v ?? null) as CellValue]));
          for (const id of chunk) group.cells.get(id)?.read(found.has(id), found.get(id) ?? null, startedAt);
        }
      }
    } finally { group.reading = false; }
  };
  const schedule = (group: Group) => { group.dirty = true; queueMicrotask(() => void read(group)); };

  const ask = async (group: Group) => {
    if (!port) return;
    if (group.asking) { group.askAgain = true; return; }
    group.asking = true;
    try {
      do {
        group.askAgain = false;
        const ids = [...group.cells.keys()];
        for (let i = 0; i < ids.length; i += SQL_WRITE_ACCESS_LIMIT) {
          const chunk = ids.slice(i, i + SQL_WRITE_ACCESS_LIMIT);
          let hints: SqlWriteAccess | null = null;
          if (port.readOnly === null) hints = await port.writeAccess(group.link, { ...(group.table ? { table: group.table } : {}), update: [group.column], ids: chunk }).catch(() => null);
          chunk.forEach((id, index) => group.cells.get(id)?.access(!!hints && (hints.rows[index]?.update ?? 'denied') !== 'denied'));
        }
      } while (group.askAgain);
    } finally { group.asking = false; }
  };

  let unsubscribe: (() => void) | null = null;
  const follow = () => {
    if (!port || unsubscribe || !groups.size) return;
    unsubscribe = port.subscribe((names, reason) => {
      const authority = reason === 'authority' || names.some((name) => name.toLowerCase() === 'viewer');
      // A row's data can move it into or out of the update rule's filter, so hints are asked again with each read.
      for (const group of groups.values()) {
        if (!authority && names.length && !names.some((name) => name.toLowerCase() === group.link.toLowerCase())) continue;
        schedule(group);
        void ask(group);
      }
    });
  };
  portPromise.then((ready) => {
    port = ready;
    follow();
    for (const group of groups.values()) { schedule(group); void ask(group); }
  }, (error: unknown) => {
    for (const group of groups.values()) for (const cell of group.cells.values()) cell.failed('unavailable', error instanceof Error ? error.message : String(error));
  });

  function open(dataset: string, rowId: string, column: string, key: string): CollabValue {
    const dot = dataset.indexOf('.');
    const link = dot < 0 ? dataset : dataset.slice(0, dot), table = dot < 0 ? undefined : dataset.slice(dot + 1);
    if (!LINK.test(link) || table === '' || !ROW_ID.test(rowId) || typeof column !== 'string' || !column)
      throw new Error(`@afbin/collab: collab.value takes the page's table (a link name, or link.table), a row _id and a column name, not ${JSON.stringify([dataset, rowId, column])}`);
    const groupKey = `${link.toLowerCase()}\u0000${table ?? ''}\u0000${column}`;
    let group = groups.get(groupKey);
    if (!group) groups.set(groupKey, group = { link, ...(table ? { table } : {}), column, from: table ? `${quote(link)}.${quote(table)}` : quote(link), cells: new Map(), reading: false, dirty: false, asking: false, askAgain: false });
    const g = group;

    let stored: CellValue | undefined, loaded = false, present = true, writable: boolean | undefined;
    let fault: { code: string; message: string } | null = null;
    let want: CellValue | typeof NONE = NONE, writing = false, settledAt = 0, destroyed = false;
    let error: CollabValueError | null = null;
    let shownStatus: CollabStatus = 'offline', shownValue: CellValue | undefined;
    const waiters: Array<(stored: boolean) => void> = [];
    const readyWaiters: Array<() => void> = [];
    const targets = new Set<ValueTarget>();
    const listeners = { change: new Set<(value: CellValue | undefined) => void>(), status: new Set<(status: CollabStatus) => void>(), error: new Set<(error: CollabValueError) => void>() };

    const shown = () => (want !== NONE ? want : stored);
    const reason = () => (port?.readOnly ?? (!present ? messageFor('removed') : fault && fault.code !== 'unavailable' ? fault.message || messageFor(fault.code) : writable === false ? messageFor('readonly') : null));
    const statusOf = (): CollabStatus => {
      if (fault?.code === 'unavailable' || (!loaded && !fault) || (writable === undefined && !port?.readOnly)) return 'offline';
      if (reason() !== null) return 'readonly';
      return writing || want !== NONE ? 'pending' : 'synced';
    };
    const isReady = () => (loaded || !!fault) && (writable !== undefined || !!port?.readOnly);
    const emit = (next: CollabValueError) => { error = next; for (const listener of [...listeners.error]) listener(next); };
    const refresh = () => {
      if (destroyed) return;
      const status = statusOf(), value = shown(), locked = status === 'readonly' || status === 'offline';
      for (const target of targets) { target.show(value); target.lock(locked, status === 'readonly' ? reason() : null); }
      if (isReady()) for (const resolve of readyWaiters.splice(0)) resolve();
      if (!Object.is(value, shownValue)) { shownValue = value; for (const listener of [...listeners.change]) listener(value); }
      if (status !== shownStatus) { shownStatus = status; for (const listener of [...listeners.status]) listener(status); }
    };

    const flush = async () => {
      if (writing || !port) return;
      writing = true;
      let ok = true;
      try {
        while (want !== NONE) {
          const value = want;
          if (Object.is(value, stored)) { want = NONE; break; }
          refresh();
          let refused: { reason: string; message?: string } | null = null;
          try {
            const answer = await port.sql(template([`update ${g.from} set ${quote(g.column)} = `, ' where "_id" = ', '']), value, rowId) as { affected?: number; returning?: Record<string, unknown>[] };
            if (answer.affected === 1) {
              const row = answer.returning?.[0];
              stored = row && Object.hasOwn(row, g.column) ? row[g.column] as CellValue : value;
            } else refused = { reason: 'access' };
          } catch (failure) {
            const { code = 'unavailable', message } = failure as { code?: string; message?: string };
            refused = { reason: code === 'permission_denied' ? 'access' : code === 'validation_failed' ? 'invalid' : code, message };
          }
          if (want === value) want = NONE;
          if (refused) { ok = false; emit({ reason: refused.reason, message: messageFor(refused.reason, refused.message), unsaved: value }); }
        }
      } finally { writing = false; settledAt = ++tick; }
      for (const resolve of waiters.splice(0)) resolve(ok);
      schedule(g);
      refresh();
    };

    const cell: Cell = {
      group: g,
      api: null as never,
      read(found, value, startedAt) {
        if (writing || want !== NONE || startedAt <= settledAt) return;
        const wasPresent = present;
        loaded = true; present = found; fault = null;
        if (found) stored = value;
        if (wasPresent && !found) emit({ reason: 'removed', message: messageFor('removed') });
        refresh();
      },
      failed(code, message) {
        const known = fault?.code === code;
        fault = { code, message };
        if (!known && code !== 'unavailable') emit({ reason: code, message: message || messageFor(code) });
        refresh();
      },
      access(next) { writable = next; refresh(); },
    };

    const api: CollabValue = {
      key,
      get value() { return shown(); },
      get status() { return statusOf(); },
      get error() { return error; },
      get reason() { return statusOf() === 'readonly' ? reason() : null; },
      bind(element) {
        const target = bindValueElement(element, (raw) => void api.set(raw as CellValue));
        targets.add(target);
        target.show(shown());
        target.lock(statusOf() === 'readonly' || statusOf() === 'offline', statusOf() === 'readonly' ? reason() : null);
        return { destroy() { if (targets.delete(target)) target.destroy(); } };
      },
      async set(raw) {
        if (destroyed) return false;
        if (!isReady()) await new Promise<void>((resolve) => readyWaiters.push(resolve));
        if (destroyed) return false;
        let value: CellValue;
        try { value = coerceCell(raw, g.type); }
        catch { emit({ reason: 'invalid', message: messageFor('invalid'), unsaved: raw as CellValue }); refresh(); return false; }
        const status = statusOf();
        if (status === 'readonly' || status === 'offline') {
          emit({ reason: status === 'offline' ? 'unavailable' : present ? 'readonly' : 'removed', message: status === 'offline' ? messageFor('unavailable') : reason()!, unsaved: value });
          refresh();
          return false;
        }
        want = value;
        refresh();
        return new Promise<boolean>((resolve) => { waiters.push(resolve); void flush(); });
      },
      on(event: 'change' | 'status' | 'error', listener: never) {
        const set = listeners[event] as Set<unknown>;
        set.add(listener);
        return () => { set.delete(listener); };
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        for (const target of targets) target.destroy();
        targets.clear();
        if (g.cells.get(rowId) === cell) g.cells.delete(rowId);
        if (!g.cells.size && groups.get(groupKey) === g) groups.delete(groupKey);
        if (!groups.size && unsubscribe) { unsubscribe(); unsubscribe = null; }
        if (cells.get(key) === api) cells.delete(key);
        for (const resolve of waiters.splice(0)) resolve(false);
        for (const resolve of readyWaiters.splice(0)) resolve();
      },
    } as CollabValue;
    cell.api = api;
    g.cells.set(rowId, cell);
    if (port) { follow(); schedule(g); void ask(g); }
    return api;
  }

  return {
    cell(dataset, rowId, column) {
      const key = `value:${dataset}:${rowId}:${column}`;
      let value = cells.get(key);
      if (!value) cells.set(key, value = open(dataset, rowId, column, key));
      return value;
    },
  };
}
