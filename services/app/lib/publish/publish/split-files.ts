/**
 * THE SPLIT OF SHARED PAGE FILES (operator migration, step 1 of lib/artifacts follows-migration): before files follow
 * their page, every file that more than one live page's current receipts name, or that a page names under another
 * owner (a fork's image from before forks copied every file), is given a copy per page that is not its KEEPER (the
 * oldest live page stored under the file's own owner; none when no page is). As a fork copies (./fork): an image, a
 * PDF or any other file is a new row naming the same stored object; a text file (CSS, JS) of the page that names a
 * renamed file is stored again pointed at the copies, and renamed itself, until nothing it names moved. The page's head
 * is re-pointed at its copies as a new version, each copy its private follower. Dry by default; counts only.
 */
import { createHash } from 'node:crypto';
import { applyPageFileSplit, getArtifactHeadersByIds, pageFiles, pagesForSplit, reserveIds, type ArtifactRow, type PageFile, type SplitCopy } from '@/lib/artifacts';
import { writerFor } from '@/lib/artifact-access';
import { REWRITTEN_TYPES, readdressPublicationLinks, type BundleReceipt } from '@/lib/html-publication-bundle';
import { objectStore } from '@/lib/object-store';
import { getDb } from '@/lib/platform';
import { storeFileContent } from '@/lib/datasets';
import { fileContentType } from '@artifactbin/contracts/file-types';
import { Reply } from '@/lib/http';

const FILE_FORMATS = ['image', 'pdf', 'file'];
const receiptsOf = (page: ArtifactRow): BundleReceipt[] => {
  const receipts = (page.meta as { htmlPublicationDependencies?: unknown }).htmlPublicationDependencies;
  return Array.isArray(receipts) ? receipts as BundleReceipt[] : [];
};
const sameOwner = (a: Pick<ArtifactRow, 'user_id' | 'group_id'>, b: Pick<ArtifactRow, 'user_id' | 'group_id'>) =>
  (a.group_id ?? null) === (b.group_id ?? null) && (a.group_id ? true : (a.user_id ?? null) === (b.user_id ?? null));

/** Which pages need their own copy of which files: every page naming a shared file but its keeper. */
function splitPlan(files: readonly PageFile[], heads: ReadonlyMap<string, Pick<ArtifactRow, 'id' | 'format' | 'user_id' | 'group_id' | 'leader_id'>>, pages: ReadonlyMap<string, ArtifactRow>): Map<string, string[]> {
  const plan = new Map<string, string[]>();
  for (const file of files) {
    const head = heads.get(file.file_id);
    if (!head || !FILE_FORMATS.includes(head.format) || head.leader_id) continue;
    const naming = file.pages.map((id) => pages.get(id)).filter((page): page is ArtifactRow => !!page).sort((a, b) => a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : 1);
    const keeper = naming.find((page) => sameOwner(page, head));
    for (const page of naming) if (page !== keeper) plan.set(page.id, [...plan.get(page.id) ?? [], file.file_id]);
  }
  return plan;
}

/** The metadata a receipt names: the file's head at its revision, else that archived version. */
async function metaAt(receipt: BundleReceipt, head: ArtifactRow | undefined): Promise<Record<string, unknown> | null> {
  if (head && String(head.version) === receipt.revision) return head.meta;
  return (await (await getDb()).query<{ meta: Record<string, unknown> }>("SELECT meta FROM artifact_versions WHERE artifact_id=$1 AND version=$2 AND format IN ('image','pdf','file')", [receipt.id, Number(receipt.revision)])).rows[0]?.meta ?? null;
}

/** Step 1 over the whole installation, one page per transaction (lib/artifacts `applyPageFileSplit`). */
export async function splitSharedPageFiles({ apply }: { apply: boolean }): Promise<{ apply: boolean; pages: number; files: number; counts: Record<string, number> }> {
  const files = await pageFiles();
  const heads = new Map((await getArtifactHeadersByIds(files.map((file) => file.file_id))).map((row) => [row.id, row as ArtifactRow]));
  const pages = new Map((await pagesForSplit([...new Set(files.flatMap((file) => file.pages))])).map((page) => [page.id, page]));
  const plan = splitPlan(files, heads, pages);
  const counts: Record<string, number> = {};
  const count = (key: string) => { counts[key] = (counts[key] ?? 0) + 1; };
  for (const [pageId, shared] of plan) {
    if (!apply) { count('would_split'); continue; }
    try { count(await splitPage(pages.get(pageId)!, new Set(shared), heads)); }
    catch { count('refused'); }
  }
  return { apply, pages: plan.size, files: [...plan.values()].reduce((n, ids) => n + ids.length, 0), counts };
}

async function splitPage(page: ArtifactRow, shared: ReadonlySet<string>, heads: ReadonlyMap<string, ArtifactRow>): Promise<string> {
  const receipts = receiptsOf(page).filter((receipt) => receipt.kind === 'asset' && /^\d+$/.test(receipt.revision));
  const moving = new Map<string, BundleReceipt>();
  for (const receipt of receipts) if (shared.has(receipt.id)) moving.set(`${receipt.id}@${receipt.revision}`, receipt);
  // Text files of this page that name a moving file move too (stored again, pointed at the copies), to a fixed point.
  const texts = new Map<string, { receipt: BundleReceipt; text: string; contentType: string }>();
  for (const receipt of receipts) {
    const contentType = fileContentType(receipt.path) ?? '';
    if (!REWRITTEN_TYPES.includes(contentType)) continue;
    const key = (await metaAt(receipt, heads.get(receipt.id)))?.objectKey;
    if (typeof key === 'string') texts.set(`${receipt.id}@${receipt.revision}`, { receipt, text: (await objectStore().get(key)).toString('utf8'), contentType });
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const [key, { receipt, text }] of texts) if (!moving.has(key) && [...moving.values()].some((moved) => text.includes(`dependency=${moved.id}`))) { moving.set(key, receipt); grew = true; }
  }
  const owner = writerFor(page);
  const ids: string[] = [];
  for (let batch = 0; ids.length < moving.size; batch++) ids.push(...await reserveIds(owner, createHash('sha256').update(`split_${page.id}_${page.version}_${batch}`).digest('hex')));
  const renames = new Map([...moving.keys()].map((key, index) => [key, { id: ids[index]!, revision: '1' }]));
  const copies: SplitCopy[] = [];
  for (const [key, receipt] of moving) {
    const name = receipt.path.split('/').at(-1)!, id = renames.get(key)!.id, text = texts.get(key);
    if (text) {
      const content = await storeFileContent(Buffer.from(readdressPublicationLinks(text.text, page.id, text.contentType, renames)), text.contentType, name);
      if (content instanceof Reply) throw new Error('split: a text file could not be stored again');
      copies.push({ id, from: { id: receipt.id, revision: receipt.revision }, format: content.format, title: name, meta: content.meta });
    } else {
      const head = heads.get(receipt.id), meta = await metaAt(receipt, head);
      if (!head || !meta) return 'skipped_file_gone';
      copies.push({ id, from: { id: receipt.id, revision: receipt.revision }, format: head.format, title: name, meta });
    }
  }
  const next = receiptsOf(page).map(({ page: _page, ...receipt }) => { const renamed = renames.get(`${receipt.id}@${receipt.revision}`); return renamed ? { ...receipt, ...renamed, page: page.id } : { ...receipt, ...(_page ? { page: _page } : {}) }; });
  return applyPageFileSplit(page.id, { version: page.version, source: readdressPublicationLinks(page.source ?? '', page.id, 'text/html', renames), receipts: next, copies });
}
