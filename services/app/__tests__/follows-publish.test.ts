/**
 * A PAGE'S FILES FOLLOW THE PAGE (lib/artifacts follows; milestones D and E): publishing a page's bundle makes the
 * files and the dataset it writes the page's PRIVATE followers, so they read exactly as the page does; a republish
 * keeps them and creates new files as followers directly; a fork copies every file (images too, naming the same stored
 * bytes) as the fork's own followers, leaving the original's files untouched.
 */
import { describe, expect, it } from 'vitest';
import { POST as create } from '@/app/api/artifacts/route';
import { PUT as update } from '@/app/api/artifacts/[id]/route';
import { GET as asset } from '@/app/a/[id]/assets/route';
import { POST as sqlPost } from '@/app/api/artifacts/[id]/sql/route';
import { artifactState, getArtifactById, updateSharingFor } from '@/lib/artifacts';
import { forkArtifact } from '@/lib/publish';
import { identityForUser } from '@/lib/accounts';
import { Reply } from '@/lib/http';
import { head } from '@/__tests__/artifact-fixtures';
import { mintAccountToken, params, request, useAppHarness } from './harness';

useAppHarness();
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const file = (path: string, contentType: string, base64: string) => ({ path, contentType, base64 });
const text = (content: string) => Buffer.from(content).toString('base64');
const html = (body: string) => `<html><head><link rel="stylesheet" href="./site.css"><link rel="af-dataset" data-af-name="items" href="./items.csv"></head><body><img data-af-id="pic" src="./pic.png" alt="x">${body}</body></html>`;
const files = (css = 'body{color:green}') => [file('site.css', 'text/css', text(css)), file('pic.png', 'image/png', PNG), file('items.csv', 'text/csv', text('title\nseed\n'))];
let keys = 0;
const key = () => `follows_publish_${String(++keys).padStart(8, '0')}_key`;
type Receipt = { path: string; kind: string; id: string; revision: string; page?: string };

async function publish(token: string, visibility: 'private' | 'unlisted' = 'unlisted') {
  const response = await create(request('/api/artifacts', { method: 'POST', token, headers: { 'Idempotency-Key': key() }, json: { html: html('<p>v1</p>'), visibility, publicationBundle: { entryPath: 'index.html', files: files() } } }));
  const saved = await response.json() as { id: string; dependencyReceipts: Receipt[] };
  expect(response.status, JSON.stringify(saved)).toBe(201);
  return saved;
}
const served = async (page: string, receipt: Receipt, token?: string) =>
  (await asset(request(`/a/${page}/assets?dependency=${receipt.id}&revision=${receipt.revision}`, token ? { token } : {}), params(page)))?.status ?? 404;

