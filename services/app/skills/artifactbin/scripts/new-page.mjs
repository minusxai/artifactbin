/** Command: a page computed from a CSV (examples/csv-dashboard.html) set up in one call. */
export const DESCRIPTION = `Set up a page computed from a CSV in one call: a dashboard, report or
chart page. Copies the CSV into the project as NAME.csv; copies examples/csv-dashboard.html as
index.html, its renderer csv-dashboard.mjs and its steps file as steps.mjs; links the CSV by its
path and writes the page for this CSV's columns (a stat per number column, an af-chart per
number column by the first text column, and the DATA queries and texts they read), with
[bracketed] words for you to write. Nothing is sent to the server.
Usage: node scripts/new-page.mjs --data FILE.csv --title NAME [--artifact ID] [--dir DIR]
Flags: --data FILE.csv the rows (a header line, then one row per line); --title NAME the page's
  name, for <title>; --artifact ID an existing page this one replaces (a rebuild: the printed
  publish command publishes over it); --dir DIR the project directory (default: the current one;
  created when missing). Common: --server ORIGIN, --json, --output FILE, --help.
Examples:
  node scripts/new-page.mjs --data sales.csv --title "Revenue by region"
  node scripts/new-page.mjs --data coffee.csv --title "Coffee at a small startup" --artifact Ab12Cd
Gotchas: a rerun is safe: the page, renderer and steps file are kept, never overwritten; only
  the CSV copy takes the rows passed. See references/datasets.md for CSV republication.
  NAME is the file's name made a table name (Q1 sales.csv → q1_sales). The output
  names what the page draws and how to change it with your columns; steps.mjs needs no edits.
Exit: 0 ok; 1 failed; 2 invalid (the one next step is printed). Results never contain
  credentials.`;

import path from 'node:path';
import {homedir} from 'node:os';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {runTool,ToolError,optionalFile} from './toolbox-client.mjs';
import {publishStep} from './toolbox-source.mjs';
import {COORDINATE, fill, texts} from './toolbox-csv-page.mjs';

const EXAMPLES = new URL('../examples/', import.meta.url);
const USAGE = 'node scripts/new-page.mjs --data FILE.csv --title NAME';
const resolve = (base, file) => path.resolve(base, String(file).replace(/^~(?=$|[\\/])/,
  homedir()));
const nameOf = file => {
  const name = path.basename(file).replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9]+/g,
    '_').replace(/^_+|_+$/g, '');
  return /^[a-z]/.test(name) ? name.slice(0, 40) : 'rows';
};

