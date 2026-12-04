/**
 * GUEST EMBEDS IN REAL BROWSERS, OVER HTTPS (lib/html-components embed, server/pages-host case 5): `<af-embed>` frames
 * another page on that page's guest origin, `<hex id>-embed.<pages host>`, where every request is nobody's.
 *
 * Boots its own production server (dist/server.mjs) behind a TLS front in this process (a self-signed `*.lvh.me`
 * certificate made with openssl), so the pages cookie is the production one (`__Host-`, `SameSite=None; Partitioned`)
 * and the browser sends Fetch Metadata. Chromium walks every leg; Firefox and WebKit, when installed, the signed-out one.
 *
 *  · signed out: an unlisted page shows inside another, fitted to its height, with its `sql` read as nobody; a private
 *    page is a card with its title and an Open page link; the embedded page's own af-embed is a card (depth one);
 *    neither page's scripts reach the other; the embed follows the host page's colour mode; no service worker registers;
 *  · signed in: the reader's session at the private page's own origin is untouched by the guest load (same cookie, and
 *    the page still opens at that origin), and the embed still shows the card.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { firefox } from 'playwright';
import { createChecker, createSection } from './lib/assert.mjs';
import { launchChromium, launchWebKit, PAGES_HOST } from './lib/browser.mjs';
import { pagesServer } from './lib/pages-server.mjs';
import { claimFreePort } from '../lib/free-port.mjs';
import { startDocument, becomeOwner } from '../lib/start-doc.mjs';
import { nativeHtml } from './lib/native-surface.mjs';

const check = createChecker('guest-embeds'), section = createSection(check);
// This process's own fixture calls reach the front below, whose certificate it made itself.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const scratch = mkdtempSync(path.join(os.tmpdir(), 'gate-guest-embeds-'));
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));

const tlsPort = await claimFreePort();
const APP = `https://app.${PAGES_HOST}:${tlsPort}`;
const pages = await pagesServer(undefined, 'guest-embeds', { env: { APP__PUBLIC_BASE_URL: APP, HTTP__TRUSTED_PROXY_HOPS: '1' }, drives: async () => false });
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(scratch, 'key.pem'), '-out', path.join(scratch, 'cert.pem'), '-days', '1',
  '-subj', `/CN=${PAGES_HOST}`, '-addext', `subjectAltName=DNS:${PAGES_HOST},DNS:*.${PAGES_HOST}`], { stdio: 'ignore' });
const front = https.createServer({ key: readFileSync(path.join(scratch, 'key.pem')), cert: readFileSync(path.join(scratch, 'cert.pem')) }, (req, res) => {
  const headers = { ...req.headers, 'x-forwarded-host': req.headers.host, 'x-forwarded-proto': 'https', 'x-forwarded-for': req.socket.remoteAddress };
  const out = http.request({ host: '127.0.0.1', port: pages.port, method: req.method, path: req.url, headers }, (answer) => { res.writeHead(answer.statusCode, answer.rawHeaders); answer.pipe(res); });
  out.on('error', () => { try { res.writeHead(502); res.end(); } catch { /* gone */ } });
  req.pipe(out);
});
await new Promise((resolve) => front.listen(tlsPort, '127.0.0.1', resolve));
front.unref();

const hex = (id) => Buffer.from(id, 'utf8').toString('hex');
const own = (id) => `https://${hex(id)}.${PAGES_HOST}:${tlsPort}`;
const embedOf = (id) => `https://${hex(id)}-embed.${PAGES_HOST}:${tlsPort}`;
const owner = await startDocument(APP);
const api = (route, body) => fetch(`${APP}${route}`, { method: 'POST', headers: { authorization: `Bearer ${owner.token}`, 'content-type': 'application/json', 'idempotency-key': `guest_embeds_${randomUUID()}` }, body: JSON.stringify(body) })
  .then(async (res) => { const json = await res.json(); if (res.status !== 201) throw new Error(`${route} ${res.status} ${JSON.stringify(json)}`); return json.id; });
const embeds = (...tags) => `<script type="module">import '@afbin/embed';</script>${tags.join('')}`;

