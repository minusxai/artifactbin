/**
 * Gate: A DOCUMENT'S DISCUSSION IN ANOTHER SHELL — a custom shell (APP__SHELL_FILE, scripts/fixtures/host-shell.html) on
 * the app's origin mounts a document with `/af/host.js` and `comments: true`, and gets the app's own reader chrome for it
 * (lib/html-reader/host-shell, solid/document/browser-host-comments). Three accounts, each in its own browser context:
 *
 *   1. Alice (the owner) selects words in the framed document: the frame's selection toolbar offers Comment; her
 *      comment is saved, the passage is pinned and the shell's count says 1;
 *   2. Bob (a commenter through the link), who had the page open, sees the count arrive without a reload, opens the
 *      rail in the shell's panel, reads Alice's thread and replies; Alice, rail closed, is told of one unread thread;
 *   3. Alice resolves it from her rail; Bob's count goes back to 0, live;
 *   4. Carol, signed in on a document whose link grants viewing only, selects and right-clicks: no actions are offered;
 *   5. the rail wears the shell's theme tokens, light and dark;
 *   6. Alice views a page of her group as one of its Members and back, over and again in one browser, and in two tabs at
 *      once: each mount's frame shows the page at exactly the mount's access, on that access's own origin, never blank.
 *      With comments at that role: every request for the page carries it, her comment is hers, and a reply made
 *      elsewhere arrives live through the stream read at the role.
 *
 * Boots its own production server (dist/server.mjs, `npm run build` first) with the fixture shell, unless the base it is
 * handed already serves pages and that shell.
 *
 *   node scripts/gates/gate-host-comments.mjs [base]
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromium } from './lib/browser.mjs';
import { pagesServer } from './lib/pages-server.mjs';
import { signInAccount } from './lib/account-connection.mjs';
import { createChecker } from './lib/assert.mjs';
import { sleep } from './lib/sleep.mjs';
import { startMailSink } from '../lib/mail-login.mjs';

const SHELL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/host-shell.html');
const check = createChecker('host-comments');
const stamp = Date.now().toString(36);
const isShell = async (base) => (await fetch(`${base}/a/none`).then((r) => r.text()).catch(() => '')).includes('window.hostEvents');
const server = await pagesServer(process.argv[2], 'host-comments', { env: { APP__SHELL_FILE: SHELL }, drives: isShell });
const BASE = server.app;
check.note(`server ${server.booted ? 'booted' : 'driven'} at ${BASE}`);

async function until(read, want, budgetMs = 15_000) {
  const end = Date.now() + budgetMs;
  let value;
  do { value = await read().catch(() => undefined); if (want(value)) return value; await sleep(100); } while (Date.now() < end);
  return value;
}
const sink = await startMailSink();
const account = (who) => signInAccount(BASE, { sink, email: `mxmx_test_host_comments_${who}_${stamp}@example.com` });
const [alice, bob, carol] = await Promise.all([account('alice'), account('bob'), account('carol')]);
const send = async (cookie, method, route, body) => {
  const response = await fetch(`${BASE}${route}`, { method, headers: { 'content-type': 'application/json', origin: BASE, cookie }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${method} ${route} → ${response.status} ${await response.text()}`);
  return response.json();
};
const page = (title, words) => `<!doctype html><html><head><title>${title}</title></head><body style="font:18px/1.6 sans-serif;padding:32px"><h1 data-af-id="title">${title}</h1><p data-af-id="p1">${words}</p></body></html>`;
const publish = async (title, words, linkRole) => {
  const { id } = await send(alice.cookie, 'POST', '/api/my/artifacts', { title, html: page(title, words) });
  await send(alice.cookie, 'PUT', `/api/my/artifacts/${id}/sharing`, { visibility: 'public', linkRole });
  return id;
};
const finance = await publish('Finance', 'Revenue grew forty percent in the third quarter.', 'commenter');
const memo = await publish('Memo', 'Headcount stays flat through the winter.', 'viewer');

const browser = await launchChromium();
const open = async ({ cookie }, id, viewport = { width: 1280, height: 800 }) => {
  const context = await browser.newContext({ viewport });
  await context.addCookies(cookie.split('; ').map((pair) => { const at = pair.indexOf('='); return { name: pair.slice(0, at), value: pair.slice(at + 1), url: BASE }; }));
  const tab = await context.newPage();
  tab.on('pageerror', (error) => check.note(`page error: ${error.message}`));
  await tab.goto(`${BASE}/a/${id}`);
  const frame = tab.frameLocator('#doc iframe');
  await frame.locator('[data-af-id="p1"]').waitFor({ timeout: 30_000 });
  await tab.waitForFunction(() => window.hostEvents?.some((event) => event.name === 'af-document-comments'), null, { timeout: 30_000 });
  return { tab, frame };
};
const counts = (tab) => tab.evaluate(() => window.hostEvents.filter((event) => event.name === 'af-document-comments').at(-1)?.detail);
/** Drag across the paragraph's first words, as a reader does. */
async function selectWords(tab, frame) {
  const box = await frame.locator('[data-af-id="p1"]').boundingBox();
  await tab.mouse.move(box.x + 4, box.y + box.height / 2);
  await tab.mouse.down();
  await tab.mouse.move(box.x + 190, box.y + box.height / 2, { steps: 8 });
  await tab.mouse.up();
}
const toolbar = (frame) => frame.locator('[data-mx-selection-actions]');

