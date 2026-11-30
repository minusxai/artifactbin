---
name: page-speed
description: "Read before writing a page's scripts, data regions or images: what paints first, sized placeholders, which hosted module costs what and how to load it, and images that keep their space."
---
## Read first

A page is fast when its reader sees the point before anything loads: the title, the lead, the
headings, the findings and the layout are HTML, and scripts only fill in data. Every starter in
`examples/` is built this way; copy its shape rather than rebuilding the page from script.

- **Words in the HTML.** Write the title, lead, section headings, labels, finding headings and
  every sentence you already know as markup. A number that comes from a query is an element of
  its own (`<dd data-fill="orders" aria-busy="true">…</dd>`) that a script fills in; a heading
  never waits for a query, and `<title>` and `<h1>` say the same name.
- **Each region on its own.** Give every data region a reserved size before it loads
  (`af-chart{display:block;min-height:…}` near its `height`, a placeholder bar for a number)
  so nothing below it moves when it arrives. Fill each one as soon as its own query answers,
  never after all of them: `examples/csv-dashboard.mjs` and `codebase-report.mjs` fill a text
  once the sources it reads have answered, and say in a status line which one failed.
- **Native components.** `af-chart` (its SQL, Vega-Lite, theme, sizing, states and a values
  table), `af-data-table` (sortable rows over SQL), `af-slide-deck` (rail, keys, present,
  print) and the controls are built, themed and tested: use them, and write your own only for
  what they cannot do. A chart's own rows (`af-chart-ready`'s `detail.rows`) feed any text or
  table that needs them, so one statement is never read twice.
- **Ask for the aggregate.** SQL groups, counts and bins; a chart draws tens or hundreds of
  rows, never one per record (a scatter of thousands of points is a binned one). A filter
  reruns only the queries that read its value.
- **Heavy modules where they are used.** A static `import` at the top of a page script runs
  before any of it; a module needed only after a click, an answer or a scroll is loaded there:
  `const {mount} = await import('@afbin/pele-flowchart');`. The runtime and components are
  small; the libraries are not.

## What each module costs

Compressed (brotli) as the platform serves them; each loads once per reader, then from cache:

| Module | Size | Load it |
|---|---|---|
| `@afbin/apollo`, `@afbin/state` | 3 KB, 6 KB | at the top, as starters do |
| `@afbin/chart` | 13 KB, then vega 164 KB and vega-lite 75 KB when a chart draws | at the top of a page with charts |
| `@afbin/data-table`, `@afbin/slide-deck` | 13 KB, 6 KB | at the top where used |
| `@afbin/collab` | 23 KB | when someone opens a field to type |
| `@afbin/pele-flowchart` (one diagram type) | 54 KB | where the diagram draws |
| `@afbin/pele` (every diagram type) | 216 KB | only for several types at once |
| `@afbin/three` | 169 KB | where the scene draws |
| `@afbin/deck-gl` | 251 KB | where the map draws; a few places are a bar chart, not a map |
| `@afbin/highlight` | 18 KB | where code is shown |

Charts below the first screen still draw at once: an export or image capture waits only for a
chart that is drawing, so one held back until it scrolls into view would export blank.

## Images

An image keeps its space and costs only what it shows:

```html
<img src="/a/IMAGE_ID/raw" alt="Garden beds after the harvest" width="1200" height="800"
  loading="lazy" decoding="async" style="width:100%;height:auto">
```

- `width` and `height` are the file's own pixels: the browser reserves the box from their ratio
  before a byte arrives, so the text under it never jumps. CSS may still size it
  (`width:100%;height:auto`).
- `loading="lazy"` for every image below the first screen; never on the image at the top,
  which should arrive first.
- Upload it at about twice the width it shows at (a 600 px column: 1,200 px wide), as WebP or
  JPEG for photos and PNG or SVG for drawings, never a 4,000 px original.
- Uploaded images (`/a/ID/raw`) travel into a downloaded copy ([runtime](runtime.md#portable-images)); an inline
  `<svg viewBox>` with `width:100%;height:auto` keeps its ratio the same way.

## Check it

`node scripts/check.mjs` names console errors, overflow and unreadable text; it does not time
the page. Look at the first screenshot: the title and the words must be there, with each data
region either drawn or holding its place.
