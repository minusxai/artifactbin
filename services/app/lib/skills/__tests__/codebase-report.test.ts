/**
 * examples/codebase-report.html runs as a page over the three tables the codebase command gathers
 * (commits, files, imports): jsdom runs its renderer (codebase-report.mjs) with the hosted modules stubbed, each DATA
 * query a watched `sql` statement and each <af-chart sql> its own read, both on the real SQLite engine. Its words are
 * HTML that stand before any answer; each text fills from the sources it reads, without waiting for the others; no
 * statement is read twice; its chart specs render with marks in the pinned vega and vega-lite; Pele (loaded only
 * when the imports answer) draws its flowchart; and its own steps file passes once its [bracketed] text is written.
 */
import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';
import {afterEach, expect, it} from 'vitest';
import * as vega from 'vega';
import {compile} from 'vega-lite';
import {expressionInterpreter} from 'vega-interpreter';
import {createSqliteSql} from '@artifactbin/sql/testing';

const EXAMPLES = new URL('../../../skills/artifactbin/examples/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, EXAMPLES), 'utf8');
const json = (file: string) => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
const HOSTED = new Set(['apollo', ...Object.keys(json('../../libraries/registry.json')),
  ...(json('../../html-components/hosted.json') as {components: string[]}).components]);
const saved = {document: globalThis.document, NodeFilter: (globalThis as {NodeFilter?: unknown}).NodeFilter,
  window: (globalThis as {window?: unknown}).window};
afterEach(() => Object.assign(globalThis, saved));

type Row = Record<string, string | number>;
const table = (columns: string, lines: string[]) => {
  const names = columns.split(',');
  return lines.map((line, i) => Object.fromEntries([['_id', 'r' + i], ...line.split(',').map((value, n) =>
    [names[n]!, /^-?\d+$/.test(value) ? Number(value) : value])]) as Row);
};
const TABLES: Record<string, Row[]> = {
  commits: table('commit,date,author,area,files,added,deleted', ['c1,2026-01-05,Ada,web,3,30,2',
    'c2,2026-01-06,Bo,lib,1,5,0', 'c3,2026-01-13,Ada,web,2,10,1', 'c4,2026-01-14,Ada,lib,1,2,2',
    'c5,2026-01-15,Cy,web,1,1,0']),
  files: table('path,area,language,lines,changes,churn,authors,last_change', [
    'web/app.ts,web,TypeScript,120,3,33,2,2026-01-15', 'lib/math.ts,lib,TypeScript,40,2,9,2,2026-01-14',
    'README.md,(root),Markdown,10,0,0,0,', 'web/empty.ts,web,TypeScript,0,1,0,1,2026-01-05']),
  imports: table('source,target,source_area,target_area', ['web/app.ts,lib/math.ts,web,lib',
    'web/x.ts,lib/y.ts,web,lib', 'lib/math.ts,shared/z.ts,lib,shared', '(root),(root),(root),(root)']),
};
const engine = createSqliteSql({maxRows: 10000, timeoutMs: 5000});
const columns = (rows: Row[]) => Object.keys(rows[0]!).map(name => ({name,
  type: typeof rows[0]![name] === 'number' ? 'number' : 'string'}));
/** The page SQL door over the three linked tables: one statement's rows (with their columns), or a throw. */
async function answer(text: string): Promise<unknown[]> {
  const tables = Object.fromEntries(Object.entries(TABLES).map(([name, rows]) => [name, {columns: columns(rows), rows}]));
  const outcome = (await engine.run({tables: tables as never, queries: [{name: 'r', sql: text}], params: {}})).r!;
  if ('error' in outcome) throw Object.assign(Error(outcome.error), {code: 'validation_failed'});
  return Object.assign([...outcome.rows], {columns: outcome.columns});
}
/** The page with its [bracketed] words written: headings, the source line and DATA.texts; a chart's JSON is no starter text. */
const fill = (html: string) => html.replaceAll(/\[(\$\{[^\]]*|[A-Z][^\]]*|[^\]\n[{]* [^\]\n]*)\]/g, '$1');
/** The page as the browser runs it: its renderer module inlined. */
const page = (html: string) => html.replace('<script type="module" src="./codebase-report.mjs"></script>',
  () => `<script type="module">\n${read('codebase-report.mjs')}</script>`);

