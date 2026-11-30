/**
 * STORED BYTES FROM THE EDGE'S DISK (lib/object-store delivery), through the real server and its hosts.
 *
 * The store here signs reads the way S3 does (a URL naming the bucket host, the prefixed key and a signature), so
 * every route's answer is the one production nginx receives. With the edge's mark, an admitted object answers
 * headers only and `X-Accel-Redirect` (whose path tokens nginx maps back to the headers it cannot carry); without
 * it, the same route streams the bytes as before. A refusal never names an object.
 */
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OBJECT_DELIVERY_HEADER } from '@artifactbin/contracts/object-delivery';
import { samplePdf, samplePdfDataUrl } from '../../../../scripts/lib/sample-pdf.mjs';
import { postArtifact, publishedId, setVisibility } from '@/__tests__/artifact-fixtures';
import { mintAccountToken as mintToken, request as apiRequest, testPagesSite, useAppHarness } from '@/__tests__/harness';
import { createUser, setUsername } from '@/lib/accounts/testing';
import { pagesOriginFor } from '@/lib/http';
import { POST as publish } from '@/app/api/artifacts/route';
import { overrideConfig } from '@/lib/platform/config';
import { getDb } from '@/lib/platform';
import { createS3Store, deliverObject, objectKey, objectStore, objectResponse, type ObjectStore } from '@/lib/object-store';
import { createAppServer } from '../app';
import sharp from 'sharp';
import { createArtifact } from '@/lib/artifacts';
import { storeFileContent } from '@/lib/datasets';
import { Reply } from '@/lib/http';

useAppHarness();

const SIGNED = (key: string) => new URL(`https://fixture.s3.us-west-1.amazonaws.com/artifacts/${key}?X-Amz-Signature=sig`);
const store = (): ObjectStore => objectStore();
const app = () => createAppServer({ indexHtml: async () => '<head></head>' });
const EDGE = { [OBJECT_DELIVERY_HEADER]: '1' };

beforeEach(() => {
  overrideConfig({ publicBaseUrl: 'https://example.test', assetsOrigin: 'https://assets.example.test' });
  store().signedRead = async (key) => SIGNED(key);
});
afterEach(() => { delete store().signedRead; });

/** The object a redirect names, and its header tokens. */
function redirected(response: Response): { tokens: string[]; target: string } {
  const accel = response.headers.get('x-accel-redirect');
  expect(accel, 'an X-Accel-Redirect').toBeTruthy();
  const [, , csp, cors, robots, etag, ...rest] = accel!.split('/');
  return { tokens: [csp!, cors!, robots!, etag!], target: rest.join('/') };
}

async function webAsset(content: Buffer, contentType: string, url: string): Promise<{ hash: string; key: string }> {
  const hash = createHash('sha256').update(url).digest('hex'), key = objectKey('webasset', content);
  await store().put(key, content, contentType);
  await (await getDb()).query('insert into web_assets(url_hash,url,object_key,content_type,bytes)values($1,$2,$3,$4,$5)', [hash, url, key, contentType, content.length]);
  return { hash, key };
}

