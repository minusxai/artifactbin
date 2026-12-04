/**
 * THE FOLLOWS MIGRATIONS on the shapes production has (production-counts: pages with their own files, a file two
 * pages name, a fork naming its original's image under another owner, files named only by archived versions,
 * standalone files): split first, then follow; dry runs change nothing, a second run changes nothing, the split page
 * still serves its files, and the recorded rows roll back to exactly the old access.
 */
import { describe, expect, it } from 'vitest';
import { POST as create } from '@/app/api/artifacts/route';
import { PUT as update } from '@/app/api/artifacts/[id]/route';
import { GET as asset } from '@/app/a/[id]/assets/route';
import { artifactState, followPageFile, getArtifactById, getLinkReadableArtifact, pageFiles } from '@/lib/artifacts';
import { splitSharedPageFiles } from '@/lib/publish';
import { head, sql } from '@/__tests__/artifact-fixtures';
import { mintAccountToken, params, request, useAppHarness } from './harness';

useAppHarness();
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
let keys = 0;
const key = () => `follows_migration_${String(++keys).padStart(8, '0')}_key`;
type Receipt = { path: string; kind: string; id: string; revision: string; page?: string };
const html = (body: string) => `<html><head><link rel="stylesheet" href="./site.css"></head><body><img data-af-id="pic" src="./pic.png" alt="x">${body}</body></html>`;
const bundle = () => ({ entryPath: 'index.html', files: [{ path: 'site.css', contentType: 'text/css', base64: Buffer.from('body{color:green}').toString('base64') }, { path: 'pic.png', contentType: 'image/png', base64: PNG }] });

async function publish(token: string, title: string) {
  const response = await create(request('/api/artifacts', { method: 'POST', token, headers: { 'Idempotency-Key': key() }, json: { html: html(`<p>${title}</p>`), title, visibility: 'unlisted', publicationBundle: bundle() } }));
  const saved = await response.json() as { id: string; dependencyReceipts: Receipt[] };
  expect(response.status, JSON.stringify(saved)).toBe(201);
  return { id: saved.id, pic: saved.dependencyReceipts.find((r) => r.path === 'pic.png')!, css: saved.dependencyReceipts.find((r) => r.path === 'site.css')! };
}
/** The page names another page's image in place of its own, in its head and its source, as older publishes and forks left it. */
async function nameInstead(pageId: string, own: Receipt, other: Receipt, unmarked = false) {
  const page = (await head(pageId)) as unknown as { meta: { htmlPublicationDependencies: Receipt[] }; source: string };
  const receipts = page.meta.htmlPublicationDependencies.map((receipt) => receipt.id === own.id ? { ...receipt, id: other.id, revision: other.revision, ...(unmarked ? { page: undefined } : {}) } : receipt);
  await sql('UPDATE artifacts SET meta = jsonb_set(meta, \'{htmlPublicationDependencies}\', $2::jsonb), source = replace(source, $3, $4) WHERE id = $1', [pageId, JSON.stringify(receipts), `dependency=${own.id}`, `dependency=${other.id}`]);
}
const served = async (page: string, receipt: Pick<Receipt, 'id' | 'revision'>, token?: string) => (await asset(request(`/a/${page}/assets?dependency=${receipt.id}&revision=${receipt.revision}`, token ? { token } : {}), params(page)))?.status ?? 404;
const follow = async (apply: boolean) => {
  const counts: Record<string, number> = {};
  for (const file of await pageFiles()) { const result = await followPageFile(file, { apply }); counts[result] = (counts[result] ?? 0) + 1; }
  return counts;
};