const dataset = await api('/api/artifacts', { dataset: [{ n: 1 }, { n: 2 }, { n: 3 }], visibility: 'public' });
const inner = await api('/api/artifacts', { html: nativeHtml('Inner', '<h1>INNER-BODY</h1>'), visibility: 'unlisted' });
const secret = await api('/api/artifacts', { html: nativeHtml('Secret', '<h1>PRIVATE-C-BODY</h1>'), visibility: 'private' });
const probe = `import {sql} from '@afbin/apollo';import {seat} from '@afbin/state';const out={seat:seat().kind};
try{out.parent=String(parent.document.title);}catch(e){out.parent='blocked:'+e.name;}
try{out.top=String(top.location.href);}catch(e){out.top='blocked:'+e.name;}
try{const rows=await sql\`select count(*) as n from sales\`;out.rows=Number(rows[0].n);}catch(e){out.rows='error:'+(e.code??e.message);}
document.querySelector('#out').textContent=JSON.stringify(out);document.body.dataset.done='1';`;
// The embedded page carries a published file (its stylesheet, read at its own asset door as nobody) and a link to the app.
const embedded = await api('/api/artifacts', {
  html: nativeHtml('Embedded', `<h1>EMBEDDED-B-BODY</h1><a id="applink" href="/a/${inner}">Inner, in the app</a><div style="height:900px">tall</div><pre id="out"></pre>${embeds(`<af-embed id="inner" href="/a/${inner}" title="Inner page"></af-embed>`)}`, { script: probe })
    .replace('</head>', `<link rel="af-dataset" data-af-name="sales" href="ref:${dataset}"><link rel="stylesheet" href="./embedded.css"></head>`),
  visibility: 'unlisted',
  publicationBundle: { entryPath: 'index.html', files: [{ path: 'embedded.css', contentType: 'text/css', base64: Buffer.from('h1{color:rgb(1, 2, 3)}').toString('base64') }] },
});
const host = await api('/api/artifacts', {
  html: nativeHtml('Host', `<h1>HOST-A-BODY</h1>${embeds(`<af-embed id="shown" href="/a/${embedded}" title="Shown page"></af-embed>`, `<af-embed id="hidden" href="/a/${secret}" title="Sea plan"></af-embed>`, '<div style="height:3000px"></div>', `<af-embed id="below" href="/a/${inner}" title="Below the fold"></af-embed>`)}`),
  visibility: 'unlisted',
});

/** The host page's frame in the app, once its two embeds settled: the unlisted one shown, the private one a card. */
async function hostFrame(page) {
  await page.goto(`${APP}/a/${host}`, { waitUntil: 'load' });
  let frame = null;
  for (let i = 0; i < 120 && !frame; i++) { frame = page.frames().find((f) => f.url().startsWith(own(host))) ?? null; if (!frame) await page.waitForTimeout(250); }
  if (!frame) throw new Error('the host page never framed');
  await frame.locator('#shown[data-state=ready]').waitFor({ timeout: 20_000 });
  await frame.locator('#hidden[data-state=card]').waitFor({ timeout: 20_000 });
  const inside = frame.childFrames().find((f) => f.url().startsWith(embedOf(embedded)));
  if (!inside) throw new Error('no frame at the embedded page\'s guest origin');
  await inside.locator('body[data-done="1"]').waitFor({ timeout: 20_000 });
  return { frame, inside };
}

