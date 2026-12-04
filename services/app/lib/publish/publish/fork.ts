import {LiveRegionRefusal} from '@/lib/live-regions';
import {planHtmlClone} from '@/lib/html-publication';
import {authorizeDatasetBinding,DatasetBindingUnsupportedError} from '@/lib/dataset-access';
import { newArtifactDestination, type ArtifactInput, artifactQuotaExceeded, type ArtifactRow, canReadArtifact, createArtifact, getArtifactById, reserveIds, unservable } from '@/lib/artifacts';
import { REWRITTEN_TYPES, readdressPublicationLinks, type BundleReceipt } from '@/lib/html-publication-bundle';
import { objectStore } from '@/lib/object-store';
import { getDb } from '@/lib/platform';
import { fileContentType } from '@artifactbin/contracts/file-types';
import { createHash, randomUUID } from 'node:crypto';
import type {ArtifactDestination} from '@artifactbin/contracts/groups';
import type {Visibility} from '@artifactbin/contracts/sharing';
import { identityForUser, type TokenHoldingActor } from '@/lib/accounts';
import { DatasetError, liveConnectionOf, storeFileContent } from '@/lib/datasets';
import { assertDeclaredQueriesCopyable, LiveDatasetRefusal } from '@/lib/live-datasets';
import { datasetReadAccess } from '@/lib/dataset-permissions';
import { holdsCreatingToken, ownsArtifact, writerFor } from '@/lib/artifact-access';
import { trackEvent } from '@/lib/analytics';
import { Reply, reply } from '@/lib/http';

/**
 * What a forker may change about the copy AS IT IS MADE — the three fields an
 * owner reaches for first. Every value here is already validated by the
 * caller through the shared parsers (lib/artifact-wire
 * `parseVisibilityValue`/`parseFolderField`), so this door does not
 * re-decide, for instance, whether an anonymous token may go private.
 */
export interface ForkOverrides {
  destination?:ArtifactDestination;
  title?: string;
  visibility?: Visibility;
  /** Where the COPY lands, already resolved (lib/folders resolveParent). Absent = the forker's root. */
  ancestor_ids?: string[];
}

/**
 * FORK — the same artifact under a NEW OWNER and a new id, and nothing else.
 *
 * Object-store bytes are REFERENCED rather than re-uploaded (every key is content-addressed, so a
 * fork of a 27 MB sheet costs no bytes).
 *
 * A markup document is RE-PUBLISHED as the forker rather than row-copied, and that is the whole
 * point of the function: refs resolve through `refLoaderForActor(actor)`, so a document whose
 * <Mutation> writes the original owner's dataset, or which reads their private image, is refused
 * BY NAME at this door instead of publishing and failing every write at run time. The refusal
 * Reply passes through verbatim.
 *
 * `overrides` are applied to the copy's stored state rather than written afterwards: a post-hoc
 * title would be a second write, rotating the `edit_id` the create reply just handed back.
 *
 * FORKING AN APP. A page that WRITES a dataset may only be published by someone who owns that
 * dataset (lib/dataflow/refs `validateRefs`), so a fork that kept the original's link was refused
 * for everyone but its owner — an app could not be forked at all. So the fork COPIES each dataset
 * the page writes and cannot write as the forker, under the forker's account, and repoints every
 * link to the copy (`writtenDatasetForkPlan`). Datasets the page only READS keep their id: a read
 * is already permitted, and copying a live source would freeze it at the moment of the fork.
 */