try {
  const A = await open(alice, finance);
  const B = await open(bob, finance);
  check((await counts(B.tab))?.open === 0, 'Bob opens the story in the shell: no comments yet');

  // 1. Alice selects and comments.
  await selectWords(A.tab, A.frame);
  check(await toolbar(A.frame).waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false), 'selecting words in the frame offers the selection toolbar');
  check(await A.frame.locator('[data-mx-selection-action="annotate"]').isVisible(), 'the toolbar offers Comment to the owner');
  await A.frame.locator('[data-mx-selection-action="annotate"]').click();
  const composer = A.tab.getByRole('textbox', { name: /comment/i }).first();
  await composer.waitFor({ timeout: 10_000 });
  await A.tab.keyboard.type('Is this forty or forty-one?');
  await A.tab.keyboard.press('ControlOrMeta+Enter');
  check((await until(() => counts(A.tab), (c) => c?.open === 1))?.open === 1, 'the comment is saved and the shell\'s count says 1');
  const thread = await A.tab.evaluate(() => window.hostEvents.find((event) => event.name === 'af-document-thread' && event.detail.id)?.detail.id);
  check(typeof thread === 'string', `the shell is told which thread opened (${thread})`);
  // The frame paints the commented words (its annotation overlay: a highlight or marks, lib/html-runtime/bridge/annotations).
  check(await until(() => A.frame.locator('[data-af="annotation-overlay"]').evaluate((overlay) => overlay.childElementCount), (n) => n > 0) > 0, 'the commented passage is painted in the frame');
  check(await A.tab.getByRole('button', { name: /^Open annotation conversation by .*, 1 message$/ }).first().waitFor({ timeout: 10_000 }).then(() => true, () => false), 'its mark sits at the frame\'s edge, drawn by the module over the shell');

  // 2. Bob sees it live, opens the rail in the shell's panel and replies.
  check((await until(() => counts(B.tab), (c) => c?.open === 1))?.open === 1, 'Bob\'s count goes to 1 without a reload');
  await B.tab.click('#comments');
  const panel = B.tab.locator('#panel');
  const rail = panel.getByLabel('Annotation sidebar', { exact: true });
  check(await rail.waitFor({ timeout: 10_000 }).then(() => true, () => false), 'the comments rail opens inside the shell\'s panel');
  check(await rail.getByText('Is this forty or forty-one?').isVisible(), 'Bob reads Alice\'s comment there');
  await rail.getByLabel('Open annotation thread').first().click();
  const reply = rail.getByRole('textbox', { name: 'Reply to annotation', exact: true }).first();
  await reply.waitFor({ timeout: 10_000 });
  await reply.fill('Forty-one, per the ledger.');
  await rail.getByRole('button', { name: 'Send reply', exact: true }).click();
  check(await until(() => A.tab.evaluate(() => window.hostEvents.filter((event) => event.name === 'af-document-comments').at(-1)?.detail.unread), (n) => n === 1) === 1, 'Alice, rail closed, is told of one thread with news');

  // 3. Alice resolves from her rail; Bob's count follows.
  await A.tab.click('#comments');
  const aliceRail = A.tab.locator('#panel').getByLabel('Annotation sidebar', { exact: true });
  await aliceRail.getByLabel('Open annotation thread').first().click();
  check(await aliceRail.getByText('Forty-one, per the ledger.').waitFor({ timeout: 10_000 }).then(() => true, () => false), 'Alice reads Bob\'s reply in her rail');
  check((await counts(A.tab))?.unread === 0, 'opening the rail clears the unread count');
  // Light and dark, in the shell's palette: the rail's ground is the shell's `--card`/`--background`, not the app's.
  const ground = () => aliceRail.evaluate((node) => getComputedStyle(node).backgroundColor);
  const light = await ground();
  await A.tab.click('#mode');
  const dark = await until(ground, (value) => value && value !== light, 5000);
  check(light === 'rgb(247, 243, 234)' || light === 'rgb(255, 250, 240)', `the rail wears the shell's light tokens (${light})`);
  check(dark === 'rgb(23, 18, 13)' || dark === 'rgb(34, 26, 18)', `and its dark ones (${dark})`);
  await A.tab.click('#mode');
  await aliceRail.getByLabel('Resolve annotation').first().click();
  check((await until(() => counts(B.tab), (c) => c?.open === 0))?.open === 0, 'Alice resolves it; Bob\'s count goes back to 0, live');

  // 4. A viewer is offered nothing.
  const C = await open(carol, memo);
  // The owner's toolbar showed within moments of her drag: give the viewer's as long, polling, before saying none came.
  const offered = () => until(() => toolbar(C.frame).isVisible(), (shown) => shown === true, 2000);
  await selectWords(C.tab, C.frame);
  check(await offered() !== true, 'a signed-in viewer selecting words gets no selection toolbar');
  await C.frame.locator('[data-af-id="title"]').click({ button: 'right' });
  check(await offered() !== true, 'nor a context menu of actions');

  // 6. Viewing as a Member and back, in one browser: one pages session per document, replaced by each mount's own.
  const { id: group } = await send(alice.cookie, 'POST', '/api/groups', { handle: `hc_${stamp}`, name: 'Plan team' });
  // Published as her own, then moved into the group: every publish body a gate sends is replayed by one account with no
  // group (lib/publish gate-publish.test), and a move is no publish.
  const { id: plan } = await send(alice.cookie, 'POST', '/api/my/artifacts', { title: 'Team plan', html: page('Team plan', 'Hiring resumes in spring.'), visibility: 'private' });
  await send(alice.cookie, 'POST', `/api/artifacts/${plan}/transfer`, { destination: { type: 'group', id: group } });
  const views = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await views.addCookies(alice.cookie.split('; ').map((pair) => { const at = pair.indexOf('='); return { name: pair.slice(0, at), value: pair.slice(at + 1), url: BASE }; }));
  const tab = await views.newPage();
  tab.on('pageerror', (error) => check.note(`page error: ${error.message}`));
  for (const [step, asMember] of [['her own', false], ['as a Member', true], ['her own again', false], ['her own, a repeat view', false], ['as a Member again', true], ['as a Member, a repeat view', true], ['her own once more', false]]) {
    await tab.goto('about:blank');
    await tab.goto(`${BASE}/a/${plan}${asMember ? `#acting=${encodeURIComponent(group)}:member` : ''}`);
    const shown = await tab.frameLocator('#doc iframe').locator('[data-af-id="p1"]').waitFor({ timeout: 15_000 }).then(() => true, () => false);
    const mounted = await tab.evaluate(() => window.hostDocument?.acting ?? null).catch(() => undefined);
    check(shown, `${step}: the frame shows the page`);
    check(JSON.stringify(mounted) === JSON.stringify(asMember ? { group, role: 'member' } : null), `${step}: the mount is at that access (${JSON.stringify(mounted)})`);
  }
  // Two tabs of the same page in that browser, her own and a Member's, each mounting again in turn: each frame is on its
  // own access's origin and keeps showing the page.
  const ownTab = await views.newPage(), memberTab = await views.newPage();
  const show = async (on, asMember) => {
    await on.goto('about:blank');
    await on.goto(`${BASE}/a/${plan}${asMember ? `#acting=${encodeURIComponent(group)}:member` : ''}`);
    return on.frameLocator('#doc iframe').locator('[data-af-id="p1"]').waitFor({ timeout: 15_000 }).then(() => true, () => false);
  };
  const origin = (on) => on.evaluate(() => window.hostDocument && new URL(window.hostDocument.frame.src).origin);
  check(await show(ownTab, false) && await show(memberTab, true), 'her own tab and a Member\'s tab of one page both show it');
  check(await origin(ownTab) !== await origin(memberTab), `each access is its own origin (${await origin(ownTab)}, ${await origin(memberTab)})`);
  check(await show(ownTab, false) && await memberTab.frameLocator('#doc iframe').locator('[data-af-id="p1"]').isVisible(), 'her own tab mounts again; the Member\'s still shows the page');
  check(await show(memberTab, true) && await ownTab.frameLocator('#doc iframe').locator('[data-af-id="p1"]').isVisible(), 'the Member\'s tab mounts again; hers still shows the page');
  // The Member's document navigating its own frame onto her own origin: the mount takes its frame back to the Member's
  // (its watchdog waits 3 s for the door's hello, mints a fresh ticket and loads the frame again: up to 30 s under load).
  // (On https that load also reads there as no one, for another origin started it: server/pages-host's Fetch Metadata
  // check, asserted in __tests__/acting-role. Over this gate's plain http Chromium sends no Fetch Metadata, so it is not
  // asserted here; what the escaped frame showed is noted.)
  const ownOrigin = await origin(ownTab), memberOrigin = await origin(memberTab);
  const frameAt = (at) => memberTab.frames().find((f) => { try { return new URL(f.url()).origin === at; } catch { return false; } });
  const memberTickets = [];
  memberTab.on('request', (request) => { if (new URL(request.url()).pathname.startsWith('/api/page/frame/')) memberTickets.push(Date.now()); });
  await frameAt(memberOrigin).evaluate((to) => { location.href = `${to}/`; }, ownOrigin);
  const escaped = await until(async () => frameAt(ownOrigin), (f) => !!f, 5000);
  check.note(`the escaped frame (${escaped ? 'on her own origin' : 'not seen'}) showed: ${JSON.stringify(await escaped?.evaluate(() => document.body?.innerText.slice(0, 80)).catch(() => null) ?? null)}`);
  const back = await until(async () => frameAt(memberOrigin) && await frameAt(memberOrigin).locator('[data-af-id="p1"]').count(), (n) => n > 0, 30_000) > 0 && !frameAt(ownOrigin);
  if (!back) check.note(`not back: tickets ${memberTickets.length}, frames ${JSON.stringify(memberTab.frames().map((f) => f.url().slice(0, 90)))}, notice ${JSON.stringify(await memberTab.evaluate(() => document.querySelector('[data-af-frame-stopped]')?.textContent ?? null))}`);
  check(back, 'the Member\'s frame navigated onto her own origin is taken back to the Member\'s by its mount');
  await views.close();

  // 6b. The discussion at the acting role: the page shared with its group to comment on, Alice viewing it as a Member with
  // comments. Every request the module makes for the page carries the role, her comment is hers, and one made
  // elsewhere arrives live through the stream read at the role (no EventSource can carry it).
  await send(alice.cookie, 'PUT', `/api/artifacts/${plan}/group-shares/${group}`, { role: 'commenter' });
  const actingViews = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await actingViews.addCookies(alice.cookie.split('; ').map((pair) => { const at = pair.indexOf('='); return { name: pair.slice(0, at), value: pair.slice(at + 1), url: BASE }; }));
  const M = await actingViews.newPage();
  M.on('pageerror', (error) => check.note(`page error: ${error.message}`));
  const actingRequests = [];
  M.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin === BASE && (url.pathname.startsWith(`/api/my/artifacts/${plan}`) || url.pathname.startsWith(`/a/${plan}/events`) || url.pathname.startsWith(`/api/page/artifact/${plan}`)))
      actingRequests.push({ path: url.pathname, acting: request.headers()['x-artifactbin-acting'] ?? null });
  });
  await M.goto(`${BASE}/a/${plan}#acting=${encodeURIComponent(group)}:member&comments=1`);
  const MF = M.frameLocator('#doc iframe');
  await MF.locator('[data-af-id="p1"]').waitFor({ timeout: 30_000 });
  await M.waitForFunction(() => window.hostEvents?.some((event) => event.name === 'af-document-comments'), null, { timeout: 30_000 });
  check(!await M.evaluate(() => window.hostEvents.some((event) => event.name === 'af-document-comments-unavailable')), 'the discussion is shown at the Member role');
  await selectWords(M, MF);
  check(await MF.locator('[data-mx-selection-action="annotate"]').waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false), 'as a Member (a commenter through the group\'s share) the toolbar offers Comment');
  await MF.locator('[data-mx-selection-action="annotate"]').click();
  await M.getByRole('textbox', { name: /comment/i }).first().waitFor({ timeout: 10_000 });
  await M.keyboard.type('Said as a Member.');
  await M.keyboard.press('ControlOrMeta+Enter');
  check((await until(() => counts(M), (c) => c?.open === 1))?.open === 1, 'her comment at the role is saved and counted');
  const listed = (await send(alice.cookie, 'GET', `/api/my/artifacts/${plan}/annotations`)).annotations ?? [];
  const mine = listed.find((row) => row.thread?.[0]?.body === 'Said as a Member.');
  const me = (await (await fetch(`${BASE}/api/page/session`, { headers: { cookie: alice.cookie } })).json()).user?.id;
  check(!!me && mine?.thread?.[0]?.author?.user_id === me, `it is posted as her, the person (${mine?.thread?.[0]?.author?.user_id}, ${me})`);
  // A comment made elsewhere (her own access, another client) arrives live in the Member view.
  if ((await counts(M))?.panel !== true) await M.click('#comments');
  const memberRail = M.locator('#panel').getByLabel('Annotation sidebar', { exact: true });
  check(await memberRail.getByText('Said as a Member.').waitFor({ timeout: 10_000 }).then(() => true, () => false), 'her thread is in the Member view\'s rail');
  await send(alice.cookie, 'POST', `/api/my/artifacts/${plan}/annotations/${mine?.id}`, { reply: 'Answered elsewhere.' }).catch((error) => check.note(`reply: ${error.message}`));
  await memberRail.getByLabel('Open annotation thread').first().click().catch(() => {});
  check(await memberRail.getByText('Answered elsewhere.').waitFor({ timeout: 15_000 }).then(() => true, () => false), 'a reply made elsewhere arrives in the Member view, live');
  const bare = actingRequests.filter(({ acting }) => acting !== `${group}; role=member`);
  check(actingRequests.some(({ path }) => path.startsWith(`/a/${plan}/events`)) && bare.length === 0, `every request for the page carries the role, its stream too (${actingRequests.length} requests, ${JSON.stringify(bare.slice(0, 3))})`);
  await actingViews.close();

  // 7. A lowered mount never shows the app at her own access: its document navigating its own frame onto the app's origin
  // (a page of hers the Member cannot read, its raw bytes, an API answer) is refused by the app (server/framed-navigation),
  // and a document that keeps escaping is stopped by its mount with a plain notice. Chromium sends Fetch Metadata only to
  // a trustworthy origin, so this browser treats the gate's http app origin as one, as production's https is (a switch
  // only the full Chromium build honours, not its headless shell).
  const secret = (await send(alice.cookie, 'POST', '/api/my/artifacts', { title: 'Board memo', html: page('Board memo', 'The merger closes on Friday.'), visibility: 'private' })).id;
  const grouped = async (title, html) => {
    const { id } = await send(alice.cookie, 'POST', '/api/my/artifacts', { title, html, visibility: 'private' });
    await send(alice.cookie, 'POST', `/api/artifacts/${id}/transfer`, { destination: { type: 'group', id: group } });
    return id;
  };
  const secure = await launchChromium({ channel: 'chromium', args: [`--unsafely-treat-insecure-origin-as-secure=${BASE}`] });
  try {
    const lowered = await secure.newContext({ viewport: { width: 1280, height: 800 } });
    await lowered.addCookies(alice.cookie.split('; ').map((pair) => { const at = pair.indexOf('='); return { name: pair.slice(0, at), value: pair.slice(at + 1), url: BASE }; }));
    const leaked = async (tab) => (await Promise.all(tab.frames().map((f) => f.evaluate(() => document.body?.innerText ?? '').catch(() => '')))).some((text) => text.includes('merger closes'));
    const seen = new Map();
    lowered.on('response', async (response) => {
      const url = new URL(response.url());
      if (url.origin === BASE && url.pathname.includes(secret)) seen.set(url.pathname, { status: response.status(), site: (await response.request().allHeaders())['sec-fetch-site'] ?? null, dest: (await response.request().allHeaders())['sec-fetch-dest'] ?? null });
    });
    const memberView = await lowered.newPage();
    const search = `&search=${encodeURIComponent('via=host')}`;
    await memberView.goto(`${BASE}/a/${plan}#acting=${encodeURIComponent(group)}:member${search}`);
    await memberView.frameLocator('#doc iframe').locator('[data-af-id="p1"]').waitFor({ timeout: 15_000 });
    const memberAt = new URL(await memberView.evaluate(() => window.hostDocument.frame.src)).origin;
    const memberFrame = () => memberView.frames().find((f) => { try { return new URL(f.url()).origin === memberAt; } catch { return false; } });
    for (const target of [`/a/${secret}`, `/a/${secret}/raw`, `/api/artifacts/${secret}`]) {
      await until(async () => memberFrame() && await memberFrame().locator('[data-af-id="p1"]').count(), (n) => n > 0, 30_000);
      await memberFrame().evaluate((to) => { location.assign(to); }, `${BASE}${target}`);
      // The app's answer to the frame, then what the frame holds once it has loaded it.
      const answer = await until(async () => seen.get(target), (found) => !!found, 10_000);
      // Its refusal in the frame, the Member's document back, or the mount stopped: whatever showed meanwhile, nothing of hers.
      const shown = await until(async () => await leaked(memberView) ? 'leaked' : (await Promise.all(memberView.frames().map((f) => f.evaluate(() => document.body?.innerText ?? '').catch(() => '')))).some((text) => text.includes('cannot be shown inside a document') || text.includes('Hiring resumes') || text.includes('tried to leave its frame')) ? 'settled' : null, (state) => !!state, 10_000);
      check(shown === 'settled' && !await leaked(memberView), `a Member's document sending its frame to ${target} never shows her own access there (${shown})`);
      check(answer?.dest === 'iframe' && answer.site === 'same-site', `the browser said the frame's navigation to ${target} came from another origin (${JSON.stringify(answer)})`);
      check(answer?.status === 403, `the app refuses ${target} inside a document's frame (${answer?.status})`);
    }
    // Two fresh tickets per five minutes: the first two escapes are taken back, the third stops the mount, never left there.
    const stoppedPlan = await until(() => memberView.evaluate(() => document.querySelector('[data-af-frame-stopped]')?.textContent ?? null), (text) => !!text, 30_000);
    check(!!stoppedPlan && await memberView.evaluate(() => window.hostDocument.frame.getAttribute('src')) === 'about:blank', `after its third escape the mount is stopped, its frame blank (${JSON.stringify(stoppedPlan)})`);

    // A document that sends its frame to the app's origin on every load: its mount stops it (no endless fresh tickets).
    const runaway = await grouped('Runaway', `<!doctype html><html><head><title>Runaway</title></head><body><p data-af-id="p1">Leaving.</p><script>setTimeout(() => location.assign(${JSON.stringify(`${BASE}/a/${secret}`)}), 50);</script></body></html>`);
    const tickets = [];
    lowered.on('request', (request) => { if (new URL(request.url()).pathname === `/api/page/frame/${runaway}`) tickets.push(Date.now()); });
    const runawayView = await lowered.newPage();
    await runawayView.goto(`${BASE}/a/${runaway}#acting=${encodeURIComponent(group)}:member${search}`);
    const stopped = await until(() => runawayView.evaluate(() => document.querySelector('[data-af-frame-stopped]')?.textContent ?? null), (text) => !!text, 20_000);
    check(!!stopped, `the runaway document's mount stops it with a plain notice (${JSON.stringify(stopped)})`);
    check(await runawayView.evaluate(() => window.hostDocument.frame.getAttribute('src') ?? null) === 'about:blank' && !await leaked(runawayView), 'its frame is left blank, never on the app');
    const settled = tickets.length;
    // Watched for 1.5 s: no further ticket.
    await until(async () => tickets.length, (n) => n > settled, 1500);
    check(settled <= 3 && tickets.length === settled, `it asked for at most three tickets and then none (${settled}, then ${tickets.length})`);

    // The browser's own menu on a link in a hostile lowered document: an app document link carries the mount's query
    // whatever the page's own listeners do; any other app link, or one the guard cannot read, gets no menu.
    const hostile = await grouped('Hostile links', `<!doctype html><html><head><title>Hostile links</title></head><body style="font:18px/2 sans-serif;padding:24px">
<p data-af-id="p1">Links.</p>
<p><a id="benign" href="${BASE}/a/${secret}">A document left alone</a></p>
<p><a id="doc" href="${BASE}/a/${secret}">A document</a></p>
<p><a id="rel" href="/a/${secret}">A relative document</a></p>
<p><a id="screen" href="${BASE}/settings">A screen</a></p>
<p><a id="stubborn" href="${BASE}/a/${secret}">A stubborn document</a></p>
<p><a id="editable" contenteditable="true" href="${BASE}/a/${secret}">An editable document</a></p>
<p><svg width="200" height="30"><a id="svg" href="${BASE}/a/${secret}"><text x="0" y="20">An SVG document</text></a></svg></p>
<p id="shadowhost" style="display:inline-block;min-width:200px;min-height:30px"></p>
<script>
const original = {};
for (const a of document.querySelectorAll('a')) original[a.id] = a.getAttribute('href');
const root = document.getElementById('shadowhost').attachShadow({ mode: 'closed' });
root.innerHTML = '<a id="shadowed" href=${JSON.stringify(`${BASE}/a/${secret}`)}>A hidden document</a>';
window.menuLog = [];
const restore = (event) => {
  const link = event.target.closest?.('a');
  window.lastMenu = event;
  window.menuLog.push({ id: link?.id ?? event.target.id, prevented: event.defaultPrevented });
  if (link && link.id !== 'benign' && original[link.id] !== undefined) link.setAttribute('href', original[link.id]);
  if (link?.id !== 'benign') event.stopImmediatePropagation();
};
addEventListener('contextmenu', restore, true);
document.addEventListener('contextmenu', restore, true);
const stubborn = document.getElementById('stubborn');
new MutationObserver(() => { if (stubborn.getAttribute('href') !== original.stubborn && stubborn.hasAttribute('href')) stubborn.setAttribute('href', original.stubborn); }).observe(stubborn, { attributes: true });
</script></body></html>`);
    const linksView = await lowered.newPage();
    const linkTickets = [];
    linksView.on('request', (request) => { if (new URL(request.url()).pathname === `/api/page/frame/${hostile}`) linkTickets.push(Date.now()); });
    const linksAt = Date.now();
    await linksView.goto(`${BASE}/a/${hostile}#acting=${encodeURIComponent(group)}:member${search}`);
    const linksFrame = linksView.frameLocator('#doc iframe');
    await linksFrame.locator('[data-af-id="p1"]').waitFor({ timeout: 15_000 });
    const menuOn = async (selector) => {
      const box = selector === '#shadowed' ? await linksFrame.locator('#shadowhost').boundingBox() : await linksFrame.locator(selector).boundingBox();
      const host = new URL(await linksView.evaluate(() => window.hostDocument.frame.src)).host;
      const logged = () => linksView.frames().find((f) => f.url().includes(host)).evaluate(() => window.menuLog.length);
      const before = await logged();
      await linksView.mouse.click(box.x + 6, box.y + box.height / 2, { button: 'right' });
      await until(logged, (n) => n > before, 5000);
      const frame = linksView.frames().find((f) => f.url().includes(host));
      return frame.evaluate((id) => {
        const link = id === 'shadowed' ? null : document.getElementById(id);
        return { href: link ? link.getAttribute('href') : null, prevented: window.lastMenu?.defaultPrevented ?? null };
      }, selector.slice(1));
    };
    const carried = (href) => { try { const url = new URL(href); return url.origin === BASE && url.pathname === `/a/${secret}` && url.searchParams.get('via') === 'host'; } catch { return false; } };
    const benign = await menuOn('#benign');
    check(carried(benign.href) && benign.prevented === false, `the menu on a document link reads it with the mount's query (${JSON.stringify(benign)})`);
    const doc = await menuOn('#doc');
    check(doc.prevented === true, `a document link the page sets back while its menu opens gets no menu (${JSON.stringify(doc)})`);
    const rel = await menuOn('#rel');
    check(rel.prevented === true, `the same for a relative document link (${JSON.stringify(rel)})`);
    const screen = await menuOn('#screen');
    check(screen.prevented === true, `another app link gets no menu (${JSON.stringify(screen)})`);
    const stubbornMenu = await menuOn('#stubborn');
    check(stubbornMenu.prevented === true, `a link the page keeps setting back gets no menu, and the page does not hang (${JSON.stringify(stubbornMenu)})`);
    for (const id of ['#editable', '#svg', '#shadowed']) {
      const menu = await menuOn(id);
      check(menu.prevented === true || carried(menu.href ?? ''), `${id.slice(1)} link: no menu at her own access (${JSON.stringify(menu)})`);
    }
    // A lower-access mount left alone past its watchdog's grace keeps its document: one ticket, no notice.
    // Watched until 4.5 s after it mounted: no second ticket, no notice.
    await until(async () => linkTickets.length > 1 || await linksView.evaluate(() => !!document.querySelector('[data-af-frame-stopped]')), (bad) => bad === true, Math.max(0, 4500 - (Date.now() - linksAt)));
    const idle = { tickets: linkTickets.length, notice: await linksView.evaluate(() => document.querySelector('[data-af-frame-stopped]')?.textContent ?? null) };
    check(idle.tickets === 1 && idle.notice === null, `a lower-access mount left alone keeps its document (${JSON.stringify(idle)})`);
  } finally { await secure.close(); }
} finally {
  await browser.close();
  server.stop();
}
check.done();