function parse(text) {
  const cells = line => [...line.matchAll(/("([^"]|"")*"|[^,]*)(,|$)/g)].slice(0, -1)
    .map(m => m[1].replace(/^"|"$/g, '').replace(/""/g, '"').trim());
  const lines = text.split(/\r?\n/).filter(line => line.trim());
  return {columns: cells(lines[0] ?? ''), rows: lines.slice(1).map(cells)};
}
async function create(file, bytes) {
  try { await writeFile(file, bytes, {flag: 'wx'}); return true; } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
}
/** What the written page shows, in this CSV's names: what the agent keeps or changes. */
function draws(columns, numbers, rows) {
  const x = texts(columns, numbers)[0] ?? columns[0];
  return `DATA's SQL queries compute a total per number column (${numbers.slice(0, 3)
    .join(', ') || 'none'}) and ${numbers.slice(0, 2).map(y => `${y} summed per ${x}`)
    .join(' and ') || 'nothing'}; the page shows a lead, those totals and an <af-chart> bar ` +
    `chart of each, which lists its values (${rows.length} rows).`;
}
/** The usual changes, written with this CSV's own columns and a real value; the deeper ones
 * (panels, heatmap, linked filters, bins, two numbers) as examples/csv-dashboard.html has them. */
function variations(columns, numbers, rows) {
  const x = texts(columns, numbers)[0] ?? columns[0];
  const other = texts(columns, numbers).find(column => column !== x);
  const y = numbers[0] ?? columns[1] ?? x, y2 = numbers[1];
  const at = col => rows[0]?.[columns.indexOf(col)] ?? '';
  const lat = columns.find(col => /^lat(itude)?$/i.test(col));
  const lon = columns.find(col => /^(lon|lng|long|longitude)$/i.test(col));
  const deeper = [other && `a small panel per ${other}: {"facet":{"field":"${other}"},` +
      '"columns":4,"spec":{…the chart…}}',
    other && `a heatmap of ${x} by ${other}: "mark":"rect", y the ${other}, colour the number`,
    other && `charts that filter each other: <select data-filter="${other}">, ` +
      `data-filter="${other}" on a chart of ${other}, and where ($${other} is null or ` +
      `${other} = $${other}) in the other queries`,
    numbers.length && `the spread of ${y}: bars of count(*) per bin, cast(${y} / 10 as int) * ` +
      '10, grouped in SQL',
    y2 && `${y2} against ${y}: points of avg(${y}) per bin of ${y2}, grouped in SQL, never a ` +
      'point per row'];
  return [`one line: "mark":"line"`, other && `a line or bar per ${other}: select and group by ` +
    `${other} in the query, then "color":{"field":"${other}"}`,
    other && `only some rows: where ${other} = '${at(other)}' in the query`,
    `one value per ${x} as given: a query without sum or group by`,
    'no value table: table="false" on the af-chart', 'no stats or section: delete their HTML',
    `a number for one ${x} in a text: a query with sum(${y}) where ${x} = '${at(x)}', read as ` +
    `h.one(name).${y}`, 'another dataset: link it and join it in SQL',
    lat && lon && `a map (${lat}, ${lon}): references/maps.md, deck.gl imported where it draws`,
    'and, as examples/csv-dashboard.html draws them: ' + deeper.filter(Boolean).join(', ')]
    .filter(Boolean).join('; ');
}
export async function newPageCommand({values, positionals}, options = {}) {
  const title = String(values.title ?? positionals.join(' ')).trim()
    .replace(/^\[(.*)\]$/, '$1').trim();
  if (!title) throw new ToolError('missing_title', 'The page needs a name.', 2, 'Run ' + USAGE);
  if (values.data === undefined) throw new ToolError('missing_data', 'The page needs its rows.',
    2, 'Pass the CSV: ' + USAGE);
  const base = options.cwd ?? process.cwd(), dir = resolve(base, values.dir ?? '.');
  const source = resolve(base, values.data), name = nameOf(source), file = name + '.csv';
  const csv = await readFile(source, 'utf8').catch(error => {
    if (error.code !== 'ENOENT' && error.code !== 'EISDIR') throw error;
    throw new ToolError('data_not_found', `No CSV file at ${values.data}.`, 2,
      `Pass the CSV's path: ${USAGE}`);
  });
  const {columns, rows} = parse(csv);
  if (!rows.length) throw new ToolError('data_empty', `${values.data} has no data rows.`, 2,
    'Pass a CSV with a header line and at least one row.');
  const numbers = columns.filter((_, i) => rows.every(row => row[i] === '' ||
    Number.isFinite(Number(row[i]))) && rows.some(row => row[i] !== ''));
  const measures = numbers.filter(column => !COORDINATE.test(column));
  await mkdir(dir, {recursive: true});
  const at = name => path.join(dir, name), created = [], kept = [], updated = [];
  const starter = await readFile(new URL('csv-dashboard.html', EXAMPLES), 'utf8');
  const steps = await readFile(new URL('csv-dashboard-steps.mjs', EXAMPLES));
  const renderer = await readFile(new URL('csv-dashboard.mjs', EXAMPLES));
  for (const [file2, bytes] of [['index.html', fill(starter, {title, name, columns,
    numbers: measures})], ['csv-dashboard.mjs', renderer], ['steps.mjs', steps]]) {
    (await create(at(file2), bytes) ? created : kept).push(file2);
  }
  // The copy is the dataset's source: it always takes the rows passed.
  const copy = await optionalFile(at(file));
  if (!copy) { await writeFile(at(file), csv); created.push(file); }
  else if (copy.toString('utf8') !== csv) { await writeFile(at(file), csv); updated.push(file); }
  else kept.push(file);
  const publish = await publishStep(at('index.html'), 'index.html', values.artifact);
  return {project: dir, title, created, kept, updated,
    dataset: {file, name, rows: rows.length, columns, numbers},
    note: `index.html links ${file} (${rows.length} rows) as ${name} and is titled ` +
      `${JSON.stringify(title)}; its first publish creates the ${name} dataset, and a later ` +
      `publish after ${file} changes updates that same dataset.`,
    draws: draws(columns, measures, rows), next: 'Next: in index.html write its [bracketed] ' +
      'words (the HTML and DATA.texts) and keep the stats, charts and sections the request ' +
      'needs (each chart an <af-chart> over a DATA query); it can do the ' +
      `layout asked for: ${variations(columns, measures, rows)}; then ${publish} && ` +
      'node scripts/check.mjs index.html --steps steps.mjs'};
}
await runTool('new-page', import.meta.url, newPageCommand);
