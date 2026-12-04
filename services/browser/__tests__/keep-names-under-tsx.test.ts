/**
 * THE SERVICE RUN UNDER `tsx` (as `npm run dev` and a local stack run it): tsx compiles with esbuild's `keepNames`, which
 * wraps named functions in a `__name(...)` helper. A function this service hands Chromium (an init script, an
 * `evaluate`) is serialized by its source, so in the page that helper does not exist, and a clean page would report
 * `__name is not defined` as its own script error. Vitest does not compile with `keepNames`, so this runs the service
 * in a child process under tsx, inspecting a clean page, which must answer no problem at all.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { createBrowser } from '@artifactbin/browser/local';
import { withHttpServer } from '@artifactbin/test-support/net';

// The child runs `createBrowser` (it launches Chromium: the integration project runs this file).
void (null as unknown as typeof createBrowser);
const ROOT = path.resolve(import.meta.dirname, '../../..');

it('inspects a clean page with no problem when the service is compiled with keepNames', async () => {
  const pages = await withHttpServer((_q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end('<!doctype html><html><body><h1>Clean</h1></body></html>'); });
  try {
    const url = `http://page.lvh.me:${new URL(pages.base).port}/clean`;
    const script = `import { createBrowser } from '@artifactbin/browser/local';
const browser = createBrowser();
const r = await browser.inspect({ url: ${JSON.stringify(url)}, viewport: { width: 800, height: 600 }, selector: 'body', sameOriginOnly: true, allowedOrigins: [], internalOrigin: ${JSON.stringify(`http://127.0.0.1:${new URL(pages.base).port}`)}, settleMs: 200, timeoutMs: 15000 });
await browser.close();
console.log(JSON.stringify(r));`;
    // Asynchronously: the page server lives in this process and must keep answering while the child renders.
    const { stdout: out } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
    expect(JSON.parse(out.trim().split('\n').at(-1)!)).toEqual({ ok: true, problems: [], truncated: false });
  } finally { await pages.close(); }
}, 90_000);
