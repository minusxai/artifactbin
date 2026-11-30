// @vitest-environment jsdom
/**
 * `collab.value` (../collab-value): one dataset cell, whole value, bound to native controls and `af-*` elements,
 * over the real `sql` tag (../apollo/sql) and a fake page SQL door: one shared table, each session its own write rule,
 * every stored write a names-only `data` invalidation to every session (as the parent relays `mx:data`). The door
 * itself, the update rule and the event stream are proven with real handlers in ./collab-value-door.test.ts.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { SqlWriteAccess } from '@artifactbin/contracts/sql';
import { createSql, type SqlPort } from '../apollo/sql';
import { createValueCells, type CollabValue, type CollabValueError, type ValuePort } from '../collab-value';

type Row = Record<string, string | number | boolean | null> & { _id: string };
const TYPES: Record<string, string> = { _id: 'string', done: 'boolean', points: 'number', due: 'date', stage: 'string', title: 'string' };

/** The door: rows, who may update which rows, and the invalidation bus. */
function door(rows: Row[]) {
  const table = new Map(rows.map((row) => [row._id, { ...row }]));
  const listeners = new Set<(names: readonly string[], reason?: string) => void>();
  const notify = (reason?: string) => setTimeout(() => { for (const listener of [...listeners]) listener(reason === 'authority' ? [] : ['tasks'], reason ?? 'data'); });
  const statements: string[] = [];
  /** One reader's session: `may(row)` is its update rule (null: no update rule at all); `refuse` fails its next write. */
  function session(rule: { may: ((row: Row) => boolean) | null; readOnly?: string | null }) {
    const state = { refuse: null as null | 'check_violation' | 'outcome_unknown', delay: 0, readDelay: 0 };
    const port: SqlPort = {
      async run({ sql, params }) {
        statements.push(sql!);
        if (state.delay) await new Promise((resolve) => setTimeout(resolve, state.delay));
        const read = /^select "_id", "(\w+)" as "v" from "tasks" where "_id" in \(([^)]*)\)$/.exec(sql!);
        if (read) {
          const ids = Object.values(params) as string[];
          // The rows as they were when the read ran, answered after any delay.
          const answer = { columns: [{ name: '_id', type: 'string' }, { name: 'v', type: TYPES[read[1]!]! }], rows: ids.flatMap((id) => (table.has(id) ? [{ _id: id, v: table.get(id)![read[1]!] ?? null }] : [])) };
          if (state.readDelay) await new Promise((resolve) => setTimeout(resolve, state.readDelay));
          return answer;
        }
        const write = /^update "tasks" set "(\w+)" = \$p0 where "_id" = \$p1$/.exec(sql!);
        if (!write) return { error: 'validation_failed', message: `unexpected statement ${sql}` };
        if (rule.may === null) return { error: 'permission_denied', message: 'no update rule' };
        if (state.refuse) { const code = state.refuse; state.refuse = null; return { error: code, message: code }; }
        const row = table.get(params.p1 as string);
        if (!row || !rule.may(row)) return { affected: 0, returning: [] };
        row[write[1]!] = params.p0 ?? null;
        notify();
        return { affected: 1, returning: [{ ...row }] };
      },
      subscribe: () => () => {},
    };
    const sql = createSql(port);
    const writeAccess = async (_link: string, request: { update?: string[]; ids?: string[] }): Promise<SqlWriteAccess> => ({
      insert: 'denied', rows: (request.ids ?? []).map((id) => ({ update: rule.may && table.has(id) && rule.may(table.get(id)!) ? 'allowed' : 'denied', delete: false })),
    });
    const valuePort: ValuePort = { sql, writeAccess, subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); }, readOnly: rule.readOnly ?? null };
    return { cells: createValueCells(Promise.resolve(valuePort)), state };
  }
  return { table, session, statements, authority: () => notify('authority') };
}

const values: CollabValue[] = [];
afterEach(() => { for (const value of values.splice(0)) value.destroy(); document.body.replaceChildren(); });
const ROWS: Row[] = [
  { _id: 'r_a', done: false, points: 3, due: '2026-12-01', stage: 'todo', title: 'Write' },
  { _id: 'r_b', done: true, points: 5, due: null, stage: 'done', title: 'Ship' },
];
/** Lets every queued read, write and invalidation settle. */
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((resolve) => setTimeout(resolve)); };
const cell = (s: { cells: ReturnType<typeof createValueCells> }, rowId: string, column: string) => { const value = s.cells.cell('tasks', rowId, column); values.push(value); return value; };
const element = <T extends HTMLElement>(html: string): T => { const host = document.createElement('div'); host.innerHTML = html; document.body.append(host); return host.firstElementChild as T; };
const click = (box: HTMLInputElement) => { box.checked = !box.checked; box.dispatchEvent(new Event('change', { bubbles: true })); };

