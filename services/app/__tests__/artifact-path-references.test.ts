/**
 * ARTIFACTS ARE REFERENCED BY THEIR ADDRESS: a dataset link is `/a/<id>`, an artifact's bytes are `/a/<id>/raw`
 * (the one parser, @artifactbin/utils/artifact-reference). Through the real handlers: the address and the deprecated
 * `ref:<id>` alias publish to the same links and admissions and read the same rows; a reference written the wrong way
 * is refused with what to write; a hyperlink is admitted only to bytes the publisher may read; a download packs the
 * bytes; and a dataset cell naming bytes resolves only through the reader-access door.
 */
import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { JSDOM } from 'jsdom';
import { useAppHarness, request, mintAccountToken, params } from '@/__tests__/harness';
import { POST } from '@/app/api/artifacts/route';
import { GET as download } from '@/app/a/[id]/download/route';
import { GET as assets } from '@/app/a/[id]/assets/route';
import { getArtifactById } from '@/lib/artifacts';
import { storedMediaReferences } from '@/lib/datasets';
import { fixture, sql } from './page-sql-door-fixture';

useAppHarness();

type Token = Awaited<ReturnType<typeof mintAccountToken>>;
const publish = (token: Token, json: Record<string, unknown>) => POST(request('/api/artifacts', { method: 'POST', token: token.token, json: { visibility: 'unlisted', ...json },
  ...(json.publicationBundle ? { headers: { 'Idempotency-Key': `aref_${Math.random().toString(36).slice(2)}_bundle` } } : {}) }));
async function made(token: Token, json: Record<string, unknown>): Promise<{ id: string }> {
  const response = await publish(token, json);
  expect(response.status, await response.clone().text()).toBe(201);
  return response.json();
}
const png = async (background = '#33cc33') => `data:image/png;base64,${(await sharp({ create: { width: 48, height: 32, channels: 3, background } }).png().toBuffer()).toString('base64')}`;
const page = (head: string, body: string) => `<!doctype html><html><head><title>P</title>${head}</head><body>${body}</body></html>`;
const stored = async (id: string) => (await getArtifactById(id))!.meta as { refs?: Array<{ id: string; kind: string }>; htmlLinks?: unknown[] };

async function owner(name: string) {
  const token = await mintAccountToken(name);
  const image = await made(token, { image: await png() });
  const dataset = await made(token, { dataset: [{ a: 1 }] });
  return { token, image: image.id, dataset: dataset.id };
}

describe('the address and the deprecated alias', () => {
  it('publish to the same dataset links and admitted bytes', async () => {
    const o = await owner('aref-same');
    const legacy = await made(o.token, { html: page(`<link rel="af-dataset" data-af-name="d" href="ref:${o.dataset}">`, `<img src="ref:${o.image}" alt="x">`) });
    for (const [href, src] of [[`/a/${o.dataset}`, `/a/${o.image}/raw`], [`/a/${o.dataset}-sales`, `/a/${o.image}/raw?w=320`]]) {
      const current = await made(o.token, { html: page(`<link rel="af-dataset" data-af-name="d" href="${href}">`, `<img src="${src}" alt="x">`) });
      expect((await stored(current.id)).htmlLinks).toEqual((await stored(legacy.id)).htmlLinks);
      expect((await stored(current.id)).refs).toEqual((await stored(legacy.id)).refs);
    }
    expect((await stored(legacy.id)).refs).toEqual([{ id: o.image, kind: 'image' }]);
  });

  it('read and write the same rows through the page SQL door', async () => {
    const answers = [];
    // The read time each answer carries is the only thing allowed to differ.
    const rows = async (reply: Promise<{ body: Record<string, unknown> }>) => { const { source, ...body } = (await reply).body as { source?: Record<string, unknown> }; return { ...body, source: { ...source, at: 'read' } }; };
    for (const link of [(id: string) => `ref:${id}`, (id: string) => `/a/${id}`]) {
      const f = await fixture(link);
      answers.push([
        await rows(sql(f.page, f.viewer, 'select name, team from staff order by name')),
        await rows(sql(f.page, null, 'select name from staff order by name')),
        await rows(sql(f.page, null, 'select note from notes')),
        (await sql(f.page, f.other, "insert into staff (name, team) values ('cy', 'red')")).body.affected,
        (await sql(f.page, f.other, "insert into staff (name, team) values ('dee', 'black')")).body.error,
      ]);
    }
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[0]![3]).toBe(1);
  });
});

