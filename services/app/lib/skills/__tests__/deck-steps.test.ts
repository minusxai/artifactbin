/**
 * The deck example's steps (skills/artifactbin/examples/deck-steps.mjs) run against slide DOM: the unedited template
 * passes, and placeholders, a missing badge and stray text outside the slides fail. A stub page hands evaluate() the jsdom
 * document; template() is examples/deck.html itself, its charts marked drawn as af-chart leaves them. The steps count the
 * page's slides and charts, and ignore a chart's own JSON, whose brackets are no placeholders.
 */
import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';
import {afterEach, expect, it} from 'vitest';

const source = readFileSync(new URL('../../../skills/artifactbin/examples/deck-steps.mjs', import.meta.url), 'utf8');
const DECK = readFileSync(new URL('../../../skills/artifactbin/examples/deck.html', import.meta.url), 'utf8');
const saved = {document: globalThis.document, NodeFilter: (globalThis as {NodeFilter?: unknown}).NodeFilter,
  window: (globalThis as {window?: unknown}).window};
afterEach(() => Object.assign(globalThis, saved));

/** Runs the steps over one page; returns the first failure, or null when every step passes. */
async function run(html: string | JSDOM, steps = source): Promise<string | null> {
  const dom = typeof html === 'string' ? new JSDOM(html) : html;
  Object.assign(globalThis, {document: dom.window.document, NodeFilter: dom.window.NodeFilter, window: dom.window});
  const locator: unknown = new Proxy({}, {get: (_, key) => key === 'count' ? async () => 1 : key === 'nth' ? () => locator : async () => {}});
  const evaluate = async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg);
  const page = {waitForFunction: async () => {}, evaluate, mainFrame: () => ({evaluate}),
    locator: () => locator, getByRole: () => locator, keyboard: {press: async () => {}}};
  const step = async (_label: string, fn: () => Promise<void>) => fn();
  try {
    await new (Object.getPrototypeOf(async function () {}).constructor)('page', 'step', steps)(page, step);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

/** examples/deck.html (after edit) as its components leave it: every chart drawn with a mark, the deck's chrome added. */
function template(edit = (html: string) => html): Promise<string | null> {
  const dom = new JSDOM(edit(DECK).replace(/<script type="module"[\s\S]*?<\/script>/g, ''));
  for (const chart of dom.window.document.querySelectorAll('af-chart')) {
    chart.setAttribute('data-af-chart', 'ready');chart.insertAdjacentHTML('beforeend', '<svg><g class="mark-rect"><path/></g></svg>');
  }
  dom.window.document.querySelector('af-slide-deck')!.insertAdjacentHTML('beforeend', CHROME);
  return run(dom, source.replace('PLACEHOLDERS_OK=false', 'PLACEHOLDERS_OK=true'));
}

/** What af-slide-deck adds around the slides: its toolbar, whose count the steps read. */
const CHROME = '<div data-af-deck-chrome="toolbar"><button aria-label="Next slide">›</button><output data-af-deck-count>1 / 1</output></div>';
const BADGE = '<p class="t-label badge">Illustrative figures</p>';
/** Runs the steps over one slide (in a deck with its chrome and, unless replaced, the badge). */
const claims = (title: string, body: string, badge = BADGE, before = '') => run(`${before}<af-slide-deck label="Pitch">` +
  `<af-slide data-af-slide id="market"><p class="t-label">04 · Market</p><h2>${title}</h2>${body}${badge}</af-slide>${CHROME}</af-slide-deck>`);

it('fails while a slide keeps a template placeholder', async () => {
  expect(await claims('[Market size in one sentence]', '<p>[placeholder]</p>')).toContain('placeholders left');
  expect(await claims('A $4.2B market', '<p>$4.2B total</p>')).toBeNull();
});

it('requires the Illustrative figures badge on every slide, even one without figures', async () => {
  expect(await claims('Why buyers switch', '<ul><li>Less manual work</li></ul>', '')).toContain('no Illustrative figures badge on market');
  expect(await claims('Why buyers switch', '<ul><li>Less manual work</li></ul>')).toBeNull();
});

it('fails on stray text outside the slides and the nav, such as a leftover "-->"', async () => {
  expect(await claims('Why buyers switch', '<ul><li>Less manual work</li></ul>', BADGE, '-->')).toContain('stray text outside the slides: "-->"');
  expect(await claims('Why buyers switch', '<ul><li>Less manual work</li></ul>')).toBeNull();
});

it('passes the unedited deck template', async () => {
  expect(await template()).toBeNull();
});

it('fails while the <title> is a starter placeholder', async () => {
  const named = (title: string) => (html: string) => html.replace('<title>[Company] pitch deck</title>', `<title>${title}</title>`);
  expect(await run(`<title>[Company] pitch deck</title><af-slide-deck><af-slide data-af-slide id="a"><h2>Hi</h2>${BADGE}` +
    `</af-slide>${CHROME}</af-slide-deck>`)).toContain('placeholders left on the page title or deck label');
  expect(await template(named('Why our onboarding takes 11 days'))).toBeNull();
});

it('names a chart that drew nothing, with what its own status line says', async () => {
  expect(await claims('A $4.2B market', '<af-chart data-af-error="validation_failed"><p class="af-chart-status">no column x</p></af-chart>'))
    .toBe('charts that did not draw: market: no column x');
  expect(await claims('A $4.2B market', '<af-chart data-af-chart="ready"><svg><g class="mark-rect"><path/></g></svg></af-chart>')).toBeNull();
});
