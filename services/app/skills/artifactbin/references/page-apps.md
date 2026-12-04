---
name: page-apps
description: "Read for a page that works like an app: screens and routes in $ values with Back and Forward, links to a screen, opening a page with values, where the page runs (seat), confirmations without confirm(), calling an external API, and embedding another page (af-embed, guest-only)."
---
## Read first

A page has one address. Keep its screen in the address's `$` values (`?$screen=detail&$id=42`),
never in a path: a path under the page is not the page wherever it is served, so a reload of it
finds nothing.

```js
import {route,seat} from '@afbin/state';
const show=({screen='home',id})=>{/* draw that screen */};
show(route.get());route.subscribe(show); // also fires on the reader's Back and Forward
const go=(link,values)=>{link.href=route.href(values); // copy and new tab work
 link.onclick=e=>{if(e.button||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;
  e.preventDefault();route.set(values,{push:true});};}; // a plain click stays in the page
go(detailLink,{screen:'detail',id:item.id});
```

- `route.get()`: this address's `$` values, by name without the `$`, as strings.
- `route.set(values,{push})`: replaces every `$` value (an empty, null or undefined one is left
  out); `push:true` adds a history entry so Back returns to the previous screen, otherwise the
  entry is replaced. Names are identifiers; values over 8 KB in total throw a `TypeError`.
- `route.subscribe(listener)`: every change, your own `set` and the reader's Back or Forward;
  returns the unsubscribe. It does not fire on the current value.
- `route.href(values)`: an absolute link to this page with exactly those values (in the app,
  its `/a/ID` address), for copying and opening elsewhere. A plain click on it reloads the whole
  page, so handle the click with `route.set` as above.

In the app, the reader's address bar, a copied link, a reload and Back all follow `route`; at
the page's own address, in `/raw` and in a download it uses that page's own history. A screen
may come back stale: fall back to the default for an unknown value. Keep the screen in `route`,
not in `state`, when a link should open it; keep private choices (a draft, a filter) in
`state`.

## Contents

- [Where the page runs](#where-the-page-runs)
- [Opening a page with values](#opening-a-page-with-values)
- [Confirmations and dialogs](#confirmations-and-dialogs)
- [Calling an external API](#calling-an-external-api)
- [Embedding another page](#embedding-another-page)

## Where the page runs

`seat()` returns where this copy runs and what its data doors can do now:

```js
const {kind,pageId,sql,writes}=seat();
// kind: 'app' (in the app at /a/ID), 'address' (its own address, or a publishing host),
// 'raw' (/a/ID/raw), 'offline' (a downloaded copy), 'preview' (scripts/serve.mjs),
// 'embed' (inside another page's af-embed: signed out, sql reads only)
if(!writes)saveButton.disabled=true;
```

`sql` is true where `sql` reads answer (the app, a publishing host's guest reads, a copy's
carried rows), `writes` only in the app (dataset rules still decide). Do not sniff `window.parent` or the runtime's
own tags.

Only on a public website, join read-only `_files(id,parent_id,title,format,url,created_at,updated_at,views,likes)` to stored datasets. Rows follow live public folders and files under the owner’s site root. Direct children have NULL parent_id. HTML and folder URLs open the website, other formats the app. Views count unique visitors per UTC day. Likes count active accepted likes. A declared link named `_files` (any case) takes precedence.

## Opening a page with values

A link with `$` values opens that screen for everyone: `route.href(...)`. A link with
`#af-state=<base64url JSON>` sets the opener's private `state` once, on the page's own address
or its app address (`/a/ID#af-state=…`); the app drops the fragment once the page has it, so a
reload keeps the reader's own state. Pages read seeded values through `state.subscribe`.

## Confirmations and dialogs

In the app and in `/raw` the page runs in a sandboxed frame that shows no browser dialogs:
`alert()` does nothing, `confirm()` returns `false` and `prompt()` returns `null` (the console
says so). Ask with `af-dialog` instead:

```html
<af-dialog id="ask"><af-dialog-content><af-dialog-title>Delete this row?</af-dialog-title>
 <af-dialog-footer><button data-answer="">Cancel</button><button data-answer="yes">Delete</button>
 </af-dialog-footer></af-dialog-content></af-dialog>
<script type="module">
import '@afbin/dialog';
const ask=document.querySelector('#ask');
const confirmed=()=>new Promise(done=>{
 ask.open=true;
 ask.onclick=e=>{const b=e.target.closest('[data-answer]');
  if(b){ask.open=false;done(!!b.dataset.answer);}};
 ask.addEventListener('af-change',e=>{if(!e.detail.value){ask.open=false;done(false);}},
  {once:true});
});
if(await confirmed())deleteRow();
</script>
```

## Calling an external API

Declare its origin, `<meta name="csp-connect" content="https://api.example.com">`, and `fetch`
it with GET: in the app and at the page's own address the browser never connects to it, so the
runtime sends the request through the page's own fetch door, which answers only once this reader
trusts the host (whoever published it does; anyone else is asked on the bar above the page) with
the body and its type, up to 5 MB within 10 s; a refusal is a JSON `{error,detail}` with a 4xx or
5xx status. Request headers, cookies and other methods never pass, and no code of yours runs on
the server: a POST, a key or a check is not something a page can do.

## Embedding another page

```html
<af-embed href="/a/ID" title="Q3 revenue"></af-embed>
<script type="module">import '@afbin/embed';</script>
```

`af-embed` shows another published page inside this one, GUEST-ONLY: exactly as a signed-out
visitor sees it, read-only, on that page's own origin. A public or unlisted page shows, sized to
its content (at most 20000 px) in this page's colour mode; its `sql` reads what its datasets let
anonymous readers read, nothing inside writes (no comments, uploads or edits), and its links open
a new tab. A private page, one shared only with people or groups, or a missing one shows a card
with `title` and an "Open page" link instead: to show a page, make it unlisted. An embedded page's
own `af-embed`, a download, a publishing host and embeds past 20 on one page show the card too.
`href` takes `/a/ID` only. Neither page's scripts can reach the other's.