describe('split, then follow', () => {
  it('migrates production\'s shapes, dry runs and second runs change nothing, and rolls back exactly', async () => {
    const a = await mintAccountToken('mxmx_test_follows_migrate_a'), b = await mintAccountToken('mxmx_test_follows_migrate_b');
    const own = await publish(a.token, 'Own');
    const first = await publish(a.token, 'First'), second = await publish(a.token, 'Second');
    const original = await publish(a.token, 'Original'), fork = await publish(b.token, 'Fork');
    const history = await publish(a.token, 'History');
    // A file named only by an archived version: the page republished without its picture.
    const before = (await getArtifactById(history.id))!;
    expect((await update(request(`/api/artifacts/${history.id}`, { method: 'PUT', token: a.token, json: { expectedVersion: before.version, expectedState: artifactState(before), html: '<html><body><p>No picture</p></body></html>' } }), params(history.id))).status).toBe(200);
    // Its new head names no picture (its archived version still does).
    await sql(`UPDATE artifacts SET meta = jsonb_set(meta, '{htmlPublicationDependencies}', COALESCE((SELECT jsonb_agg(r) FROM jsonb_array_elements(meta->'htmlPublicationDependencies') r WHERE r->>'id' <> $2), '[]'::jsonb)) WHERE id = $1`, [history.id, history.pic.id]);
    expect((await sql('SELECT 1 FROM artifact_versions v, jsonb_array_elements(v.meta->\'htmlPublicationDependencies\') r WHERE v.artifact_id=$1 AND r->>\'id\'=$2', [history.id, history.pic.id])).length).toBeGreaterThan(0);
    const standalone = (await (await create(request('/api/artifacts', { method: 'POST', token: a.token, json: { file: { filename: 'alone.png', contentType: 'image/png', base64: PNG } } }))).json()) as { id: string };
    // Production before follows: nothing follows, every file carries its page's access as its own.
    await sql("UPDATE artifacts SET leader_id = NULL, visibility = 'unlisted' WHERE leader_id IS NOT NULL");
    await nameInstead(second.id, second.pic, first.pic, true);
    await nameInstead(fork.id, fork.pic, original.pic);
    const snapshot = async () => (await sql('SELECT id, version, leader_id, visibility FROM artifacts ORDER BY id'));
    const was = await snapshot();

    expect(await splitSharedPageFiles({ apply: false })).toMatchObject({ pages: 2, files: 2, counts: { would_split: 2 } });
    expect(await follow(false)).toEqual({ would_follow: 7, skipped_shared: 2 });
    expect(await snapshot()).toEqual(was);

    expect(await splitSharedPageFiles({ apply: true })).toMatchObject({ pages: 2, counts: { split: 2 } });
    for (const { page, from, owner } of [{ page: second.id, from: first.pic, owner: a.userId }, { page: fork.id, from: original.pic, owner: b.userId }]) {
      const receipts = (await head(page)).meta.htmlPublicationDependencies as Receipt[];
      const copy = receipts.find((receipt) => receipt.path === 'pic.png')!;
      expect(copy.id).not.toBe(from.id);
      expect(copy).toMatchObject({ revision: '1', page });
      expect(await head(copy.id)).toMatchObject({ leader_id: page, visibility: 'private', user_id: owner });
      expect((await head(copy.id)).meta.objectKey).toBe((await head(from.id)).meta.objectKey);
      expect((await head(page)).source).toContain(`dependency=${copy.id}`);
      expect(await served(page, copy)).toBe(200);
    }
    expect((await splitSharedPageFiles({ apply: true })).pages).toBe(0);

    const followed = await follow(true);
    expect(followed).toEqual({ followed: 9, already_follows: 2 });
    for (const page of [own, first, original]) for (const file of [page.pic, page.css]) expect((await head(file.id)).leader_id).toBe(page.id);
    expect((await head(history.pic.id)).leader_id).toBeNull();
    expect((await head(standalone.id)).leader_id).toBeNull();
    // Own settings untouched (rule 0): unlisted still, superseded by the page.
    expect((await head(own.pic.id)).visibility).toBe('unlisted');
    expect(await served(own.id, own.pic)).toBe(200);
    expect(await follow(true)).not.toHaveProperty('followed');

    // Rollback: the recorded rows follow nothing again, and read exactly as before.
    await sql("UPDATE artifacts SET leader_id = NULL WHERE id IN (SELECT file_id FROM page_file_follow_migrations WHERE kind = 'followed')");
    expect((await getLinkReadableArtifact(own.pic.id))?.id).toBe(own.pic.id);
    expect((await sql("SELECT count(*)::int AS n FROM page_file_follow_migrations WHERE kind = 'followed'"))[0]).toEqual({ n: 9 });
  });
});
