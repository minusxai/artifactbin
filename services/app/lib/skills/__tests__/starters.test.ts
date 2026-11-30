/**
 * The installed starters (skills/artifactbin/examples/*.html) run as pages: each imports only hosted `@afbin/<name>`
 * modules, a heavy one only where it is used; their words are HTML that stand before any answer; the data-driven ones,
 * filled with the sample CSV (examples/gen-deliveries.mjs) through a stubbed `@afbin/apollo` `sql` tag whose
 * statements run on the real SQLite engine, take every number from SQL (never summing rows in script, never reading
 * every row for a chart), draw every chart with an <af-chart> (a stand-in answers its query through the same stubbed
 * `sql`) whose spec names those values with titled tooltips, and pass their own copy-unchanged steps files. Every spec
 * is then compiled and rendered headless by the pinned vega and vega-lite packages through the element's own plan
 * (lib/viz/chart-plan), as the page's no-eval interpreter would.
 */
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';
import {afterEach, expect, it, vi} from 'vitest';
import * as vega from 'vega';
import {compile} from 'vega-lite';
import {expressionInterpreter} from 'vega-interpreter';
import {createSqliteSql} from '@artifactbin/sql/testing';
import {createChartView, planChart} from '@/lib/viz/chart-plan';
import {trackerFeatures, trackerFiles} from '../../../skills/artifactbin/scripts/toolbox-tracker.mjs';
/** A condition wait's bound (vi.waitFor's own default is 1 s): the condition decides; this only names one that never came. */
const WAIT_MS = 20_000;

const EXAMPLES = new URL('../../../skills/artifactbin/examples/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, EXAMPLES), 'utf8');
/** The hosted names a page may import: the runtime's apollo and collab, the library registry and the hosted components. */
const json = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const HOSTED = new Set(['apollo', 'state', 'collab', ...Object.keys(json('../../libraries/registry.json')),
  ...(json('../../html-components/hosted.json') as {components: string[]}).components]);
/** A starter with its [Bracketed text] written in: a capital then a lower-case letter or space, or a `${…}` sentence. */
const fill = (html: string) => html.replaceAll(/\[([A-Z][a-z ][^\]]*|\$\{[^\]]*)\]/g, '$1');
const saved = {document: globalThis.document, NodeFilter: (globalThis as {NodeFilter?: unknown}).NodeFilter,
  window: (globalThis as {window?: unknown}).window};
afterEach(() => Object.assign(globalThis, saved));