interface Page {dom: JSDOM; queries: string[]; specs: Array<{spec: Record<string, any>; rows: unknown[]}>; diagrams: string[];
  loaded: string[]; error?: unknown}
async function load(html: string, reply: typeof answer = answer): Promise<Page> {
  html = page(html);
  const scripts = [...html.matchAll(/<script type="module"[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]!);
  const dom = new JSDOM(html.replace(/<script type="module"[\s\S]*?<\/script>/g, ''), {runScripts: 'outside-only'});
  const out: Page = {dom, queries: [], specs: [], diagrams: [], loaded: []}, settled: Array<Promise<unknown>> = [];
  const sql = Object.assign((strings: readonly string[]) => ({text: strings[0]!, params: {}}),
    {watch: (statement: {text: string}, next: (rows: unknown) => unknown, error?: (e: unknown) => unknown) => {
      out.queries.push(statement.text);
      // A held answer (never, or released later) is not waited for: the page must stand without it.
      const answered = reply(statement.text), handled = answered.then(next, e => error?.(e));
      if (!HELD.has(answered)) settled.push(handled);
      return () => {};
    }});
  // <af-chart> as its contract has it: it reads its own sql, draws (a path per row), then says so with its rows.
  class AfChart extends dom.window.HTMLElement {
    connectedCallback() {
      const spec = JSON.parse(this.querySelector('script[type="application/json"]')!.textContent!);
      this.setAttribute('aria-busy', 'true');
      sql.watch({text: this.getAttribute('sql')!}, rows => {
        // As the element does: an empty answer shows "No rows" and sends no event, only aria-busy cleared.
        this.removeAttribute('aria-busy');
        if (!(rows as unknown[]).length) return;
        out.specs.push({spec, rows: rows as unknown[]});
        this.insertAdjacentHTML('beforeend', `<svg><g class="mark-rect">${'<path></path>'.repeat((rows as unknown[]).length)}</g></svg>`);
        this.setAttribute('data-af-chart', 'ready');
        this.dispatchEvent(new dom.window.CustomEvent('af-chart-ready', {detail: {view: null, rows}}));
      }, e => this.dispatchEvent(new dom.window.CustomEvent('af-chart-error', {detail: {message: (e as Error).message}})));
    }
  }
  dom.window.customElements.define('af-chart', AfChart);
  Object.assign(dom.window, {reportError: (e: unknown) => { out.error = e; }, stubs: {sql, load: async (name: string) => {
    out.loaded.push(name);
    return {mount: (host: HTMLElement, source: string, options: {onRender(): void}) => {
      out.diagrams.push(source);host.innerHTML = '<svg><g class="edge"></g></svg>';queueMicrotask(() => options.onRender());
      return {destroy() {}};
    }};
  }}});
  try {
    for (const script of scripts) {
      const body = script.replace(/^import .*$/gm, '').replaceAll(/import\('@afbin\/([\w-]+)'\)/g, "stubs.load('$1')");
      await dom.window.eval(`(async()=>{const {sql}=stubs;${body}})()`);
    }
    for (let seen = -1; seen !== settled.length;) { seen = settled.length; await Promise.all(settled); await new Promise(r => setTimeout(r, 0)); }
  } catch (error) {
    out.error = error;
  }
  return out;
}
/** Runs the steps file over the loaded page with a stub `page`; the passing labels or the first failure. */
async function steps(dom: JSDOM, source: string) {
  const labels: string[] = [];
  Object.assign(globalThis, {document: dom.window.document, NodeFilter: dom.window.NodeFilter, window: dom.window});
  const stub = {evaluate: async (fn: () => unknown) => fn(),
    waitForFunction: async (fn: () => unknown) => { if (!fn()) throw Error('timed out'); }};
  const step = async (label: string, fn: () => Promise<void>) => { await fn(); labels.push(label); };
  try {
    await new (Object.getPrototypeOf(async function () {}).constructor)('page', 'step', source)(stub, step);
    return {labels, failure: null as string | null};
  } catch (error) {
    return {labels, failure: (error as Error).message};
  }
}
/** Answers the test holds back: load returns without waiting for them. */
const HELD = new WeakSet<Promise<unknown>>();
const hold = <T,>(promise: Promise<T>) => { HELD.add(promise); return promise; };
const text = (p: Page, name: string) => p.dom.window.document.querySelector(`[data-fill="${name}"]`)?.textContent;
const charts = (p: Page) => [...p.dom.window.document.querySelectorAll('af-chart')];

it('imports only hosted @afbin modules, Pele only where it draws, and no chart engine of its own', () => {
  const html = read('codebase-report.html'), script = read('codebase-report.mjs');
  expect(html).toContain('<meta name="artifactbin:design-system" content="drafting">');
  expect(html).not.toContain('core.js');
  const names = [...(html + script).matchAll(/(?:from|import)\s*\(?\s*['"]@afbin\/([a-z0-9-]+)['"]/g)].map(m => m[1]!);
  expect(names).toEqual(['apollo', 'chart', 'data-table', 'pele-flowchart']);
  for (const name of names) expect(HOSTED.has(name), name).toBe(true);
  expect(script).toContain("await import('@afbin/pele-flowchart')");
});

it('paints its words before any query answers, every number a placeholder holding its place', async () => {
  const p = await load(read('codebase-report.html'), () => hold(new Promise(() => {})));
  const doc = p.dom.window.document;
  expect(doc.querySelector('h1')!.textContent).toBe('[How this codebase changes]');
  expect([...doc.querySelectorAll('main h2, main h3')].map(h => h.textContent).slice(0, 3))
    .toEqual(['Findings', '[Change concentrates in a few large files]', '[A few people make most changes]']);
  expect([...doc.querySelectorAll('[data-fill]')].every(el => el.getAttribute('aria-busy') === 'true')).toBe(true);
  expect(p.loaded).toEqual([]);
  // A chart and the diagram keep their height while they draw.
  const style = (selector: string) => p.dom.window.getComputedStyle(doc.querySelector(selector)!);
  expect(style('af-chart').minHeight).toBe('362px');expect(style('#diagram').minHeight).toBe('320px');
});

it('computes every number with sql, each source read once, and fills each text from its own sources', async () => {
  const p = await load(fill(read('codebase-report.html')));
  expect(p.error).toBeUndefined();
  const doc = p.dom.window.document, data = (p.dom.window as unknown as {DATA: Record<string, any>}).DATA;
  // One statement per DATA query and per chart, as written: a chart's rows feed the texts that read them, never a second read.
  const statements = [...Object.values(data.queries) as string[], ...charts(p).map(c => c.getAttribute('sql')!)];
  expect([...p.queries].sort()).toEqual([...statements].sort());
  expect(new Set(p.queries).size).toBe(p.queries.length);
  expect(doc.querySelector('#status')!.textContent).toBe(`Computed ${statements.length} queries from the linked datasets.`);
  expect(text(p, 'lead')).toBe('5 commits by 3 people changed this 4-file codebase since 2026-01-05; most of the risk sits in a handful of files.');
  // Findings first, each from its source's first row: the hottest file (a chart's own rows), the main author, the
  // busiest import between areas (the (root) placeholder row left out) and the busiest Monday-start week.
  expect(text(p, 'hotspot')).toBe('web/app.ts changed in 3 commits and is 120 lines long: review, test and split it first.');
  expect(text(p, 'people')).toBe('Ada made 60% of the 5 commits; the grid shows areas only one person knows.');
  expect(text(p, 'coupling')).toBe('web imports lib in 2 places, the thickest arrow in the diagram.');
  expect(text(p, 'pace')).toBe('The busiest week, from 2026-01-12, had 3 commits.');
  expect(text(p, 'method')).toContain('5 commits without merges (2026-01-05 to 2026-01-15) and 4 tracked text files in 3 areas');
  expect([...doc.querySelectorAll('[data-fill]')].every(el => el.getAttribute('aria-busy') === 'false')).toBe(true);
  // The charts' rows as their SQL answered them.
  const [hotspots, grid, weekly] = p.specs;
  expect(hotspots!.rows.map(row => [(row as Row).path, (row as Row).lines, (row as Row).commits])).toEqual([['web/app.ts', 120, 3], ['lib/math.ts', 40, 2]]);
  expect(grid!.rows.map(row => `${(row as Row).author} ${(row as Row).area} ${(row as Row).commits}`)).toEqual(['Ada lib 1', 'Ada web 2', 'Bo lib 1', 'Cy web 1']);
  expect([...weekly!.rows]).toEqual([{week: '2026-01-05', commits: 2, lines_changed: 37}, {week: '2026-01-12', commits: 3, lines_changed: 16}]);
  for (const {spec} of p.specs) for (const field of spec.encoding.tooltip) expect(field.title, JSON.stringify(field)).toBeTruthy();
  // The diagram: Pele loaded once its rows came, one node per area, one arrow per imports row; its values in the table.
  expect(p.loaded).toEqual(['pele-flowchart']);
  expect(p.diagrams).toEqual(['flowchart LR\n  a0["web"]\n  a1["lib"]\n  a2["shared"]\n  a0 -->|2| a1\n  a1 -->|1| a2']);
  expect(doc.querySelector('#diagram')!.getAttribute('data-drawn')).toBe('2');
  expect((doc.querySelector('#imports-table') as unknown as {data: {rows: unknown[]}}).data.rows).toHaveLength(2);
});

it('fills each text as soon as its own sources answer: a slow query holds only the texts that read it', async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const p = await load(fill(read('codebase-report.html')), sql => /from imports/.test(sql) ? hold(held.then(() => answer(sql))) : answer(sql));
  expect(text(p, 'lead')).toMatch(/^5 commits/);expect(text(p, 'hotspot')).toMatch(/^web\/app\.ts/);
  expect(p.dom.window.document.querySelector('[data-fill="coupling"]')!.getAttribute('aria-busy')).toBe('true');
  expect(p.dom.window.document.querySelector('#status')!.textContent).toBe('');
  release();await new Promise(r => setTimeout(r, 10));
  expect(text(p, 'coupling')).toMatch(/^web imports lib/);
});

it('finishes when a chart answers no rows: the texts that read it say what is missing', async () => {
  const p = await load(fill(read('codebase-report.html')).replace('where changes > 0 and', 'where changes < 0 and'));
  expect(p.dom.window.document.querySelector('#status')!.textContent).toBe('Computed 8 queries from the linked datasets.');
  expect(text(p, 'lead')).toMatch(/^5 commits/);
  expect((await steps(p.dom, read('codebase-report-steps.mjs'))).failure).toMatch(/^texts without a number: hotspot/);
});

it('hands Vega-Lite specs the pinned libraries render with marks: points, cells and a line', async () => {
  const p = await load(fill(read('codebase-report.html')));
  const marks = [];
  for (const {spec, rows} of p.specs) {
    const view = new vega.View(vega.parse(compile({...spec, data: {values: rows}} as never).spec, undefined, {ast: true}),
      {renderer: 'none', expr: expressionInterpreter as never});
    const svg = await view.toSVG();
    view.finalize();
    marks.push(/class="mark-(symbol|rect|line)[^"]*"[^>]*>\s*<path/.exec(svg)?.[1]);
  }
  expect(marks).toEqual(['symbol', 'rect', 'line']);
});

it('passes its own steps once written, and names the starter text, a broken chart and a read failure', async () => {
  const source = read('codebase-report-steps.mjs'), html = fill(read('codebase-report.html'));
  const passed = await steps((await load(html)).dom, source);
  expect(passed.failure).toBeNull();
  expect(passed.labels).toEqual(['page computed its 8 queries from the datasets', 'every finding and text states a number',
    'every chart draws marks and the diagram draws its arrows', 'no [placeholders] or stray text left']);
  const template = await steps((await load(read('codebase-report.html'))).dom, source);
  expect(template.failure).toContain('starter text left: "[How this codebase changes]"');
  const broken = await load(html.replace('sum(added + deleted) as lines_changed', 'sum(added + removed) as lines_changed'));
  expect((await steps(broken.dom, source)).failure).toBe('no query answered: no such column: removed');
  const failed = await load(html, async () => { throw Object.assign(Error('Dataset not found'), {code: 'not_found'}); });
  expect(failed.dom.window.document.querySelector('#status')!.textContent).toBe('Dataset not found');
  expect((await steps(failed.dom, source)).failure).toBe('no query answered: Dataset not found');
});

it('keeps a [segment] in a file path, which is not starter text', async () => {
  const p = await load(fill(read('codebase-report.html')).replace('Codebase report · repo name', 'Codebase report · app/[id]'));
  expect(p.dom.window.document.querySelector('#source')!.textContent).toContain('app/[id]');
  expect((await steps(p.dom, read('codebase-report-steps.mjs'))).failure).toBeNull();
});