export async function forkArtifact(
  actor: TokenHoldingActor,
  source: ArtifactRow,
  overrides: ForkOverrides = {},
  /**
   * WHO THE COPY BELONGS TO, when that is not the forker: an account forking
   * one of its readable artifacts `as` one of its TEST USERS (lib/testusers).
   *
   * Only ownership moves. The source is still read, the refs are still
   * re-validated and the artifact COUNT quota is still charged AS THE ACCOUNT
   * — a test user has no reach of its own to fork through and no quota of its
   * own to spend, and this door is the single way anything real gets into its
   * sandbox.
   */
  owner: TokenHoldingActor = actor,
): Promise<ForkResult | Reply> {
  /*
   * WHO CREATES vs WHO OWNS. The copy is created BY the forker's token and FOR
   * the owner's account, which is how the artifact COUNT quota lands on the
   * parent: the cap is per TOKEN, a test user has no quota of its own, and rows
   * carrying the test user's token would have been free. Ownership is `user_id`
   * (ownsArtifact reads it first), so the test user owns the copy outright —
   * and erasing it takes the rows, and the parent's count, away again.
   */
  let destination:ArtifactDestination;
  try{destination=await newArtifactDestination(owner,overrides.destination,overrides.ancestor_ids?.at(-1));}
  catch(error){if(error instanceof DatasetError)return reply({error:'invalid_destination',details:[error.message]},error.status);throw error;}
  overrides={...overrides,destination};
  // Created BY the forker's token, owned BY the owner's account: a row principal, never a request's grant.
  // Acting as a Member of one group (contracts acting), the owner's grant rides along: the creation decides as that Member.
  const creator = {...identityForUser(owner.userId, actor.tokenId), acting: owner.acting ?? null};
  /*
   * A FOLDER IS NOT FORKABLE, and the refusal lives HERE so both doors — the
   * one a person clicks and the `fork_artifact` operation — inherit it from the
   * same place. A folder's source names its OWN children table by id, so a copy
   * would faithfully list the original's children; and re-pointing it at the
   * copy would silently rewrite a document the forker never wrote.
   */
  const unforkable = forkRefusal(source);
  if (unforkable) return unforkable;
  // A page's declared queries on a live dataset are copied only by someone who may declare them (lib/live-datasets).
  if (source.format === 'html') { try { await assertDeclaredQueriesCopyable(creator, source); } catch (error) { if (error instanceof LiveDatasetRefusal) return reply(error.body, error.status); throw error; } }
  /*
   * A DATASET COPIES WHAT THE FORKER MAY READ: their role view (lib/dataset-permissions). Owner and editor (and the
   * creating token) copy it whole with its policy; any other reader that sees it whole gets the read-only template
   * (no policy), never the source's rules; a reader whose select rule hides rows or columns cannot copy it yet.
   */
  if (source.format === 'dataset' && !holdsCreatingToken(source, actor)) {
    const decision = await datasetReadAccess(source, actor);
    if (!decision.allowed) return reply({ error: 'not_found' }, 404);
    if (!decision.full) return reply({ error: 'not_forkable', hint: 'Your access shows only part of this dataset: query the rows you can see and publish them as a new dataset.' }, 403);
    if (!decision.admin) source = { ...source, dataset_policy: null, policy_revision: 0 };
  }
  // A copy is born marked current (lib/dataflow/data-syntax): a retired stored shape is never copied into one.
  const retired = unservable(source);
  if (retired) return reply({ error: retired.code, message: retired.message }, retired.status);
  const publicationOwner:TokenHoldingActor=destination.type==='group'?{...identityForUser(null,creator.tokenId),groupId:destination.id}:creator;
  const copied = filesOf(source);
  if(await artifactQuotaExceeded(actor.tokenId,1+copied.length))return reply({error:'quota_exceeded'},403);
  let input = await forkInput(publicationOwner, source, overrides);
  if (input instanceof Reply) return input;
  let reservedId: string | undefined, adopt: string[] = [];
  if (input.format === 'html' && receiptsOf(source.meta).some((receipt) => receipt.kind === 'asset')) ({ input, reservedId, adopt } = await forkPublication(creator, source, input, copied));
  let row: ArtifactRow;
  try { row = await createArtifact(creator.tokenId, creator.userId, input, { acting: creator.acting, forkedFrom: source.id, linkRole: source.link_role, ...(reservedId ? { reservedId } : {}), ...(adopt.length ? { adopt } : {}), ...(source.format==='dataset'?{datasetPolicy:{policy:source.dataset_policy??null,revision:source.policy_revision??0}}:{}) }); }
  catch (error) { if(error instanceof LiveRegionRefusal)return reply({error:error.code,details:error.details},409); throw error; }
  // Against the SOURCE: "this was forked" is a fact about the original, and the
  // forker is who did it. Never inside a transaction (PGLite deadlock).
  void trackEvent('fork', source.id, { userId: actor.userId, forkId: row.id });
  return { artifact: row, datasets: [] };
}