describe('a PDF', () => {
  it('leaves from the edge with its ranges, its HEAD and its sandbox, and from here without the mark', async () => {
    const t = await mintToken('t');
    const created = await postArtifact(t.token, { title: 'Edge paper', pdf: samplePdfDataUrl(3), visibility: 'public' });
    const { id } = await created.json() as { id: string };
    const key = (await (await getDb()).query<{ meta: { objectKey: string } }>('SELECT meta FROM artifacts WHERE id=$1', [id])).rows[0]!.meta.objectKey;
    const server = app();
    for (const [method, range] of [['GET', null], ['GET', 'bytes=100-199'], ['HEAD', null]] as const) {
      const answer = await server.request(`https://example.test/a/${id}/raw`, { method, headers: { ...EDGE, ...(range ? { range } : {}) } });
      // The edge answers the range from its copy of the whole object.
      expect(answer.status).toBe(200);
      expect(await answer.text()).toBe('');
      expect(redirected(answer)).toEqual({ tokens: ['sandbox', '0', '0', '-'], target: `https/fixture.s3.us-west-1.amazonaws.com/artifacts/${key}?X-Amz-Signature=sig` });
      expect(answer.headers.get('content-type')).toBe('application/pdf');
      expect(answer.headers.get('content-disposition')).toBe('inline; filename="Edge paper.pdf"');
      expect(answer.headers.get('accept-ranges')).toBe('bytes');
      expect(answer.headers.get('vary')).toBe(OBJECT_DELIVERY_HEADER);
      expect(answer.headers.get('x-artifactbin-object-key')).toBeNull();
    }
    const whole = await server.request(`https://example.test/a/${id}/raw`, { headers: { range: 'bytes=0-4' } });
    expect(whole.status).toBe(206);
    expect(whole.headers.get('x-accel-redirect')).toBeNull();
    expect(Buffer.from(await whole.arrayBuffer())).toEqual(samplePdf(3).subarray(0, 5));
    // A refusal names no object, mark or not.
    await setVisibility(id, 'private');
    const refused = await server.request(`https://example.test/a/${id}/raw`, { headers: EDGE });
    expect(refused.status).toBe(404);
    expect(refused.headers.get('x-accel-redirect')).toBeNull();
  });
});

const metaOf = async (id: string) => (await (await getDb()).query<{ meta: Record<string, unknown> }>('SELECT meta FROM artifacts WHERE id=$1', [id])).rows[0]!.meta;
const target = (key: unknown) => `https/fixture.s3.us-west-1.amazonaws.com/artifacts/${String(key)}?X-Amz-Signature=sig`;

describe('an image', () => {
  it('leaves from the edge whole, narrow and as a locked-down SVG, and from here without the mark', async () => {
    const t = await mintToken('t');
    const wide = await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#0a78c8' } }).webp({ quality: 50 }).toBuffer();
    const id = await publishedId(t.token, { image: `data:image/webp;base64,${wide.toString('base64')}`, visibility: 'public' });
    const svg = await publishedId(t.token, { image: `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>').toString('base64')}`, visibility: 'public' });
    const meta = await metaOf(id), server = app();
    const full = await server.request(`https://example.test/a/${id}/raw?v=1`, { headers: EDGE });
    expect(redirected(full)).toEqual({ tokens: ['none', '0', '0', '-'], target: target(meta.objectKey) });
    expect(full.headers.get('content-type')).toBe(meta.contentType);
    const narrow = await server.request(`https://example.test/a/${id}/raw?w=${String(meta.smallWidth)}`, { headers: EDGE });
    expect(redirected(narrow).target).toBe(target(meta.smallObjectKey));
    expect(narrow.headers.get('content-type')).toBe('image/webp');
    const locked = await server.request(`https://example.test/a/${svg}/raw`, { headers: EDGE });
    expect(redirected(locked).tokens[0]).toBe('svg');
    const here = await server.request(`https://example.test/a/${id}/raw`);
    expect(here.headers.get('x-accel-redirect')).toBeNull();
    expect(Buffer.from(await here.arrayBuffer())).toEqual(await store().get(String(meta.objectKey)));
  });
});

