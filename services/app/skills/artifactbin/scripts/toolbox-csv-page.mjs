/**
 * Internal: the page new-page.mjs writes for a CSV: examples/csv-dashboard.html with this CSV's
 * link, title, words (a stat per number column, an af-chart per chart, every word a [bracketed]
 * draft) and the DATA queries and texts they read, over only this CSV's columns.
 * Used by: new-page.mjs, new-page-toolbox.test.ts.
 */
const htmlText = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const quote = text => `'${String(text).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
/** A column's name for readers: words, capitalised. */
const label = column => {
  const words = column.replace(/[_-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};
/** A column in SQL: bare when it is a plain name, else double-quoted. */
const sqlName = column => /^[a-z_][a-z0-9_]*$/i.test(column) ? column :
  `"${column.replace(/"/g, '""')}"`;
/** Coordinates are numbers but neither summed nor charted as one: a map variation names them. */
export const COORDINATE = /^(lat(itude)?|lon|lng|long|longitude)$/i;
/** The text columns, in order: the first is what DATA groups by. */
export const texts = (columns, numbers) => columns.filter(column => !numbers.includes(column) &&
  !COORDINATE.test(column));
/** A column read in a text and a key in DATA: plain when it is a name, else quoted. */
const plain = column => /^[A-Za-z_]\w*$/.test(column);
const prop = column => plain(column) ? '.' + column : `[${quote(column)}]`;
const key = column => plain(column) ? column : quote(column);
/** The DATA block for these columns: SQL queries and texts, every word a [bracketed] draft. */
function dataBlock(name, columns, numbers) {
  const x = texts(columns, numbers)[0] ?? columns[0];
  const shown = numbers.slice(0, 3), first = numbers[0], by = `by_${x.replace(/\W+/g, '_')}`;
  const sums = cols => cols.map(col => `sum(${sqlName(col)}) as ${sqlName(col)}`).join(', ');
  const totals = `select count(*) as row_count${shown.length ? ', ' + sums(shown) : ''} ` +
    `from ${name}`;
  // One query per chart: each af-chart runs its own.
  const grouped = col => `select ${sqlName(x)}, ${sums([col])} from ${name} ` +
    `group by ${sqlName(x)} order by ${sqlName(x)}`;
  const stat = col => `    ${key(col)}: h => h.fmt(h.one('totals')${prop(col)}),`;
  const lead = first ? `\`[\${h.fmt(h.one('totals')${prop(first)})} ` +
    `${label(first).toLowerCase()} across \${h.one('totals').row_count} rows.]\`` :
    "`[${h.one('totals').row_count} rows.]`";
  return ['window.DATA = {',
    '  queries: {',
    `    totals: ${quote(totals)},`,
    ...shown.slice(0, 2).map(col => `    ${key(`${col}_${by}`)}: ${quote(grouped(col))},`),
    '  },',
    '  texts: {',
    `    lead: h => ${lead},`,
    ...shown.map(stat),
    "    reading: h => `[What the reader should take from these ${h.one('totals').row_count} " +
      "rows.]`,",
    '  },', '};'].join('\n');
}
/** The page body for these columns: its words, a stat per number, a bar chart of the first two. */
function mainBlock(title, columns, numbers) {
  const x = texts(columns, numbers)[0] ?? columns[0], by = `by_${x.replace(/\W+/g, '_')}`;
  const field = (col, type, title) => `{"field":${JSON.stringify(col)},"type":"${type}",` +
    `"title":${JSON.stringify(title)}}`;
  const stat = col => [`<div><dt class="t-label muted">[Total ${htmlText(label(col)
    .toLowerCase())}]</dt>`, `<dd class="t-numeral" data-fill="${col}" aria-busy="true">…</dd>` +
    '</div>'];
  const chart = col => [
    `<section><h2 class="t-title">[${htmlText(`${label(col)} by ${x}`)}]</h2>`,
    `<af-chart data-query="${htmlText(`${col}_${by}`)}" label="${htmlText(`${label(col)} by ` +
      label(x).toLowerCase())}"><script type="application/json">`,
    `{"mark":"bar","encoding":{"x":${field(x, 'nominal', label(x))},`,
    ` "y":${field(col, 'quantitative', label(col))},"tooltip":[`,
    ` ${field(x, 'nominal', label(x))},`, ` ${field(col, 'quantitative', label(col))}]}}`,
    '</script></af-chart></section>'];
  return ['<main>', '<p class="t-label muted">[Kicker]</p>',
    `<h1 class="t-display-l">${htmlText(title)}</h1>`,
    '<p class="lead t-body-l" data-fill="lead" aria-busy="true">Counting…</p>',
    '<div class="bar t-body-s">',
    '<p id="status" class="muted" role="status" aria-live="polite">',
    'Loading the linked dataset…</p>',
    '</div>', '', '<dl class="stats">', ...numbers.slice(0, 3).flatMap(stat), '</dl>', '',
    '<div class="charts">', ...numbers.slice(0, 2).flatMap(chart), '</div>', '',
    '<section class="note"><h2 class="t-title">[How to read this]</h2>',
    '<p data-fill="reading" aria-busy="true">…</p></section>', '</main>'].join('\n');
}
/** The starter with this CSV's link, DATA, body and title in place of the sample's. */
export function fill(starter, {title, name, columns, numbers}) {
  const start = starter.indexOf('window.DATA = {'), end = starter.indexOf('\n};', start) + 3;
  const body = starter.indexOf('<main>'), close = starter.indexOf('</main>') + 7;
  const sample = /data-af-name="(\w+)"/.exec(starter)?.[1];
  return (starter.slice(0, start) + dataBlock(name, columns, numbers) + starter.slice(end, body) +
    mainBlock(title, columns, numbers) + starter.slice(close))
    .replace(`data-af-name="${sample}" href="./${sample}.csv"`, `data-af-name="${name}" ` +
      `href="./${name}.csv"`)
    .replace(/<title>\[[^\]<]+\]<\/title>/, `<title>${htmlText(title)}</title>`);
}