describe('publishing a page\'s bundle', () => {
  it('makes every file and the dataset it writes the page\'s private followers, readable as the page is', async () => {
    const owner = await mintAccountToken('mxmx_test_follows_publish');
    const saved = await publish(owner.token);
    expect(saved.dependencyReceipts).toHaveLength(3);
    for (const receipt of saved.dependencyReceipts) {
      expect(await head(receipt.id), receipt.path).toMatchObject({ leader_id: saved.id, visibility: 'private', user_id: owner.userId });
    }
    const pic = saved.dependencyReceipts.find((receipt) => receipt.path === 'pic.png')!;
    // Anyone with the page's link reads its file through the page, as before; the file's own address follows the page.
    expect(await served(saved.id, pic)).toBe(200);
    const row = (await getArtifactById(pic.id))!;
    expect(row.leader).toMatchObject({ id: saved.id, visibility: 'unlisted' });
    await updateSharingFor(identityForUser(owner.userId, null), saved.id, { visibility: 'private' });
    expect(await served(saved.id, pic)).toBe(404);
    expect(await served(saved.id, pic, owner.token)).toBe(200);
    // The dataset the bundle wrote follows the page and is written through the page's SQL door, as before.
    const items = saved.dependencyReceipts.find((receipt) => receipt.path === 'items.csv')!;
    const wrote = await sqlPost(request(`/api/artifacts/${saved.id}/sql`, { method: 'POST', token: owner.token, json: { sql: "insert into items (title) values ('after')", revision: '1' } }), params(saved.id));
    expect(wrote.status, await wrote.clone().text()).toBe(200);
    expect((await getArtifactById(items.id))!.version).toBeGreaterThan(Number(items.revision));
  });

  it('a republish keeps its followers and creates a new file as a follower directly', async () => {
    const owner = await mintAccountToken('mxmx_test_follows_republish');
    const saved = await publish(owner.token);
    const before = (await getArtifactById(saved.id))!;
    const mappings = Object.fromEntries(saved.dependencyReceipts.map(({ path, ...mapping }) => [path, mapping]));
    const response = await update(request(`/api/artifacts/${saved.id}`, { method: 'PUT', token: owner.token, headers: { 'Idempotency-Key': key() },
      json: { expectedVersion: before.version, expectedState: artifactState(before), html: html('<p>v2</p><link rel="stylesheet" href="./more.css">'), publicationBundle: { entryPath: 'index.html', files: [...files('body{color:red}'), file('more.css', 'text/css', text('p{margin:0}'))], mappings } } }), params(saved.id));
    const republished = await response.json() as { dependencyReceipts: Receipt[] };
    expect(response.status, JSON.stringify(republished)).toBe(200);
    for (const receipt of republished.dependencyReceipts) expect((await head(receipt.id)).leader_id, receipt.path).toBe(saved.id);
    // A changed file is the same follower at a new revision; a new one is born the page's private follower.
    const css = republished.dependencyReceipts.find((receipt) => receipt.path === 'site.css')!;
    expect(css.id).toBe(saved.dependencyReceipts.find((receipt) => receipt.path === 'site.css')!.id);
    const more = republished.dependencyReceipts.find((receipt) => receipt.path === 'more.css')!;
    expect(await head(more.id)).toMatchObject({ leader_id: saved.id, visibility: 'private', user_id: owner.userId });
  });
});

describe('a fork', () => {
  it('copies every file, images too (the same stored bytes), as the fork\'s own private followers', async () => {
    const owner = await mintAccountToken('mxmx_test_follows_fork_owner'), forker = await mintAccountToken('mxmx_test_follows_forker');
    const saved = await publish(owner.token);
    const source = (await getArtifactById(saved.id))!;
    const forked = await forkArtifact({ ...identityForUser(forker.userId, forker.id), userId: forker.userId, tokenId: forker.id } as never, source, { title: 'Mine' });
    if (forked instanceof Reply) throw new Error(JSON.stringify(forked.body));
    const copy = forked.artifact;
    const receipts = (copy.meta as { htmlPublicationDependencies: Receipt[] }).htmlPublicationDependencies.filter((receipt) => receipt.kind === 'asset');
    expect(receipts.map((receipt) => receipt.path).sort()).toEqual(['pic.png', 'site.css']);
    for (const receipt of receipts) {
      const original = saved.dependencyReceipts.find((item) => item.path === receipt.path)!;
      expect(receipt.id).not.toBe(original.id);
      expect(await head(receipt.id)).toMatchObject({ leader_id: copy.id, visibility: 'private', user_id: forker.userId });
      // The original's file is untouched: still the original page's follower.
      expect((await head(original.id)).leader_id).toBe(saved.id);
    }
    const pic = receipts.find((receipt) => receipt.path === 'pic.png')!;
    const original = saved.dependencyReceipts.find((item) => item.path === 'pic.png')!;
    expect((await head(pic.id)).meta.objectKey).toBe((await head(original.id)).meta.objectKey);
    // The original made private: the fork still serves its own copy to the fork's readers.
    await updateSharingFor(identityForUser(owner.userId, null), saved.id, { visibility: 'private' });
    expect(await served(copy.id, pic, forker.token)).toBe(200);
  });
});