const receiptsOf = (meta: unknown): BundleReceipt[] => {
  const receipts = (meta as { htmlPublicationDependencies?: unknown } | null)?.htmlPublicationDependencies;
  return Array.isArray(receipts) ? receipts as BundleReceipt[] : [];
};
/** A published page's files (images, PDFs, CSS, JS, any file), each copied for a fork as the copy's own follower. */
const filesOf = (source: ArtifactRow): BundleReceipt[] => source.format === 'html'
  ? receiptsOf(source.meta).filter((receipt) => receipt.kind === 'asset' && /^\d+$/.test(receipt.revision))
  : [];

/**
 * A FORK'S FILES, ITS OWN. A published page names its files at its own door (`/a/<page>/assets?dependency=&revision=`),
 * and its text files (CSS, JS) name their siblings there too, so the copy would load everything through the original's
 * door, which its readers may not reach. The copy gets an id now, and every file the original's owner may still read
 * is copied, owned like the copy, recorded as the copy's own (`page`), and made the copy's private FOLLOWER as the copy
 * is created (lib/artifacts follows: rule 6, a second page that needs the same bytes gets its own follower):
 *  - a text file is stored again with its links pointed at the copy (lib/html-publication-bundle readdressPublicationLinks);
 *  - any other file (an image, a PDF) is a new row naming the SAME stored object (no put: the sweep keeps an object
 *    while any row names its key, lib/object-store);
 *  - the page's own links are pointed at the copy.
 * The copies are written before the page: a page that then fails to write leaves them, owned by the forker.
 */
async function forkPublication(creator: TokenHoldingActor, source: ArtifactRow, input: ArtifactInput, files: readonly BundleReceipt[]): Promise<{ input: ArtifactInput; reservedId: string; adopt: string[] }> {
  const reserved = await reserveIds(creator, createHash('sha256').update('fork_' + randomUUID()).digest('hex'));
  const forkId = reserved[99]!;
  const owner = writerFor(source);
  const stored = new Map<string, { receipt: BundleReceipt; format: ArtifactRow['format']; meta: Record<string, unknown>; text: string | null; contentType: string | null }>();
  for (const receipt of files) {
    if (stored.has(receipt.id + '@' + receipt.revision)) continue;
    const file = await getArtifactById(receipt.id);
    if (!file || !['file', 'image', 'pdf'].includes(file.format) || !(ownsArtifact(file, owner) || await canReadArtifact(file, owner))) continue;
    const meta = String(file.version) === receipt.revision ? file.meta
      : (await (await getDb()).query<{ meta: Record<string, unknown> }>('SELECT meta FROM artifact_versions WHERE artifact_id = $1 AND version = $2', [file.id, Number(receipt.revision)])).rows[0]?.meta;
    const key = (meta as { objectKey?: unknown } | undefined)?.objectKey;
    if (typeof key !== 'string' || !meta) continue;
    const contentType = fileContentType(receipt.path) ?? null;
    const text = contentType && REWRITTEN_TYPES.includes(contentType) ? (await objectStore().get(key)).toString('utf8') : null;
    stored.set(receipt.id + '@' + receipt.revision, { receipt, format: file.format, meta, text, contentType });
  }
  // One reservation is 100 ids (the last is the copy's own): a page with more files reserves again.
  const ids = reserved.slice(0, 99);
  for (let batch = 1; ids.length < stored.size; batch++) ids.push(...await reserveIds(creator, createHash('sha256').update(`fork_${forkId}_${batch}`).digest('hex')));
  const renames = new Map([...stored.keys()].map((key, index) => [key, { id: ids[index]!, revision: '1' }]));
  for (const [key, { receipt, format, meta, text, contentType }] of stored) {
    const name = receipt.path.split('/').at(-1)!;
    const placed = { description: null, title: name, visibility: input.visibility, ...(input.destination ? { destination: input.destination } : {}), ...(input.ancestor_ids ? { ancestor_ids: input.ancestor_ids } : {}) };
    if (text !== null && contentType) {
      const content = await storeFileContent(Buffer.from(readdressPublicationLinks(text, forkId, contentType, renames)), contentType, name);
      if (content instanceof Reply) throw new Error(`fork file ${receipt.path}: ${JSON.stringify(content.body)}`);
      const { derivedTitle: _title, ...file } = content;
      await createArtifact(creator.tokenId, creator.userId, { ...file, ...placed }, { reservedId: renames.get(key)!.id, acting: creator.acting });
    } else {
      // The same bytes, a row of the copy's own naming them (rule 6).
      await createArtifact(creator.tokenId, creator.userId, { format, source: null, meta: { ...meta }, ...placed }, { reservedId: renames.get(key)!.id, acting: creator.acting });
    }
  }
  const receipts = receiptsOf(input.meta).map(({ page: _page, ...receipt }) => {
    const renamed = renames.get(receipt.id + '@' + receipt.revision);
    return renamed ? { ...receipt, ...renamed, page: forkId } : receipt;
  });
  return {
    reservedId: forkId,
    adopt: [...renames.values()].map((renamed) => renamed.id),
    input: { ...input, source: readdressPublicationLinks(input.source ?? '', forkId, 'text/html', renames), meta: { ...input.meta, htmlPublicationDependencies: receipts } },
  };
}