async function signedOut(browser, engine) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1100, height: 900 } });
  try {
    const page = await context.newPage();
    const { frame, inside } = await hostFrame(page);
    const out = JSON.parse(await inside.locator('#out').textContent());
    check((await inside.locator('h1').textContent()) === 'EMBEDDED-B-BODY', `${engine}: an unlisted page shows inside another, signed out`);
    check(out.rows === 3 && out.seat === 'embed', `${engine}: the embedded page's sql reads its public dataset as nobody (${JSON.stringify(out)})`);
    check(out.parent === 'blocked:SecurityError' && out.top === 'blocked:SecurityError', `${engine}: the embedded page's scripts cannot reach the page around it`);
    check(await inside.evaluate(() => getComputedStyle(document.querySelector('h1')).color) === 'rgb(1, 2, 3)', `${engine}: the embedded page's own published file loads at its guest origin`);
    const reach = await frame.evaluate(() => { const f = document.querySelector('#shown iframe'); let href; try { href = f.contentWindow.location.href; } catch (e) { href = 'blocked:' + e.name; } return { href, doc: f.contentDocument === null }; });
    check(reach.href === 'blocked:SecurityError' && reach.doc, `${engine}: the host page's scripts cannot reach the embedded page (${JSON.stringify(reach)})`);
    const card = frame.locator('#hidden');
    check(await card.locator('iframe').count() === 0 && (await card.textContent()).includes('Sea plan') && await card.getByRole('link', { name: 'Open page' }).getAttribute('href') === `${APP}/a/${secret}`, `${engine}: a private page is a card with its title and an Open page link to the app`);
    check(!(await Promise.all(page.frames().map((f) => f.evaluate(() => document.body?.textContent ?? '').catch(() => '')))).some((text) => text.includes('PRIVATE-C-BODY')), `${engine}: nothing of the private page reaches any frame`);
    const depth = inside.locator('#inner');
    check(await depth.getAttribute('data-state') === 'card' && await depth.locator('iframe').count() === 0, `${engine}: inside an embed, af-embed is a card (depth one)`);
    // The page writes its result and marks itself done in one step; the new height then crosses to the host page as a
    // message, so the frame follows a moment later (WebKit is slowest). Wait for it to settle, up to 5 s.
    const fitted = async () => {
      const content = await inside.evaluate(() => Math.max(document.documentElement.getBoundingClientRect().height, document.body.scrollHeight));
      const fit = await frame.evaluate(() => document.querySelector('#shown iframe').getBoundingClientRect().height);
      return { fit, content, ok: fit > 900 && Math.abs(fit - content) <= 2 };
    };
    let sized = await fitted();
    for (const until = Date.now() + 5_000; !sized.ok && Date.now() < until;) { await page.waitForTimeout(100); sized = await fitted(); }
    check(sized.ok, `${engine}: the frame fits the embedded page's height (${sized.fit} for ${sized.content})`);
    const below = frame.locator('#below');
    check.note(`${engine}: before scrolling, the embed below the fold is ${await below.getAttribute('data-state')}`);
    await below.scrollIntoViewIfNeeded();
    check(await frame.locator('#below[data-state=ready]').waitFor({ timeout: 20_000 }).then(() => true, () => false), `${engine}: an embed below the fold loads once scrolled to`);
    const [opened] = await Promise.all([context.waitForEvent('page'), frame.locator('#hidden').getByRole('link', { name: 'Open page' }).click()]);
    await opened.waitForURL((url) => url.origin === APP, { waitUntil: 'commit' }).catch(() => {});
    check(opened.url() === `${APP}/a/${secret}`, `${engine}: the card's Open page opens the page in the app, in a new tab (${opened.url()})`);
    await opened.close();
    const [linked] = await Promise.all([context.waitForEvent('page'), inside.locator('#applink').click()]);
    await linked.waitForURL((url) => url.origin === APP && url.href.includes(inner), { waitUntil: 'commit' }).catch(() => {});
    // The app may answer with the page's pretty address (`/@handle/<id>-<title>`): the app's origin, that page.
    check(new URL(linked.url()).origin === APP && linked.url().includes(inner) && inside.url().startsWith(embedOf(embedded)), `${engine}: a link inside the embed opens the app in a new tab and leaves the embed in place (${linked.url()})`);
    await linked.close();
    await frame.evaluate(() => document.documentElement.setAttribute('data-af-dark', 'true'));
    check(await inside.waitForFunction(() => document.documentElement.getAttribute('data-af-dark') === 'true', null, { timeout: 5000 }).then(() => true, () => false), `${engine}: the embed follows the host page's colour mode`);
    if (engine === 'chromium') {
      const register = (target) => target.evaluate(() => navigator.serviceWorker ? navigator.serviceWorker.register('/af/components/embed.js').then(() => 'registered', (e) => 'refused:' + e.name + ' ' + String(e.message).replace(/'[^']*'/, 'URL')) : 'no serviceWorker');
      const [onHost, onEmbed] = [await register(frame), await register(inside)];
      check([onHost, onEmbed].every((answer) => answer.startsWith('refused') && answer.includes('Content Security Policy')), `${engine}: worker-src refuses a service worker on a document's origin and an embed's (${onHost}, ${onEmbed})`);
      const scripts = await Promise.all([own(host), embedOf(embedded)].map(async (origin) => (await fetch(`${origin}/af/components/embed.js`, { headers: { 'service-worker': 'script' } })).status));
      check(scripts.every((status) => status === 403), `${engine}: the pages host refuses a service worker's script request (${scripts})`);
      const write = await inside.evaluate(async (id) => (await fetch(`/a/${id}/sql`, { method: 'POST', body: JSON.stringify({ sql: 'insert into sales(n) values (4)', params: {}, revision: '1' }) })).status, embedded);
      check(write >= 400, `${engine}: the embedded page writes nothing (${write})`);
    }
  } finally { await context.close(); }
}

const chromium = await launchChromium({ args: ['--ignore-certificate-errors'] });
await section('signed out, Chromium', () => signedOut(chromium, 'chromium'));

await section('signed in: the session at the embedded page\'s own origin is untouched', async () => {
  const context = await chromium.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1100, height: 900 } });
  try {
    const page = await context.newPage();
    await becomeOwner(page, APP, owner.token);
    await page.goto(`${APP}/a/${secret}`, { waitUntil: 'load' });
    await page.waitForFunction((origin) => [...document.querySelectorAll('iframe')].some((f) => f.src.startsWith(origin)), own(secret));
    const opened = page.frames().find((f) => f.url().startsWith(own(secret)));
    await opened.locator('h1').waitFor();
    check((await opened.locator('h1').textContent()) === 'PRIVATE-C-BODY', 'the owner opens the private page in the app');
    const held = async () => (await context.cookies(own(secret))).find((c) => c.name === '__Host-afbin_pages')?.value ?? null;
    const before = await held();
    check(!!before, 'the owner holds a session at the private page\'s own origin');
    const { frame } = await hostFrame(page);
    check(await frame.locator('#hidden iframe').count() === 0, 'signed in, the private page is still a card in the embed: embeds are guest-only');
    check((await context.cookies()).every((c) => !c.domain.includes('-embed.')), 'no cookie is ever set on a guest embed origin');
    check(await held() === before, 'the guest load leaves the owner\'s session cookie at the private page\'s origin as it was');
    const direct = await context.newPage();
    const res = await direct.goto(`${own(secret)}/`, { waitUntil: 'load' });
    check(res.status() === 200 && (await direct.locator('h1').textContent()) === 'PRIVATE-C-BODY', 'and that session still reads the private page at its own origin');
  } finally { await context.close(); }
});
await chromium.close();

const firefoxBrowser = await firefox.launch({ firefoxUserPrefs: { 'network.dns.localDomains': [PAGES_HOST, `app.${PAGES_HOST}`, ...[host, embedded, secret, inner].flatMap((id) => [`${hex(id)}.${PAGES_HOST}`, `${hex(id)}-embed.${PAGES_HOST}`])].join(','), 'network.dns.forceResolve': '127.0.0.1' } }).catch((error) => { check.note(`firefox not run: ${String(error.message).split('\n')[0]}`); return null; });
if (firefoxBrowser) { await section('signed out, Firefox', () => signedOut(firefoxBrowser, 'firefox')); await firefoxBrowser.close(); }
const webkitBrowser = await launchWebKit().catch((error) => { check.note(`webkit not run: ${String(error.message).split('\n')[0]}`); return null; });
if (webkitBrowser) { await section('signed out, WebKit', () => signedOut(webkitBrowser, 'webkit')); await webkitBrowser.close(); }

front.close();
pages.stop();
check.done();