/** The sample CSV (the generator's output) as the generated API returns it: numbers typed, every row with its `_id`. */
const NUMBERS = new Set(['hour', 'lat', 'lon', 'distance_km', 'minutes', 'amount']);
const [HEADER, ...LINES] = execFileSync(process.execPath, [fileURLToPath(new URL('gen-deliveries.mjs', EXAMPLES))],
  {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim().split('\n');
const ROWS = LINES.map((line, index) => Object.fromEntries([['_id', 'r' + index], ...line.split(',').map((cell, i) => {
  const name = HEADER!.split(',')[i]!;
  return [name, NUMBERS.has(name) ? Number(cell) : cell];
})])) as Array<{_id: string; date: string; hour: number; city: string; lat: number; lon: number; category: string;
  distance_km: number; minutes: number; amount: number}>;

interface Page {dom: JSDOM; queries: string[]; variables: Array<Record<string, any>>;
  charted: Array<{spec: Record<string, any>; rows: Array<Record<string, unknown>>}>;
  writes: Array<{text: string; params: Record<string, unknown>}>; loaded: string[];
  watches: Array<() => Promise<unknown>>; error?: unknown; signIn?: (state: SignIn) => void; settled: Array<Promise<unknown>>;
  clicks: Map<string, (event: unknown, item: unknown) => void>; held: number}
/** An answer that never comes: a dataset that never answers. */
const NEVER = new Promise<never>(() => {});
/** What the stubbed `sql` answers for one statement (its text with `$p0`… for each `${…}`, and those values): a read's
 *  rows, a write's {affected, returning}, or a throw (the page shows its message). */
type Answer = (text: string, params: Record<string, unknown>) => unknown;
/** What the stubbed `watchUploadContext` says about the reader: the page's frame's sign-in hint. */
type SignIn = 'signed-in' | 'signed-out' | 'read-only';

/** A page's own local module scripts (`<script type="module" src="./x.mjs">`) inlined, as the browser runs them. */
const inline = (html: string) => html.replace(/<script type="module" src="\.\/([\w-]+\.mjs)"><\/script>/g,
  (_, name: string) => `<script type="module">\n${read(name)}</script>`);
/** Everything a starter runs: its HTML and its local modules. */
const source = (name: string) => inline(read(name));

type TrackerAccess = (ids: string[]) => {insert: string; rows: {update: string; delete: boolean}[]};
/**
 * Loads a starter in jsdom: the module scripts (local ones inlined) run in order with `@afbin/*` imports replaced by
 * stubs (a dynamic `import()` recorded in `loaded`). `answer` is what the stubbed `sql` returns for a statement and
 * `signedIn` the reader's sign-in hint.
 */
async function load(html: string, answer: Answer, signedIn: SignIn = 'signed-out', access: TrackerAccess =
  ids => ({insert: 'allowed', rows: ids.map(() => ({update: 'allowed', delete: true}))})): Promise<Page> {
  html = inline(html);
  const scripts = [...html.matchAll(/<script type="module"[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]!);
  const dom = new JSDOM(html.replace(/<script type="module"[\s\S]*?<\/script>/g, ''), {runScripts: 'outside-only', url: 'https://page.test/'});
  const page: Page = {dom, queries: [], variables: [], charted: [], writes: [], watches: [], settled: [], clicks: new Map(), loaded: [], held: 0};
  // The sql tag as the runtime builds it: every value bound as $p0, $p1…; a statement runs each time it is awaited.
  const run = async (text: string, params: Record<string, unknown>) => {
    page.queries.push(text);page.variables.push(params);
    if (/^\s*(?:insert|update|delete)\b/i.test(text)) page.writes.push({text, params});
    const result = answer(text, params);
    if (result === NEVER) page.held++;
    return result;
  };
  const sql = Object.assign((strings: readonly string[], ...values: unknown[]) => {
    const params: Record<string, unknown> = {};
    let text = strings[0]!;
    values.forEach((value, i) => { params['p' + i] = value; text += '$p' + i + strings[i + 1]; });
    return {text, params, then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => run(text, params).then(ok, bad)};
  }, {
    writeAccess: async (_link: string, {ids}: {ids: string[]}) => access(ids),
    // A watch answers once here (no dataset changes in jsdom), even after its stop: the page must drop a superseded
    // answer itself. `rerun` stands for a dataset change. The page's handler is awaited by `load` and `settle`.
    watch: (statement: {text: string; params: Record<string, unknown>}, next: (rows: unknown) => unknown, error?: (e: unknown) => unknown) => {
      const once = () => run(statement.text, statement.params).then(next, e => error?.(e));
      // An answer that never comes (NEVER) is not waited for: the page must stand without it.
      const held = page.held, first = once();
      page.watches.push(once);if (page.held === held) page.settled.push(first);
      return () => {};
    }});
  const store = (initial: Record<string, unknown>) => { let doc = initial; const listeners = new Set<(s: unknown) => void>();
    return {getState: () => doc, subscribe: (l: (s: unknown) => void) => { listeners.add(l); return () => listeners.delete(l); },
      setState: async (partial: unknown) => { doc = {...doc, ...(typeof partial === 'function' ? partial(doc) : partial)}; listeners.forEach(l => l(doc)); }}; };
  // <af-chart> as its contract has it: its spec is `chart` when set, else its JSON child; its rows come from `query`
  // (set again to re-query; a newer query's rows win), its `sql` attribute or the spec's own values. It draws (a path
  // per row), sets data-af-chart="ready" and sends af-chart-ready with its view and rows, its table listing them.
  class AfChart extends dom.window.HTMLElement {
    chartValue?: Record<string, any>; drawn?: Record<string, any>; epoch = 0; rows: Array<Record<string, unknown>> | null = null;
    statement: {text: string; params: Record<string, unknown>} | null = null;
    get chart() { return this.chartValue ?? JSON.parse(this.querySelector('script[type="application/json"]')?.textContent || '{}'); }
    set chart(spec: Record<string, any>) { this.chartValue = spec; if (this.rows) this.draw(this.rows); }
    get query() { return this.statement; }
    set query(statement: {text: string; params: Record<string, unknown>} | null) {
      if (!statement) return;
      this.statement = statement; const mine = ++this.epoch; this.removeAttribute('data-af-chart');this.setAttribute('aria-busy', 'true');
      sql.watch(statement, rows => { if (mine === this.epoch) this.draw(rows as Array<Record<string, unknown>>); },
        e => this.dispatchEvent(new dom.window.CustomEvent('af-chart-error', {detail: {message: (e as Error).message}})));
    }
    connectedCallback() {
      if (this.hasAttribute('sql')) sql.watch({text: this.getAttribute('sql')!, params: {}}, rows => this.draw(rows as never),
        e => this.dispatchEvent(new dom.window.CustomEvent('af-chart-error', {detail: {message: (e as Error).message}})));
      else if (this.chart.data?.values) queueMicrotask(() => this.draw(this.chart.data.values));
    }
    draw(rows: Array<Record<string, unknown>>) {
      // As the element does: an empty answer shows "No rows" and sends no event, only aria-busy cleared.
      if (!rows.length) { this.rows = null;this.removeAttribute('data-af-chart');this.removeAttribute('aria-busy');return; }
      this.rows = rows;this.removeAttribute('aria-busy');
      this.drawn = {...this.chart, data: {values: rows}};
      page.charted.push({spec: this.chart, rows});
      this.querySelectorAll('svg,.af-chart-values').forEach(n => n.remove());
      const cells = (row: Record<string, unknown>) => Object.values(row).map(v => `<td>${v}</td>`).join('');
      this.insertAdjacentHTML('beforeend', `<svg><g class="mark-rect">${'<path></path>'.repeat(rows.length)}</g></svg>` +
        `<details class="af-chart-values"><table>${rows.map(row => `<tr>${cells(row)}</tr>`).join('')}</table></details>`);
      this.setAttribute('data-af-chart', 'ready');
      const view = {addEventListener: (type: string, listener: (event: unknown, item: unknown) => void) => {
        if (type === 'click') page.clicks.set(this.dataset.query ?? this.id, listener); }};
      this.dispatchEvent(new dom.window.CustomEvent('af-chart-ready', {detail: {view, rows}}));
    }
  }
  dom.window.customElements.define('af-chart', AfChart);
  const stateBlock = dom.window.document.querySelector('[data-af="state"]')?.textContent;
  // No page code reaches the network here: a starter reads and writes only through `sql`.
  dom.window.fetch = (async () => { throw new TypeError('Failed to fetch'); }) as never;
  // A live text that opens synced and types nothing (collab's own tests drive real sessions).
  const collab = {text: () => ({status: 'synced', on() {}, destroy() {}, bind: () => ({destroy() {}})})};
  Object.assign(dom.window, {reportError: (e: unknown) => { page.error = e; }, stubs: {
    apollo: {sql, onResolverChange: () => ({unsubscribe() {}}),
      // As the runtime's: the current hint at once, then each change.
      watchUploadContext: (listener: (context: {state: SignIn; scope: string}) => void) => {
        page.signIn = state => listener({state, scope: state}); listener({state: signedIn, scope: signedIn}); return {unsubscribe() {}}; }},
    state: store(stateBlock ? JSON.parse(stateBlock) : {}),
    load: async (name: string) => { page.loaded.push(name); return name === 'collab' ? {collab} : {}; }}});
  try {
    for (const script of scripts) {
      const body = script.replace(/^import .*$/gm, '').replaceAll(/import\('@afbin\/([\w-]+)'\)/g, "stubs.load('$1')");
      await dom.window.eval(`(async()=>{const {state}=stubs,{sql,onResolverChange,watchUploadContext}=stubs.apollo;${body}})()`);
    }
    await settle(page);
  } catch (error) {
    page.error = error;
  }
  return page;
}
/** A dataset change: every watch the page started runs again, and the page handles the answers. */
async function rerun(page: Page) { page.settled.push(...page.watches.map(once => once())); await settle(page); }
/** Waits until every answer the page asked for so far has been handled, including watches a handler started. */
async function settle(page: Page) {
  for (let seen = -1; seen !== page.settled.length;) { seen = page.settled.length; await Promise.all(page.settled); await new Promise(resolve => setTimeout(resolve, 0)); }
}

/** Runs a steps file over the loaded page with a stub `page`; returns the passing labels or the first failure. */
async function steps(dom: JSDOM, source: string): Promise<{labels: string[]; failure: string | null}> {
  const doc = dom.window.document, labels: string[] = [];
  Object.assign(globalThis, {document: doc, NodeFilter: dom.window.NodeFilter, window: dom.window});
  const locator = (selector: string): Record<string, unknown> => ({count: async () => doc.querySelectorAll(selector).length,
    textContent: async () => doc.querySelector(selector)?.textContent ?? '', waitFor: async () => {},
    click: async () => { const target = doc.querySelector(selector) as HTMLElement | null; if (!target) throw Error('no element ' + selector); target.click(); },
    fill: async (value: string) => { const target = doc.querySelector(selector) as HTMLInputElement | null; if (!target) throw Error('no element ' + selector); target.value = value; },
    // As Playwright's: set the value, then the change event the page listens for.
    selectOption: async (value: string) => { const target = doc.querySelector(selector) as HTMLSelectElement | null; if (!target) throw Error('no element ' + selector);
      target.value = value; target.dispatchEvent(new dom.window.Event('change', {bubbles: true})); },
    allTextContents: async () => [...doc.querySelectorAll(selector)].map(n => n.textContent ?? ''),
    isVisible: async () => !!doc.querySelector(selector) && !(doc.querySelector(selector) as HTMLElement).hidden,
    locator: (inner: string) => locator(selector + ' ' + inner), first: () => locator(selector), nth: () => locator(selector)});
  // Text anywhere in the page; a reload keeps this page as it is (persistence is check.mjs's to show).
  const getByText = (text: string): Record<string, unknown> => ({first: () => getByText(text),
    count: async () => doc.body.textContent!.includes(text) ? 1 : 0,
    waitFor: async () => { if (!doc.body.textContent!.includes(text)) throw Error('no text ' + text); }});
  const evaluate = async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg);
  const page = {evaluate, mainFrame: () => ({evaluate}), locator, getByRole: () => locator('button'), keyboard: {press: async () => {}},
    getByText, title: async () => doc.title, reload: async () => {},
    url: () => 'http://127.0.0.1:4100/index.html', viewportSize: () => ({width: 1280, height: 800}),
    // Polls like Playwright's, for a few ticks: a click's answer arrives on a later task.
    waitForFunction: async (fn: (arg: unknown) => unknown, arg: unknown) => {
      // On the condition, as Playwright's does; the bound only names a condition that never came.
      await vi.waitFor(() => { if (!fn(arg)) throw Error('timed out'); }, { timeout: 10_000, interval: 2 });
    }};
  const step = async (label: string, fn: () => Promise<void>) => { await fn(); labels.push(label); };
  try {
    await new (Object.getPrototypeOf(async function () {}).constructor)('page', 'step', source)(page, step);
    return {labels, failure: null};
  } catch (error) {
    return {labels, failure: (error as Error).message};
  }
}

const engine = createSqliteSql({maxRows: 10000, timeoutMs: 5000});
const COLUMNS = ['_id', ...HEADER!.split(',')].map(name => ({name, type: NUMBERS.has(name) ? 'number' : 'string'}));
/** One statement over TABLES on the SQL engine, as the page SQL door runs a read: its rows (with `columns`), or a throw. */
async function runSql(text: string, params: Record<string, unknown>, tables: Record<string, {columns: unknown[]; rows: unknown[]}>) {
  const outcome = (await engine.run({tables: tables as never, queries: [{name: 'r', sql: text}], params: params as never})).r!;
  if ('error' in outcome) throw Object.assign(Error(outcome.error), {code: 'validation_failed'});
  return Object.assign([...outcome.rows], {columns: outcome.columns});
}
/** The page SQL door over the sample: the dataset `deliveries`, every `${…}` bound. */
const sqlAnswer = (rows: ReadonlyArray<Record<string, unknown>> = ROWS): Answer => (text, params) =>
  runSql(text, params, {deliveries: {columns: COLUMNS, rows: rows as unknown[]}});
/** Numbers as the page formats them in this locale. */
const fmt = (n: number, digits = 0) => n.toLocaleString(undefined, {minimumFractionDigits: digits, maximumFractionDigits: digits});

it('imports only hosted @afbin modules from every starter, a heavy one only where it is used', () => {
  for (const name of ['csv-dashboard.html', 'deck.html', 'report.html', 'tracker.html']) {
    const names = [...source(name).matchAll(/(?:from|import)\s*\(?\s*['"]@afbin\/([a-z0-9-]+)['"]/g)].map(m => m[1]!);
    expect(names.length, name).toBeGreaterThan(0);
    for (const imported of names) expect(HOSTED.has(imported), `${name} imports @afbin/${imported}`).toBe(true);
  }
  // Live typing loads when someone opens an entry; no starter loads a map library to draw a few dots.
  expect(source('tracker.html')).toContain("await import('@afbin/collab')");
  expect(source('tracker.html')).not.toMatch(/^import .*@afbin\/collab/m);
  for (const name of ['csv-dashboard.html', 'deck.html']) expect(source(name), name).not.toMatch(/@afbin\/(?:deck-gl|vega|vega-lite)['"]/);
});

it('draws every chart with <af-chart> and the deck with <af-slide-deck>, never by hand', () => {
  for (const name of ['csv-dashboard.html', 'deck.html']) {
    const html = source(name);
    expect(html, name).toContain("import '@afbin/chart'");
    expect(html, name).not.toMatch(/createElementNS|new vega\.View|IntersectionObserver|addEventListener\('keydown'/);
  }
  expect(source('deck.html')).toContain("import '@afbin/slide-deck'");
});

it('paints every starter\'s words before any script or query: title, headings and labels are HTML', async () => {
  for (const name of ['csv-dashboard.html', 'deck.html', 'report.html', 'tracker.html']) {
    const doc = new JSDOM(read(name)).window.document, h1 = doc.querySelector('h1')?.textContent ?? '';
    expect(h1.trim(), name).not.toBe('');
    // A tracker's groups are its rows' own headings; its labels and groups are HTML.
    expect(doc.querySelectorAll(name === 'tracker.html' ? 'label span, option' : 'h2').length, name).toBeGreaterThan(0);
  }
  // A dashboard whose dataset never answers still shows its words, each number a placeholder holding its place.
  const page = await load(read('csv-dashboard.html'), () => NEVER);
  const doc = page.dom.window.document;
  expect(doc.querySelector('h1')!.textContent).toBe('[Courier deliveries, December to May]');
  expect([...doc.querySelectorAll('.stats dt')].map(dt => dt.textContent)).toEqual(['[Deliveries]', '[Order value, €]', '[Average minutes]', '[Within 45 minutes]']);
  expect([...doc.querySelectorAll('[data-fill]')].every(el => el.getAttribute('aria-busy') === 'true')).toBe(true);
});

type Chart = HTMLElement & {drawn: Record<string, any>; query: {text: string; params: Record<string, unknown>}};
const dataOf = (page: Page) => (page.dom.window as unknown as {DATA: {queries: Record<string, string>; texts: Record<string, unknown>}}).DATA;
/** The <af-chart> over DATA query `name`, and what it last drew: its spec with its query's rows as `data.values`. */
const chartOf = (page: Page, name: string) => page.dom.window.document.querySelector(`af-chart[data-query="${name}"]`) as unknown as Chart;
const drawn = (page: Page, name: string) => chartOf(page, name).drawn;
const total = (values: Array<Record<string, any>>, key = 'orders') => values.reduce((sum, v) => sum + v[key], 0);
const text = (page: Page, name: string) => page.dom.window.document.querySelector(`[data-fill="${name}"]`)?.textContent;
const countBy = (rows: typeof ROWS, key: 'category' | 'city') => {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row[key], (counts.get(row[key]) ?? 0) + 1);
  return counts;
};
/** Picks `value` in the filter select `key`, as a reader would, and waits for the answers. */
async function choose(page: Page, key: string, value: string) {
  const select = page.dom.window.document.querySelector(`select[data-filter="${key}"]`) as HTMLSelectElement;
  select.value = value;select.dispatchEvent(new page.dom.window.Event('change'));
}

it('fills the csv dashboard from its DATA queries, each one sql statement read once, every chart an aggregate', async () => {
  const page = await load(read('csv-dashboard.html').replace('ref:DATASET_ID', 'ref:Ab12Cd34'), sqlAnswer());
  expect(page.error).toBeUndefined();
  const doc = page.dom.window.document, data = dataOf(page);
  // One statement per DATA query (a chart's run by its <af-chart>), its $filters bound values (never text); no
  // row is paged into script and no statement is read twice.
  const names = Object.keys(data.queries);
  expect([...page.queries].sort()).toEqual(names.map(name => {let i = 0;return data.queries[name]!.replace(/\$[A-Za-z_]\w*/g, () => '$p' + i++);}).sort());
  for (const query of page.queries) expect(query).not.toMatch(/offset|\$(?!p\d)/);
  expect(page.variables.flatMap(v => Object.values(v)).every(v => v === null)).toBe(true);
  expect(doc.querySelector('#status')!.textContent).toBe(`Computed ${names.length} queries from the linked dataset.`);
  // Every number on the page comes from the queries.
  const onTime = ROWS.filter(row => row.minutes <= 45).length / ROWS.length * 100;
  expect(text(page, 'lead')).toContain(`${fmt(ROWS.length)} deliveries; ${fmt(onTime)}%`);
  expect(text(page, 'orders')).toBe(fmt(ROWS.length));
  expect(text(page, 'on_time')).toBe(fmt(onTime) + '%');
  expect(text(page, 'reading')).toMatch(/^\[Each extra kilometre adds about 3\.\d minutes/);
  // A chart for each question: a weekly trend over 26 whole weeks...
  const weekly = drawn(page, 'weekly');
  expect(weekly.mark).toBe('line');expect(weekly.data.values).toHaveLength(26);
  expect(weekly.data.values[0]).toMatchObject({week: '2025-12-01'});expect(total(weekly.data.values)).toBe(ROWS.length);
  // ...breakdowns largest first, each picking its filter with a pointer on its marks...
  const categories = [...countBy(ROWS, 'category')].sort((a, b) => b[1] - a[1]);
  expect(drawn(page, 'categories').data.values.map((v: {category: string; orders: number}) => [v.category, v.orders])).toEqual(categories);
  expect(drawn(page, 'categories').mark).toMatchObject({type: 'bar', cursor: 'pointer'});
  expect(drawn(page, 'cities').data.values).toHaveLength(8);
  // ...one small panel per city, a day-by-hour heatmap with every cell, and bins of minutes...
  const monthly = drawn(page, 'monthly');
  expect(monthly.facet).toMatchObject({field: 'city'});expect(monthly.data.values).toHaveLength(8 * 6);
  const hours = drawn(page, 'hours'), hoursSeen = [...new Set(ROWS.map(row => row.hour))];
  expect(hours.mark).toBe('rect');expect(hours.data.values).toHaveLength(hoursSeen.length * 7);
  expect([...new Set(hours.data.values.map((v: {weekday: string}) => v.weekday))]).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
  const bins = drawn(page, 'minutes').data.values.map((v: {minutes_from: number}) => v.minutes_from);
  expect(bins).toEqual([...bins].sort((a, b) => a - b));expect(total(drawn(page, 'minutes').data.values)).toBe(ROWS.length);
  // ...and two numbers per delivery as half-kilometre bins, never a point per row.
  const distance = drawn(page, 'distance').data.values;
  expect(distance.length).toBeLessThan(25);expect(total(distance)).toBe(ROWS.length);
  // Titled tooltips everywhere; the theme, sizes and container are <af-chart>'s, never the spec's.
  for (const {spec} of page.charted) {
    for (const field of spec.encoding?.tooltip ?? spec.spec.encoding.tooltip) expect(field.title, JSON.stringify(field)).toBeTruthy();
    expect(spec.config).toBeUndefined();expect(spec.width).toBeUndefined();
  }
  // The filter selects list what their picking chart shows, so the keyboard picks what a click does.
  expect([...doc.querySelectorAll('select[data-filter="category"] option')].map(o => o.textContent)).toEqual(['Every category', ...categories.map(([name]) => name)]);
});

it('links its charts: a pick reruns only the queries that read it, as a bound value, and picking again clears it', async () => {
  const page = await load(fill(read('csv-dashboard.html')), sqlAnswer());
  const doc = page.dom.window.document, meals = ROWS.filter(row => row.category === 'Meals'), data = dataOf(page);
  const before = page.queries.length;
  await choose(page, 'category', 'Meals');
  expect(doc.querySelector('#status')!.textContent).toBe('Computing…');
  await settle(page);
  // Only the queries that read $category ran again, Meals bound; the picking chart's own query did not.
  const reading = Object.keys(data.queries).filter(name => data.queries[name]!.includes('$category'));
  expect(page.queries.length - before).toBe(reading.length);
  expect(page.variables.slice(before).every(v => Object.values(v).includes('Meals'))).toBe(true);
  expect(reading).not.toContain('categories');
  expect(text(page, 'orders')).toBe(fmt(meals.length));
  expect(total(drawn(page, 'weekly').data.values)).toBe(meals.length);
  // A filtered heatmap keeps its grid, the empty cells zero.
  expect(drawn(page, 'hours').data.values.some((v: {orders: number}) => v.orders === 0)).toBe(true);
  // The picking chart still shows every category, the picked one highlighted.
  expect(drawn(page, 'categories').data.values).toHaveLength(4);
  expect(drawn(page, 'categories').encoding.opacity.condition.test).toBe('datum["category"]==="Meals"');
  // A click on a city bar picks its city as well: both filters apply, and the category breakdown follows the city.
  page.clicks.get('cities')!(null, {datum: {city: 'Utrecht', orders: 1}});
  await settle(page);
  expect((doc.querySelector('select[data-filter="city"]') as HTMLSelectElement).value).toBe('Utrecht');
  expect(text(page, 'orders')).toBe(fmt(meals.filter(row => row.city === 'Utrecht').length));
  const utrecht = countBy(ROWS.filter(row => row.city === 'Utrecht'), 'category');
  expect(drawn(page, 'categories').data.values.map((v: {orders: number}) => v.orders).sort()).toEqual([...utrecht.values()].sort());
  // Every-city in the select clears the city; a click on the picked bar clears the category.
  await choose(page, 'city', '');await settle(page);
  page.clicks.get('categories')!(null, {datum: {category: 'Meals', orders: meals.length}});
  await settle(page);
  expect(text(page, 'orders')).toBe(fmt(ROWS.length));
  expect(drawn(page, 'categories').encoding.opacity).toBeUndefined();
  expect(doc.querySelector('#status')!.textContent).toMatch(/^Computed/);
});

it('drops a superseded answer: the last pick wins even when an earlier pick answers later', async () => {
  const answer = sqlAnswer();
  // The Meals answer is held until the Groceries pick has been answered and drawn: it answers strictly later.
  let releaseMeals!: () => void;
  const mealsHeld = new Promise<void>(resolve => { releaseMeals = resolve; });
  const page = await load(fill(read('csv-dashboard.html')), async (text, params) => {
    if (Object.values(params).includes('Meals')) await mealsHeld;
    return answer(text, params);
  });
  await choose(page, 'category', 'Meals');await choose(page, 'category', 'Groceries');
  const groceries = fmt(ROWS.filter(row => row.category === 'Groceries').length);
  await vi.waitFor(() => expect(text(page, 'orders')).toBe(groceries), { timeout: WAIT_MS });
  releaseMeals();
  await settle(page);
  expect(text(page, 'orders')).toBe(groceries);
  expect(total(drawn(page, 'weekly').data.values)).toBe(ROWS.filter(row => row.category === 'Groceries').length);
});

it('finishes when a chart\'s query answers no rows: the chart says so and every other number still fills', async () => {
  const empty = fill(read('csv-dashboard.html')).replace("group by week order by week", "having count(*) > 100000 order by week");
  const page = await load(empty, sqlAnswer());
  expect(chartOf(page, 'weekly').hasAttribute('data-af-chart')).toBe(false);
  expect(page.dom.window.document.querySelector('#status')!.textContent).toBe(`Computed ${Object.keys(dataOf(page).queries).length} queries from the linked dataset.`);
  expect(text(page, 'orders')).toBe(fmt(ROWS.length));
  // A filter that empties a chart still finishes.
  await choose(page, 'category', 'Meals');await settle(page);
  expect(page.dom.window.document.querySelector('#status')!.textContent).toMatch(/^Computed/);
});

it('shows a dataset read failure in the status line and a dash for its numbers, never figures', async () => {
  const page = await load(read('csv-dashboard.html'), () => { throw Object.assign(Error('Dataset not found'), {code: 'not_found'}); });
  expect(page.error).toBeUndefined();
  expect(page.dom.window.document.querySelector('#status')!.textContent).toBe('Dataset not found');
  expect(text(page, 'orders')).toBe('—');
  expect(page.charted).toHaveLength(0);
});

it('passes its own unchanged steps once filled, and names starter text, an empty chart and an unlinked filter', async () => {
  const source = read('csv-dashboard-steps.mjs');
  const filled = fill(read('csv-dashboard.html'));
  const page = await load(filled, sqlAnswer());
  const result = await steps(page.dom, source);
  expect(result.failure).toBeNull();
  expect(result.labels).toEqual(['page computed its 9 queries from the dataset', 'every chart draws marks and every text states a number',
    'picking a City filters the other charts; clearing restores them', 'no [placeholders] or stray text left']);
  const template = await load(read('csv-dashboard.html'), sqlAnswer());
  expect((await steps(template.dom, source)).failure).toContain('replace every [bracketed] part');
  const empty = await load(filled.replace("group by week order by week", "having count(*) > 100000 order by week"), sqlAnswer());
  expect((await steps(empty.dom, source)).failure).toMatch(/charts or texts with no data: weekly/);
  // Queries that ignore $city: picking a city changes nothing else, and the step says which parameter to read.
  const unlinked = await load(filled.replaceAll(/\(\$city is null or (d\.)?city = \$city\)/g, '($city is null or 1)'), sqlAnswer());
  expect((await steps(unlinked.dom, source)).failure).toBe('picking Amsterdam changed no other chart: do the other queries read $city?');
});

it('draws a deck chart from its own values, or from a linked dataset through its sql', async () => {
  // Without a dataset the deck sends no query: each chart draws the values in its JSON.
  const plain = await load(read('deck.html'), sqlAnswer());
  expect(plain.error).toBeUndefined();
  expect(plain.queries).toEqual([]);
  expect(plain.charted.map(c => c.rows.length)).toEqual([3, 4]);
  // A chart that names a linked dataset's columns reads them with its sql, one aggregate statement.
  const withData = read('deck.html').replace('<af-chart label="Customers by quarter, cumulative" height="230">',
    '<af-chart label="Minutes by hour" height="230" sql="select hour as x, sum(minutes) as y from deliveries group by hour order by hour">');
  const page = await load(withData, sqlAnswer());
  expect(page.queries).toEqual(['select hour as x, sum(minutes) as y from deliveries group by hour order by hour']);
  const byHour = [...new Set(ROWS.map(row => row.hour))].sort((a, b) => a - b)
    .map(hour => ({x: hour, y: ROWS.filter(row => row.hour === hour).reduce((sum, row) => sum + row.minutes, 0)}));
  expect([...page.charted.at(-1)!.rows]).toEqual(byHour);
});

it('hands Vega-Lite specs that the pinned libraries compile and render with marks, in every data starter', async () => {
  const [dashboard, deck] = [await load(read('csv-dashboard.html'), sqlAnswer()), await load(read('deck.html'), sqlAnswer())];
  const charted = [...dashboard.charted, ...deck.charted];
  expect(charted).toHaveLength(9);
  const engines = {compile, parse: vega.parse, View: vega.View, expressionInterpreter} as never;
  for (const {spec, rows} of charted) {
    const {data: _own, ...rest} = spec as {data?: unknown};
    const plan = planChart(engines, {spec: rest, engine: 'vega-lite'}, rows as never, {width: 640, height: 320}, 'light');
    const view = createChartView(engines, plan.vegaSpec, rows as never, {renderer: 'none', width: 640, height: 320,
      facetLayout: plan.facetLayout});
    const svg = await view.toSVG();
    view.finalize();
    expect(svg, JSON.stringify(spec.mark ?? spec.spec?.mark ?? spec.layer)).toMatch(/class="mark-(?:rect|line|symbol|text)[^"]*"[^>]*>\s*<path/);
  }
});

/** A tracker preset as new-app.mjs writes it, its [bracketed] text filled. */
const tracker = async (preset: 'tasks' | 'list') =>
  fill((await trackerFiles(trackerFeatures({preset}), {preset}))['index.html']!);
type Entry = {id: string; name: string; grp: string; note: string; by: string | null};
/** The tracker's statements on the SQL engine over the dataset `entries` (its group sizes and total counted there). */
const trackerAnswer = (entries: Entry[]): Answer => (text, params) => {
  if (/^\s*(?:insert|update|delete)/i.test(text)) return {affected: 1, returning: []};
  const rows = entries.map(({id, name, grp, note, by}) => ({_id: id, name, grp, note, created_by: by, description: null}));
  const columns = ['_id', 'name', 'grp', 'note', 'created_by', 'description'].map(name => ({name, type: 'string' as const}));
  return runSql(text, params, {entries: {columns, rows}});
};

it('shows add, edit and remove independently for the current reader and refreshes them when policy changes', async () => {
  const entries = [{id: 'a1', name: 'Ada', grp: 'First choice', note: 'gloves', by: 'usr_me'},
    {id: 'b2', name: 'Bo', grp: 'Second choice', note: '', by: 'usr_other'},
    {id: 'c3', name: 'Cy', grp: 'A shift since renamed', note: '', by: null}];
  let revoked = false;
  const signedIn = await load(await tracker('list'), trackerAnswer(entries), 'signed-in', ids => ({
    insert: revoked ? 'denied' : 'conditional',
    rows: ids.map(id => ({update: !revoked && id === 'a1' ? 'conditional' : 'denied', delete: !revoked && id === 'b2'})),
  }));
  expect(signedIn.error).toBeUndefined();
  const doc = signedIn.dom.window.document, ids = (suffix: string) =>
    [...doc.querySelectorAll(`[data-af-id$="${suffix}"]`)].map(n => (n as HTMLElement).dataset.afId);
  expect((doc.querySelector('#add') as HTMLFormElement).hidden).toBe(false);
  expect(ids('-edit')).toEqual(['entry-a1-edit']);
  expect(ids('-remove')).toEqual(['entry-b2-remove']);
  // Counts are SQL's: one per listed group, and an entry whose group is no longer listed counts under Other.
  expect(doc.querySelector('[data-af-id="group-first-choice-count"]')?.textContent).toBe('1');
  expect(doc.querySelector('[data-af-id="group-third-choice-empty"]')?.textContent).toBe('Nothing yet.');
  expect(doc.querySelector('[data-af-id="group-other-count"]')?.textContent).toBe('1');
  expect(doc.querySelector('#status')?.textContent).toBe('3 so far.');
  // One watched statement: the rows with their group sizes, the listed groups a bound value.
  expect(signedIn.queries).toHaveLength(1);
  expect(signedIn.queries[0]).toMatch(/count\(\*\) over \(partition by case when grp in \(select value from json_each\(\$p0\)\)/);
  // Signed out, or a read-only (archived) frame: no form and no controls; signed out also the sign-in prompt.
  for (const state of ['signed-out', 'read-only'] as const) {
    const guest = await load(await tracker('list'), trackerAnswer(entries), state);
    const g = guest.dom.window.document;
    expect((g.querySelector('#add') as HTMLFormElement).hidden, state).toBe(true);
    expect((g.querySelector('#signin') as HTMLElement).hidden, state).toBe(state === 'read-only');
    expect(g.querySelectorAll('[data-af-id$="-edit"],[data-af-id$="-remove"]').length, state).toBe(0);
  }
  (doc.querySelector('[data-af-id="entry-a1-edit"]') as HTMLButtonElement).click();
  expect(doc.querySelector('[data-af-id="entry-a1-form"]')).not.toBeNull();
  revoked = true;
  await rerun(signedIn);
  expect(doc.querySelector('[data-af-id="entry-a1-form"]')).toBeNull();
  expect(doc.querySelector('#lists')?.textContent).toContain('Ada');
  expect((doc.querySelector('#add') as HTMLFormElement).hidden).toBe(true);
  expect(ids('-edit')).toEqual([]);
  expect(ids('-remove')).toEqual([]);
  // Signing out on the open page takes the controls away.
  signedIn.signIn!('signed-out');
  expect((doc.querySelector('#add') as HTMLFormElement).hidden).toBe(true);
  expect(doc.querySelectorAll('[data-af-id$="-edit"],[data-af-id$="-remove"]')).toHaveLength(0);
});

it('no tracker preset calls server code', async () => {
  for (const preset of ['tasks', 'list'] as const) expect(await tracker(preset)).not.toMatch(/fetch\(|\/fn\/|tracker\.ts|APP\.limit/);
});

it('writes with sql, every value bound, and says so when the rules let a write change nothing', async () => {
  const entries = [{id: 'a1', name: 'Ada', grp: 'First choice', note: 'gloves', by: 'usr_me'}];
  let affected = 1;
  const answer = trackerAnswer(entries);
  const page = await load(await tracker('list'), (text, params) => /^\s*(?:update|delete|insert)/i.test(text) ? {affected, returning: []} : answer(text, params), 'signed-in');
  const doc = page.dom.window.document, wait = () => settle(page);
  (doc.querySelector('#add-name') as HTMLInputElement).value = 'Bea';
  doc.querySelector('#add')!.dispatchEvent(new page.dom.window.Event('submit', {cancelable: true}));
  await wait();
  expect(page.writes[0]).toEqual({text: 'insert into entries (name, grp, note) values ($p0, $p1, $p2)', params: {p0: 'Bea', p1: 'First choice', p2: ''}});
  expect(doc.querySelector('#status')?.textContent).toBe('Added Bea to First choice.');
  affected = 0;
  (doc.querySelector('[data-af-id="entry-a1-remove"]') as HTMLButtonElement).click();
  await wait();
  expect(page.writes[1]).toEqual({text: 'delete from entries where _id = $p0', params: {p0: 'a1'}});
  expect(doc.querySelector('#status')?.textContent).toMatch(/^Nothing changed: you may not change that entry/);
});

it('clears the tracker\'s rows and every control when access is refused, and says why', async () => {
  const entries = [{id: 'a1', name: 'Ada', grp: 'First choice', note: 'gloves', by: 'usr_me'}];
  let allowed = true;
  const answer = trackerAnswer(entries);
  const page = await load(await tracker('list'), (text, params) => {
    if (!allowed) throw Error('This page is no longer shared with you');
    return answer(text, params);
  }, 'signed-in');
  const doc = page.dom.window.document;
  expect(doc.querySelectorAll('[data-af-id$="-edit"]')).toHaveLength(1);
  // Access removed: the watched read is refused.
  allowed = false;await rerun(page);
  expect(doc.querySelector('#status')?.textContent).toBe('This page is no longer shared with you');
  expect(doc.querySelectorAll('[data-af-id^="entry-"]')).toHaveLength(0);
  // A failure is never drawn as empty groups.
  expect(doc.querySelector('#lists')?.textContent).not.toContain('Nothing yet.');
  expect((doc.querySelector('#add') as HTMLFormElement).hidden).toBe(true);
  expect(doc.querySelectorAll('[data-af-id$="-edit"],[data-af-id$="-remove"]')).toHaveLength(0);
});

it('keeps what someone typed into an open tracker entry when another change refreshes the list', async () => {
  const entries = [{id: 'a1', name: 'Ada', grp: 'First choice', note: 'gloves', by: 'usr_me'}];
  const page = await load(await tracker('list'), trackerAnswer(entries), 'signed-in');
  const doc = page.dom.window.document;
  (doc.querySelector('[data-af-id="entry-a1-edit"]') as HTMLButtonElement).click();
  const note = () => doc.querySelector('[data-af-id="entry-a1-note-input"]') as HTMLInputElement | null;
  note()!.value = 'typed, not saved';
  // Another reader's write: the watched read answers again.
  entries.push({id: 'b2', name: 'Bo', grp: 'First choice', note: '', by: 'usr_other'});
  await rerun(page);
  expect(note()?.value).toBe('typed, not saved');
});

it('saves an edit, a move into another group included, with one bound sql update', async () => {
  const entries = [{id: 'a1', name: 'Ada', grp: 'First choice', note: 'gloves', by: 'usr_me'}];
  const page = await load(await tracker('list'), trackerAnswer(entries), 'signed-in');
  const doc = page.dom.window.document;
  (doc.querySelector('[data-af-id="entry-a1-edit"]') as HTMLButtonElement).click();
  (doc.querySelector('[data-af-id="entry-a1-group-input"]') as HTMLSelectElement).value = 'Second choice';
  doc.querySelector('[data-af-id="entry-a1-form"]')!.dispatchEvent(new page.dom.window.Event('submit', {cancelable: true}));
  await settle(page);
  expect(page.writes).toEqual([{text: 'update entries set name = $p0, grp = $p1, note = $p2\n  where _id = $p3',
    params: {p0: 'Ada', p1: 'Second choice', p2: 'gloves', p3: 'a1'}}]);
});