describe('a reference written the wrong way', () => {
  it('is refused with what to write instead', async () => {
    const o = await owner('aref-wrong');
    for (const href of [`https://artifactbin.dev/a/${o.dataset}`, `//artifactbin.dev/a/${o.dataset}`]) {
      const response = await publish(o.token, { html: page(`<link rel="af-dataset" data-af-name="d" href="${href}">`, '<p>x</p>') });
      expect(response.status).toBe(400);
      expect((await response.json()).details.join(' ')).toContain(`link the dataset by its address on this site, /a/${o.dataset}`);
    }
    const bytes = await publish(o.token, { html: page(`<link rel="af-dataset" data-af-name="d" href="/a/${o.dataset}/raw">`, '<p>x</p>') });
    expect((await bytes.json()).details.join(' ')).toContain(`link the dataset itself, /a/${o.dataset}`);
    const pageAddress = await publish(o.token, { html: page('', `<img src="/a/${o.image}" alt="x">`) });
    expect(pageAddress.status).toBe(400);
    expect(await pageAddress.json()).toEqual({ error: 'invalid_refs', details: [`/a/${o.image} is the artifact's page, not its bytes: write /a/${o.image}/raw`] });
  });

  it('refuses bytes the publisher may not read, or that are no bytes, exactly as the alias does', async () => {
    const o = await owner('aref-unreadable'), stranger = await mintAccountToken('aref-stranger');
    const secret = await made(stranger, { image: await png('#cc3333'), visibility: 'private' });
    const doc = await made(o.token, { html: page('', '<p>a page</p>') });
    for (const id of [secret.id, doc.id, 'Zz9Zz9Zz9']) {
      for (const src of [`ref:${id}`, `/a/${id}/raw`]) {
        const response = await publish(o.token, { html: page('', `<img src="${src}" alt="x">`) });
        expect(response.status, src).toBe(400);
        expect((await response.json()).error, src).toBe('invalid_refs');
      }
    }
  });
});

describe('a hyperlink', () => {
  it('admits readable bytes it names, and leaves a page address or any other target a plain link', async () => {
    const o = await owner('aref-links');
    const doc = await made(o.token, { html: page('', '<p>another page</p>') });
    const navigation = await made(o.token, { html: page('', `<a href="/a/${o.image}">the image's page</a><a href="/a/${doc.id}/raw">a page's raw</a>`) });
    expect((await stored(navigation.id)).refs).toEqual([]);
    const file = await made(o.token, { html: page('', `<a href="/a/${o.image}/raw">the image</a>`) });
    expect((await stored(file.id)).refs).toEqual([{ id: o.image, kind: 'image' }]);
  });
});

describe('a download', () => {
  it('packs /a/<id>/raw images, with or without published files beside the page', async () => {
    const o = await owner('aref-download');
    const file = (path: string, content: string, contentType: string) => ({ path, contentType, base64: Buffer.from(content).toString('base64') });
    const plain = await made(o.token, { html: page('', `<img data-af-id="pic" src="/a/${o.image}/raw?w=320" alt="x">`) });
    const bundled = await made(o.token, { html: page('<link rel="stylesheet" href="./site.css">', `<img data-af-id="pic" src="/a/${o.image}/raw" alt="x">`),
      publicationBundle: { entryPath: 'index.html', files: [file('site.css', 'body{color:green}', 'text/css')] } });
    for (const { id } of [plain, bundled]) {
      const response = await download(request(`/a/${id}/download`, { token: o.token.token }), params(id));
      expect(response.status, id).toBe(200);
      const src = new JSDOM(await response.text()).window.document.querySelector('img')!.getAttribute('src');
      expect(src).toMatch(/^data:image\/[a-z]+;base64,/);
    }
  });
});

describe('a dataset cell naming bytes', () => {
  it('resolves only through the reader-access door, and counts as the dataset using them', async () => {
    const o = await owner('aref-cells');
    const secret = await made(o.token, { image: await png('#3333cc'), visibility: 'private' });
    const rows = await made(o.token, { dataset: [{ cover: `/a/${secret.id}/raw` }, { cover: `ref:${o.image}` }] });
    const doc = await made(o.token, { html: page(`<link rel="af-dataset" data-af-name="books" href="/a/${rows.id}">`, '<p>books</p>'), visibility: 'public' });
    const door = (who?: Token) => assets(request(`/a/${doc.id}/assets?u=${encodeURIComponent(`/a/${secret.id}/raw`)}`, who ? { token: who.token } : {}), params(doc.id));
    expect((await door()).status).toBe(404);
    const granted = await door(o.token);
    expect(granted.status).toBe(302);
    expect(granted.headers.get('location')).toMatch(new RegExp(`^/a/${secret.id}/raw\\?v=1`));
    for (const malformed of ['/a/bad/raw', '/a/Zz9Zz9Zz9/raw', `/a/${rows.id}/raw`])
      expect((await assets(request(`/a/${doc.id}/assets?u=${encodeURIComponent(malformed)}`, { token: o.token.token }), params(doc.id))).status, malformed).toBe(404);
    expect([...await storedMediaReferences((await getArtifactById(rows.id))!)].sort()).toEqual([secret.id, o.image].sort());
  });
});