describe('a stored file', () => {
  it('leaves from the edge at /raw and /assets/ref on the asset origin, from here at the content API, and a private one never does', async () => {
    const t = await mintToken('t');
    const stored = await storeFileContent(Buffer.from('a,b\n1,2\n'), 'text/csv', 'rows.csv');
    if (stored instanceof Reply) throw new Error(JSON.stringify(stored.body));
    const id = (await createArtifact(t.id, null, { ...stored, title: 'rows', description: null, visibility: 'public' })).id;
    const key = (stored.meta as { objectKey: string }).objectKey, server = app();
    const cases: Array<[string, Record<string, string>, string]> = [
      [`https://example.test/a/${id}/raw`, {}, '0'],
      [`https://assets.example.test/assets/ref/${id}`, {}, '1'],
    ];
    for (const [url, headers, cors] of cases) {
      for (const method of ['GET', 'HEAD']) {
        const answer = await server.request(url, { method, headers: { ...headers, ...EDGE } });
        expect(answer.status, url).toBe(200);
        const { tokens, target: named } = redirected(answer);
        expect([...tokens.slice(0, 3), named], url).toEqual(['attachment', cors, '0', target(key)]);
        // A tag the answer revalidates with (the asset origin's) crosses as a token, the same one the bytes carry.
        const tag = (await server.request(url, { method, headers })).headers.get('etag');
        expect(tokens[3], url).toBe(tag ? tag.slice(1, -1) : '-');
        expect(answer.headers.get('content-disposition'), url).toBe(`attachment; filename="rows.csv"; filename*=UTF-8''rows.csv`);
        expect(answer.headers.get('content-type'), url).toBe('text/csv');
      }
      expect(await (await server.request(url, { headers })).text(), url).toBe('a,b\n1,2\n');
    }
    // The token door echoes the workspace account, a header the edge cannot restore: these bytes leave from here.
    const api = await server.request(`https://example.test/api/artifacts/${id}/content`, { headers: { authorization: `Bearer ${t.token}`, ...EDGE } });
    expect(api.headers.get('x-accel-redirect')).toBeNull();
    expect(api.headers.get('x-artifactbin-account')).toBeTruthy();
    expect(api.headers.get('x-artifactbin-object-key')).toBeNull();
    expect(await api.text()).toBe('a,b\n1,2\n');
    await setVisibility(id, 'private');
    for (const [url] of cases) {
      const refused = await server.request(url, { headers: EDGE });
      expect(refused.status, url).toBe(404);
      expect(refused.headers.get('x-accel-redirect'), url).toBeNull();
    }
  });
});