/**
 * WHAT CANNOT BE FORKED AT ALL, decided before anything is copied — and before
 * a DRY RUN answers, so "what would this copy?" and "copy it" refuse the same
 * things in the same words.
 *
 * A FOLDER's source names its OWN children table by id, so a copy would
 * faithfully list the original's children and re-pointing it would silently
 * rewrite a document the forker never wrote.
 */
export function forkRefusal(source: ArtifactRow): Reply | null {
  if (source.format === 'folder') {
    return reply({ error: 'not_forkable', hint: "a folder cannot be forked — create one with format: 'folder' and file documents under it with parent_id" }, 400);
  }
  if (liveConnectionOf(source.meta)) {
    return reply({ error: 'not_forkable', hint: 'a live dataset cannot be copied (its connection holds a secret): create a new live dataset with the connection you want' }, 400);
  }
  return null;
}

/** What one fork made: the copy, and a copied dataset per link it had to repoint. */
interface ForkResult {
  artifact: ArtifactRow;
  /** Empty for everything but an app — `forked_from` is the ORIGINAL dataset this copy was taken from. */
  datasets: Array<{ id: string; forked_from: string }>;
}

/** The copy's stored state, as the forker would have published it. */
async function forkInput(
  actor: TokenHoldingActor,
  source: ArtifactRow,
  overrides: ForkOverrides,
): Promise<ArtifactInput | Reply> {
  // Everything the copy keeps that is not the content itself, with the
  // forker's overrides winning. `link_role` is carried too, but through
  // createArtifact's creation-only argument rather than here: it is not part
  // of ArtifactInput, which the replace path shares. With no placement
  // override, the copy lands at the forker's ROOT — the only place they could
  // have filed it without naming a folder of their own.
  const carried = {
    destination:overrides.destination,
    title: overrides.title ?? source.title,
    description: source.description,
    visibility: overrides.visibility ?? source.visibility,
    access: source.access,
    ...(overrides.ancestor_ids !== undefined ? { ancestor_ids: overrides.ancestor_ids } : {}),
  };
  if(source.format==='html'){
    const {htmlLinks,htmlIdentity,htmlLibraries,...meta}=source.meta;
    try{
      const plan=await planHtmlClone(actor,(htmlLinks??[]) as import('@artifactbin/contracts/html-page').HtmlPageLink[],{authorizeDataset:authorizeDatasetBinding});
      return {...carried,format:'html',source:source.source,meta,...plan};
    }catch(error){
      if(error instanceof DatasetBindingUnsupportedError)return reply({error:error.code,hint:error.hint},400);
      if(error instanceof Error&&error.message==='dataset_not_found')return reply({error:'dataset_not_found'},400);
      throw error;
    }
  }
  return {...carried,format:source.format,source:source.source,meta:source.meta};
}