describe('collab.value', () => {
  it('two sessions bound to one checkbox cell see each other\'s change without reload', async () => {
    const d = door(ROWS);
    const ada = d.session({ may: () => true }), bo = d.session({ may: () => true });
    const mine = element<HTMLInputElement>('<input type="checkbox">'), theirs = element<HTMLInputElement>('<input type="checkbox">');
    const a = cell(ada, 'r_a', 'done'), b = cell(bo, 'r_a', 'done');
    a.bind(mine); b.bind(theirs);
    await settle();
    expect([mine.checked, theirs.checked, mine.disabled, theirs.disabled]).toEqual([false, false, false, false]);
    expect([a.status, b.status]).toEqual(['synced', 'synced']);
    const seen: unknown[] = [];
    b.on('change', (value) => seen.push(value));
    click(mine);
    expect(a.status).toBe('pending');
    await settle();
    expect(d.table.get('r_a')!.done).toBe(true);
    expect([theirs.checked, b.value, a.status, b.status]).toEqual([true, true, 'synced', 'synced']);
    expect(seen).toEqual([true]);
  });

  it('values stay typed: a boolean stays boolean and a number stays number, both ways', async () => {
    const d = door(ROWS);
    const s = d.session({ may: () => true });
    const done = cell(s, 'r_b', 'done'), points = cell(s, 'r_b', 'points'), due = cell(s, 'r_b', 'due');
    const number = element<HTMLInputElement>('<input type="number">');
    points.bind(number);
    await settle();
    expect([done.value, points.value, due.value]).toEqual([true, 5, null]);
    expect(number.value).toBe('5');
    number.value = '8'; number.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(d.table.get('r_b')!.points).toBe(8);
    expect(points.value).toBe(8);
    expect(await done.set(false)).toBe(true);
    expect(d.table.get('r_b')!.done).toBe(false);
    expect(done.value).toBe(false);
  });

  it('reads every row bound in one column with one statement, and again only when the dataset changes', async () => {
    const d = door(ROWS);
    const s = d.session({ may: () => true });
    cell(s, 'r_a', 'done'); cell(s, 'r_b', 'done');
    await settle();
    const reads = () => d.statements.filter((statement) => statement.startsWith('select'));
    expect(reads()).toEqual(['select "_id", "done" as "v" from "tasks" where "_id" in ($p0, $p1)']);
    await settle();
    expect(reads()).toHaveLength(1);
  });

  it('a reader without the update rule gets a disabled control with the reason, and cannot write', async () => {
    const d = door(ROWS);
    const viewer = d.session({ may: null });
    const box = element<HTMLInputElement>('<input type="checkbox" title="Mine">');
    const done = cell(viewer, 'r_a', 'done');
    const binding = done.bind(box);
    await settle();
    expect(done.status).toBe('readonly');
    expect(box.disabled).toBe(true);
    expect(done.reason).toBeTruthy();
    expect(box.title).toBe(done.reason);
    const errors: CollabValueError[] = [];
    done.on('error', (error) => errors.push(error));
    expect(await done.set(true)).toBe(false);
    expect(d.table.get('r_a')!.done).toBe(false);
    expect(d.statements.some((s) => s.startsWith('update'))).toBe(false);
    expect(errors.map((e) => e.reason)).toEqual(['readonly']);
    // Its value still follows the dataset live.
    const owner = d.session({ may: () => true });
    expect(await cell(owner, 'r_a', 'done').set(true)).toBe(true);
    await settle();
    expect([box.checked, done.value]).toEqual([true, true]);
    binding.destroy();
    expect([box.disabled, box.title]).toEqual([false, 'Mine']);
  });

  it('a write the door refuses reverts the control and emits error; it is never shown as saved', async () => {
    const d = door(ROWS);
    // The update rule admits only rows still to do; the check refuses the next write.
    const s = d.session({ may: (row) => row.stage === 'todo' });
    const box = element<HTMLInputElement>('<input type="checkbox">');
    const done = cell(s, 'r_a', 'done');
    done.bind(box);
    await settle();
    const errors: CollabValueError[] = [];
    done.on('error', (error) => errors.push(error));
    s.state.refuse = 'check_violation';
    click(box);
    expect(box.checked).toBe(true);
    await settle();
    expect([box.checked, done.value, done.status, d.table.get('r_a')!.done]).toEqual([false, false, 'synced', false]);
    expect(errors).toEqual([expect.objectContaining({ reason: 'check_violation', unsaved: true })]);
    // Another reader moved the row out of the rule meanwhile: zero rows affected is a refusal too.
    d.table.get('r_a')!.stage = 'done';
    expect(await done.set(true)).toBe(false);
    expect([box.checked, d.table.get('r_a')!.done]).toEqual([false, false]);
    expect(errors.at(-1)).toMatchObject({ reason: 'access', unsaved: true });
  });

  it('locks and unlocks as another reader moves the row out of and back into the update rule', async () => {
    const d = door(ROWS);
    const s = d.session({ may: (row) => row.stage === 'todo' }), owner = d.session({ may: () => true });
    const box = element<HTMLInputElement>('<input type="checkbox">');
    const done = cell(s, 'r_a', 'done');
    done.bind(box);
    await settle();
    expect([done.status, box.disabled]).toEqual(['synced', false]);
    expect(await cell(owner, 'r_a', 'stage').set('done')).toBe(true);
    await settle();
    expect([done.status, box.disabled]).toEqual(['readonly', true]);
    expect(await cell(owner, 'r_a', 'stage').set('todo')).toBe(true);
    await settle();
    expect([done.status, box.disabled]).toEqual(['synced', false]);
  });

  it('concurrent writes from two sessions end with one value everywhere', async () => {
    const d = door(ROWS);
    const ada = d.session({ may: () => true }), bo = d.session({ may: () => true });
    ada.state.delay = 3; bo.state.delay = 1;
    const a = cell(ada, 'r_a', 'points'), b = cell(bo, 'r_a', 'points');
    const left = element<HTMLInputElement>('<input type="range" min="0" max="10">'), right = element<HTMLSelectElement>('<select><option>1</option><option>3</option><option>7</option><option>9</option></select>');
    a.bind(left); b.bind(right);
    await settle();
    void a.set(7); void b.set(9); void a.set(1);
    await settle(); await settle();
    const stored = d.table.get('r_a')!.points;
    expect([a.value, b.value, Number(left.value), Number(right.value)]).toEqual([stored, stored, stored, stored]);
    expect([a.status, b.status]).toEqual(['synced', 'synced']);
  });

  it('a read that started before a write settled never shows the old value again', async () => {
    const d = door(ROWS);
    const s = d.session({ may: () => true });
    const done = cell(s, 'r_a', 'done');
    await settle();
    const seen: unknown[] = [];
    done.on('change', (value) => seen.push(value));
    s.state.readDelay = 20;
    // Another reader's write wakes a slow read of the old row; this reader's write lands while it is in flight.
    expect(await cell(d.session({ may: () => true }), 'r_a', 'points').set(4)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await done.set(true)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 80));
    await settle();
    expect(seen).toEqual([true]);
    expect(done.value).toBe(true);
  });

  it('binds radio groups, selects, text and date inputs and af-change elements to their typed value', async () => {
    const d = door(ROWS);
    const s = d.session({ may: () => true });
    const group = element<HTMLFieldSetElement>('<fieldset><input type="radio" name="stage" value="todo"><input type="radio" name="stage" value="done"></fieldset>');
    const date = element<HTMLInputElement>('<input type="date">'), text = element<HTMLInputElement>('<input>');
    const toggle = element<HTMLElement & { checked: boolean }>('<af-switch></af-switch>');
    const stage = cell(s, 'r_a', 'stage'), due = cell(s, 'r_a', 'due'), title = cell(s, 'r_a', 'title'), done = cell(s, 'r_a', 'done');
    stage.bind(group); due.bind(date); title.bind(text); done.bind(toggle);
    await settle();
    const [todo, finished] = group.querySelectorAll('input');
    expect([todo!.checked, finished!.checked, date.value, text.value, toggle.checked]).toEqual([true, false, '2026-12-01', 'Write', false]);
    finished!.checked = true; finished!.dispatchEvent(new Event('change', { bubbles: true }));
    date.value = ''; date.dispatchEvent(new Event('change', { bubbles: true }));
    text.value = 'Write it'; text.dispatchEvent(new Event('change', { bubbles: true }));
    toggle.dispatchEvent(new CustomEvent('af-change', { bubbles: true, detail: { value: true } }));
    await settle();
    expect(d.table.get('r_a')).toMatchObject({ stage: 'done', due: null, title: 'Write it', done: true });
    expect(toggle.checked).toBe(true);
    // A remote change does not overwrite text someone is still typing.
    text.focus(); text.value = 'Write it now';
    expect(await cell(d.session({ may: () => true }), 'r_a', 'title').set('Other')).toBe(true);
    await settle();
    expect(text.value).toBe('Write it now');
  });

  it('a page that cannot write here (outside the app) binds read-only, says why, and still shows the value', async () => {
    const d = door(ROWS);
    const s = d.session({ may: () => true, readOnly: 'This site shows pages read-only.' });
    const box = element<HTMLInputElement>('<input type="checkbox">');
    const done = cell(s, 'r_b', 'done');
    done.bind(box);
    await settle();
    expect([done.status, done.reason, box.disabled, box.checked]).toEqual(['readonly', 'This site shows pages read-only.', true, true]);
  });

  it('asking for one cell twice answers the same object until it is destroyed', () => {
    const s = door(ROWS).session({ may: () => true });
    const first = s.cells.cell('tasks', 'r_a', 'done');
    expect(s.cells.cell('tasks', 'r_a', 'done')).toBe(first);
    first.destroy();
    const again = s.cells.cell('tasks', 'r_a', 'done');
    expect(again).not.toBe(first);
    again.destroy();
  });

  it('refuses what it cannot bind, and names that are not a table and a column', () => {
    const s = door(ROWS).session({ may: () => true });
    const value = cell(s, 'r_a', 'done');
    expect(() => value.bind(element('<div></div>'))).toThrow(/@afbin\/collab/);
    expect(() => s.cells.cell('tasks', 'not-a-row', 'done')).toThrow(/@afbin\/collab/);
    expect(() => s.cells.cell('', 'r_a', 'done')).toThrow(/@afbin\/collab/);
  });
});