describe('a page file', () => {
  const site = testPagesSite('pages.example.test', 'https://example.test');
  const file = (path: string, source: string, contentType: string) => ({ path, contentType, base64: Buffer.from(source).toString('base64') });
  it('leaves from the edge as stored on the page origin and the publishing host, and rewritten text from here', async () => {
    overrideConfig({ userPagesHost: 'u.example.test' });
    const user = await createUser({ email: `mxmx_test_edge_${Math.random()}@example.com` });
    const token = await mintToken('edge_files', user.id);
    await setUsername(user.id, 'edgy');
    const res = await publish(apiRequest('/api/artifacts', { method: 'POST', token: token.token, headers: { 'Idempotency-Key': `object_delivery_${randomUUID()}` }, json: {
      visibility: 'public', title: 'Edge', html: '<link rel="stylesheet" href="./main.css"><img src="./logo.svg">',
      publicationBundle: { entryPath: 'index.html', files: [file('main.css', 'body{background:url(./logo.svg)}', 'text/css'), file('logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>', 'image/svg+xml')] } } }));
    const saved = await res.json() as { id: string; version: number; dependencyReceipts: { path: string; id: string; revision: string }[] };
    expect(res.status, JSON.stringify(saved)).toBe(201);
    const receipt = (path: string) => saved.dependencyReceipts.find((entry) => entry.path === path)!;
    const address = (path: string, pin = '') => `/a/${saved.id}/assets?dependency=${receipt(path).id}&revision=${receipt(path).revision}${pin}`;
    const server = createAppServer({ indexHtml: async () => '<head></head>', pagesSite: site });
    const pages = pagesOriginFor(saved.id, site);
    const logoKey = (await metaOf(receipt('logo.svg').id)).objectKey, cssKey = (await metaOf(receipt('main.css').id)).objectKey;
    // The page's own origin: its door answers with credentialed CORS for exactly that origin.
    const door = await server.request(pages + address('logo.svg'), { headers: { ...EDGE, origin: pages } });
    expect(door.status).toBe(200);
    const doorTokens = redirected(door);
    expect(doorTokens.target).toBe(target(logoKey));
    expect(doorTokens.tokens.slice(0, 3)).toEqual(['attachment', pages.replace('://', ':'), '0']);
    expect(door.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    // Asked without an Origin (an <img>, a stylesheet <link>): the door still varies by it.
    const plain = await server.request(pages + address('logo.svg'), { headers: EDGE });
    expect(redirected(plain).tokens.slice(0, 2)).toEqual(['attachment', 'v']);
    // The publishing host.
    const hosted = await server.request('https://edgy.u.example.test' + address('main.css'), { headers: EDGE });
    expect(hosted.status).toBe(200);
    expect(redirected(hosted).target).toBe(target(cssKey));
    // A private page's file, for its signed-in reader only.
    await setVisibility(saved.id, 'private');
    const own = await server.request('https://example.test' + address('logo.svg'), { headers: { ...EDGE, authorization: `Bearer ${token.token}` } });
    expect(own.status).toBe(200);
    expect(redirected(own).target).toBe(target(logoKey));
    const stranger = await server.request('https://example.test' + address('logo.svg'), { headers: EDGE });
    expect(stranger.status).toBe(404);
    expect(stranger.headers.get('x-accel-redirect')).toBeNull();
    await setVisibility(saved.id, 'public');
    // Text pinned to a page version is rewritten here, so it leaves from here.
    const pinned = await server.request(pages + address('main.css', `&version=${saved.version}`), { headers: { ...EDGE, origin: pages } });
    expect(pinned.status).toBe(200);
    expect(pinned.headers.get('x-accel-redirect')).toBeNull();
    expect(await pinned.text()).toContain('/assets?dependency=');
  });
});

describe('a web asset copy', () => {
  it('leaves from the edge on the app and the asset origin, with its sandbox, its CORS and its download name', async () => {
    const { hash, key } = await webAsset(Buffer.from('%PDF-1.4 edge'), 'application/pdf', 'https://cdn.example.test/papers/report.pdf');
    const server = app();
    for (const origin of ['https://example.test', 'https://assets.example.test']) {
      const answer = await server.request(`${origin}/assets/${hash}`, { headers: EDGE });
      expect(answer.status).toBe(200);
      expect(redirected(answer)).toEqual({ tokens: ['sandbox', '1', '0', '-'], target: `https/fixture.s3.us-west-1.amazonaws.com/artifacts/${key}?X-Amz-Signature=sig` });
      expect(answer.headers.get('content-disposition')).toBe('inline; filename="report.pdf"');
      expect(answer.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      const bytes = await server.request(`${origin}/assets/${hash}`);
      expect(bytes.headers.get('x-accel-redirect')).toBeNull();
      expect(await bytes.text()).toBe('%PDF-1.4 edge');
    }
    expect((await server.request(`https://example.test/assets/${'f'.repeat(64)}`, { headers: EDGE })).headers.get('x-accel-redirect')).toBeNull();
  });
});

describe('the seam', () => {
  const key = 'file/0123456789abcdef0123456789abcdef';
  const bytes = Buffer.from('stored bytes');
  const streamed = async () => new Response(new Uint8Array(bytes), { headers: { 'content-type': 'text/plain' } });
  const marked = (method = 'GET') => new Request('https://example.test/x', { method, headers: EDGE });

  it('streams without the mark, on a store the edge cannot read, and for any method but GET and HEAD', async () => {
    expect(await (await objectResponse(new Request('https://example.test/x'), key, {}, streamed)).text()).toBe('stored bytes');
    expect(await (await objectResponse(marked('POST'), key, {}, streamed)).text()).toBe('stored bytes');
    delete store().signedRead;
    expect(await (await objectResponse(marked(), key, {}, streamed)).text()).toBe('stored bytes');
  });

  it('carries the final headers of a credentialed, unlisted answer as tokens', async () => {
    const answer = await objectResponse(marked(), key, { 'content-type': 'text/css', 'cache-control': 'private, max-age=31536000, immutable',
      'content-security-policy': "default-src 'none'; sandbox", etag: '"Ab_-9"', 'x-content-type-options': 'nosniff' }, streamed);
    const wrapped = new Headers(answer.headers);
    // What the pages origin's door and the publishing host add after the route.
    wrapped.set('access-control-allow-origin', 'https://0abc.pages.example.test:8443');
    wrapped.set('access-control-allow-credentials', 'true');
    wrapped.set('vary', 'Origin');
    wrapped.set('x-robots-tag', 'noindex, nofollow');
    wrapped.set('referrer-policy', 'no-referrer');
    const final = await deliverObject(marked(), new Response(null, { status: 200, headers: wrapped }));
    expect(redirected(final).tokens).toEqual(['attachment', 'https:0abc.pages.example.test:8443', '1', 'Ab_-9']);
    expect([...final.headers.keys()].sort()).toEqual(['cache-control', 'content-type', 'vary', 'x-accel-redirect']);
  });

  it('signs one GET of the prefixed key that nginx can replay with no header but Host', async () => {
    delete store().signedRead;
    const s3 = createS3Store({ bucket: 'objects', region: 'us-west-1', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'test-secret-value', endpoint: 'https://s3.us-west-1.amazonaws.com', forcePathStyle: false, prefix: 'prod' });
    const url = await s3.signedRead!(key);
    expect(url.protocol).toBe('https:');
    // The virtual-hosted name production signs for, which the deploys allowlist admits (isolated-objects.conf).
    expect(url.host).toMatch(/^(?:[a-z0-9.-]+\.)?s3\.[a-z0-9-]+\.amazonaws\.com$/);
    expect(url.pathname).toBe(`/prod/${key}`);
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('60');
    expect(url.href).not.toContain('test-secret-value');
  });

  it('removes a redirect any other answer carries, and leaves a stream its buffering', async () => {
    const stray = await deliverObject(marked(), new Response('page', { headers: { 'x-accel-redirect': '/_objects/none/0/0/-/https/evil.s3.us-east-1.amazonaws.com/x', 'X-Accel-Buffering': 'no', 'content-type': 'text/plain' } }));
    expect(stray.headers.get('x-accel-redirect')).toBeNull();
    expect(stray.headers.get('x-accel-buffering')).toBe('no');
    expect(await stray.text()).toBe('page');
  });

  it('streams from here when a final header could not cross the redirect, and never lets the object key out', async () => {
    await store().put(key, bytes, 'text/plain');
    for (const [name, value] of [['content-security-policy', "default-src 'self'"], ['access-control-allow-origin', 'https://other.test'],
      ['etag', 'W/"weak"'], ['x-frame-options', 'DENY'], ['referrer-policy', 'origin']]) {
      const answer = await objectResponse(marked(), key, { 'content-type': 'text/plain', [name!]: value! }, streamed);
      const final = await deliverObject(marked(), answer);
      expect(final.headers.get('x-accel-redirect'), name).toBeNull();
      expect(final.headers.get('x-artifactbin-object-key'), name).toBeNull();
      expect(final.headers.get(name!), name).toBe(value);
      expect(await final.text(), name).toBe('stored bytes');
      expect(await (await deliverObject(marked('HEAD'), await objectResponse(marked('HEAD'), key, { [name!]: value! }, streamed))).text()).toBe('');
    }
    const missing = await deliverObject(marked(), await objectResponse(marked(), 'file/missing', { 'x-frame-options': 'DENY' }, streamed));
    expect(missing.status).toBe(503);
    const refused = await deliverObject(marked(), new Response('nope', { status: 404, headers: { 'x-artifactbin-object-key': key } }));
    expect(refused.status).toBe(404);
    expect(refused.headers.get('x-artifactbin-object-key')).toBeNull();
  });
});
