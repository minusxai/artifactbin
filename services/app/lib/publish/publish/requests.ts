import {ArtifactParentRefusal,PARENT_REFUSED} from '@/lib/artifacts';
import {LiveRegionRefusal} from '@/lib/live-regions';
import {documentOwner,type UserPagesOwner} from '@/lib/user-pages';
import {preparePublicationBundle,type CreationKeys} from './bundle';
import { FollowRefused, FollowsLeader, followsLeaderBody, getSharingFor, durableMutation, type MutationReceipt, type MutationReply, parseArtifactDestination, newArtifactDestination, permitsMemberPage, type ArtifactInput, publicationCountQuotaExceeded, publisherByteQuota, GroupPersonalDestination, type ArtifactRow, canReadArtifact, createArtifact, prepareCreation, CreationReplay, findDependentsFor, getArtifactById, getArtifactFor, getOwnedArtifactFor, isVersionConflict, versionConflictFor, refLoaderForActor, replaceArtifactFor, setMetadataFor } from '@/lib/artifacts';
import { ownsArtifact, writerFor } from '@/lib/artifact-access';
import { committedOpenAnnotations, createdArtifactWire, parseAccessValue, parseExpectedVersion, parseLinkRoleValue, parseParentField, parseShareEntries, parseSharingRevision, parseVisibilityValue, placementFor, replacedArtifactWire } from '@/lib/artifact-wire';
import {htmlAssetLinks} from '@/lib/html-page';
import type {ParsedHtml} from '@/lib/html-page/html-source';
import { trackEvent } from '@/lib/analytics';
import {authorizeDatasetBinding,DatasetBindingUnsupportedError} from '@/lib/dataset-access';
import type {HtmlDatasetLink, HtmlDeclaredQuery, HtmlDefaultConnectionLink, HtmlLiveDatasetLink} from '@artifactbin/contracts/html-page';
import {actorGroupRole} from '@/lib/groups';
import {hasDefaultConnection} from '@/lib/connections';
import {LiveDatasetRefusal,livePageDeclarations,prepareLiveDataset,withoutSecrets} from '@/lib/live-datasets';
import {liveConnectionOf} from '@/lib/datasets';
/**
 * THE PUBLISH REQUESTS — create, replace and asset refresh, the use cases both
 * auth modes and the operations registry run over one pipeline. Story owns the
 * content pipeline they drive (prepareContentInput, the web-asset cache, the
 * data checks); lib/artifacts owns the storage, the access rules and the wire
 * shapes they answer with (artifacts/wire: the create and replace echoes, the
 * body parsers and the folder placement), so this module calls down into
 * artifacts and nothing in artifacts calls up into it.
 */
import { CONTENT_FIELDS } from '@artifactbin/contracts/artifact-format';
import { identityForUser, shareTargetsRefusal, TEST_ACCOUNT_RESTRICTED, type AccessActor, type PublicationActor } from '@/lib/accounts';
import { prepareCatalog, DatasetError } from '@/lib/datasets';
import { Reply, reply } from '@/lib/http';
import { ID_RE } from '@/lib/platform';
import { prepareContentInput, preparedPersistence, type PreparedContent } from '../prepared/prepare-content';
import { readingPrepared } from '@/lib/object-store';
import { lookupWebAssets, refreshWebAssets, type WebAssetImporter } from '../assets/web-assets';

/** What a creation reads of its request: the idempotency key it replays under and the account it is pinned to. */
const creationKeys=(request?:Request):CreationKeys=>({idempotencyKey:request?.headers.get('Idempotency-Key'),account:request?.headers.get('X-Artifactbin-Account')});

async function updateBundleDependency(actor:PublicationActor,base:string,id:string,body:Record<string,unknown>,key:string):Promise<Reply>{
 // A changed bundle file needs edit access to its own artifact, never page ownership.
 if(!await getArtifactFor(actor,id))return reply({error:'bundle_file_not_editable'},403);
 const saved=await durableMutation(actor,base,key,{id,body},async receipt=>{
  const replaced=await replaceArtifactWithBody(body,actor,id,base,{mutationReceipt:receipt});return {status:replaced.status,body:replaced.body};
 });return reply(saved.body,saved.status);
}

/** A page's data links (stored, live and default-connection) and its declared queries, as publish records them. */
type HtmlDataLinks=readonly (HtmlDatasetLink|HtmlDefaultConnectionLink|HtmlLiveDatasetLink)[];
/**
 * `actor` authorizes the stored links (the page's owner on a replace); `publisher`, the person saving, must own or
 * edit each live dataset the page declares queries on (lib/live-datasets).
 */
async function prepareHtmlDatasets(prepared:PreparedContent,html:unknown,actor:AccessActor,publisher:AccessActor):Promise<{links:HtmlDataLinks;queries:HtmlDeclaredQuery[]}|undefined|Reply>{
 if(typeof html!=='string')return undefined;
 try{
  const {datasets:declared,connections,queries:written}=prepared.htmlPage?.declarations??{datasets:[],connections:[],queries:[]};
  // `default:` reads the install's default connection: refused where the install has none.
  if(connections.length&&!hasDefaultConnection())return reply({error:'default_connection_not_configured',details:connections.map(link=>`link "${link.name}" reads the install's default connection (href="default:${link.namespace}"), and this server has none (DATASETS__DEFAULT_CONNECTION)`)},400);
  const {links,queries}=await livePageDeclarations(actor,publisher,declared,written,connections);
  const datasets=links.filter((link):link is HtmlDatasetLink=>link.kind==='dataset');
  await Promise.all(datasets.map(binding=>authorizeDatasetBinding(actor,binding)));
  return {links:[...links,...connections],queries};
 }catch(error){
  if(error instanceof LiveDatasetRefusal)return reply(error.body,error.status);
  if(error instanceof DatasetBindingUnsupportedError)return reply({error:error.code,hint:error.hint},400);
  return reply({error:'invalid_dataset_binding'},400);
 }
}



async function publicationShares(actor: AccessActor, value: unknown) {
  const shares = parseShareEntries(value);
  if (shares instanceof Reply) return shares;
  const boxed = await shareTargetsRefusal(actor, shares);
  return boxed ? reply({error:TEST_ACCOUNT_RESTRICTED,detail:boxed},403) : shares;
}

function publicationLink(body: Record<string, unknown>) {
  if (body.visibility === null || body.linkRole === null) {
    return reply({error:'invalid_metadata',hint:'visibility and linkRole cannot be null.'},400);
  }
  return parseLinkRoleValue(body.linkRole);
}

/** Create uses defaults for every format; replace derives details only for a complete HTML page. */
function storedPageInput(
  prepared: PreparedContent,
  body: Record<string, unknown>,
  htmlData: {links:HtmlDataLinks;queries:HtmlDeclaredQuery[]}|undefined,
  publication: Record<string, unknown>,
  creating: boolean,
): ArtifactInput {
  const { content, htmlPage } = prepared;
  const derivesDetails = creating || content.format === 'html';
  return {
    ...content,
    htmlPage,
    meta:{...content.meta,...(htmlData?{htmlQueries:htmlData.queries}:{}),...publication},
    ...(htmlData?{htmlDatasets:htmlData.links}:{}),
    ...(body.title===null || typeof body.title==='string' ? {title:body.title} : derivesDetails ? {title:content.derivedTitle} : {}),
    ...(body.description===null || typeof body.description==='string' ? {description:body.description} : derivesDetails ? {description:content.derivedDescription??null} : {}),
  };
}

/**
 * What a page records of its publication (lib/html-publication-bundle PublicationRecord): its files' receipts, and the
 * entry's project path, against which a script's `fetch('./x')` names a file (publishedFileTable).
 */
const publicationRecord=(receipts:unknown[],entryPath:unknown)=>({htmlPublicationDependencies:receipts,...(typeof entryPath==='string'?{htmlPublicationEntryPath:entryPath}:{})});

/**
 * The full-replace pipeline both PUT routes run: read the body, validate the
 * content and the metadata fields, write inside one transaction, and answer.
 *
 * The actor decides scope AND whether `private` is even expressible — a token
 * claimed by an account stamps its artifacts with that account, so the actor's
 * userId IS the row's owner and no extra read is needed.
 */
/** The same pipeline with the body already in hand — what the operations registry calls. */
export async function replaceArtifactWithBody(
  body: Record<string, unknown> | null,
  actor: AccessActor,
  id: string,
  base: string,
  options: {dryRun?:boolean;mutationReceipt?:MutationReceipt;request?:Request;page?:ParsedHtml} = {},
): Promise<Reply> {
  if (!body) return reply({ error: 'invalid_json' }, 400);
  if(['markup','jsx','markdown','document_update'].some(key=>Object.hasOwn(body!,key)))return reply({error:'native_html_required',hint:'Replace native pages with the complete html field and observed version and state.'},400);
  // The row FIRST: refs and imports resolve as the DOCUMENT's owner, never as
  // the writer — an editor (artifact_shares.role) replacing a document that
  // carries its owner's <Mutation> or private image must not fail on assets
  // they could never own. Unreachable is the uniform 404, before any parse.
  const current = await getArtifactFor(actor, id);
  if (!current) return reply({ error: 'not_found' }, 404);
  // A group's sign-in sets what its twin (a direct editor of the group) may on a replace: content, `visibility`, `linkRole`
  // and `access`, as the editor this read reached it as. Named shares, placement, the connection and the policy stay with
  // people (server/group-admission).
  if (actor.principalGroup && ['parent_id','destination','shares','connection','policy','expectedPolicyRevision'].some(key=>Object.hasOwn(body!,key)))
    return reply({ error: 'group_principal_refused', details: ['A sign-in acting as a group changes a page\'s content, visibility, link role and access, never its named shares, placement or policy.'] }, 403);
  if (liveConnectionOf(current.meta) && (CONTENT_FIELDS.some((f) => body![f] !== undefined) || body!.connection !== undefined)) {
    return reply({ error: 'live_dataset_connection', message: 'A live dataset\'s content is its connection: change it with PATCH /api/artifacts/ID/connection (owner and editors); its rows stay in its database.' }, 400);
  }
  if(body.destination!==undefined)return reply({error:'ownership_requires_transfer',hint:'Use the transfer endpoint to change owner.'},400);
  if(Object.hasOwn(body,'policy')||Object.hasOwn(body,'expectedPolicyRevision'))return reply({error:'combined_policy_write',hint:'Publish content first, then change policy in the dataset YAML without replacing content.'},400);
  // Sharing settings use edit access; filing under an owner's folder still checks placement.
  const owned = body.parent_id !== undefined ? await getOwnedArtifactFor(actor, id) : null;
  const owner = writerFor(current);
  if(body.annotation_ops!==undefined)return reply({error:'invalid_annotation_operations'},400);
  const expected = parseExpectedVersion(body);
  if (expected instanceof Reply) return expected;
  let bundleReceipts:unknown[]=[],bundleEntryPath:string|undefined,authored:ParsedHtml|undefined;
  const bundleSupplied=body.publicationBundle!==undefined;
  // The caller's own fields: a bundle save injects the head's visibility and shares below, which are no change.
  const sent=body;
  if(typeof body.html==='string'){
    // A content write is fenced only on what it replaces (lib/artifacts state): a sharing or policy change since the read never refuses it.
    const conflict = versionConflictFor(current, expected);
    if (conflict) return reply(conflict, 409);
    if(body.publicationBundle!==undefined&&(expected.expectedVersion===undefined||expected.expectedState===undefined))return reply({error:'bundle_requires_observed_state'},400);
    // A group's sign-in commits a bundle as itself (its page's existing files only: it creates none for a group page).
    if(body.publicationBundle!==undefined&&((!actor.tokenId&&!actor.principalGroup)||options.dryRun))return reply({error:'bundle_requires_authenticated_commit'},400);
    // Edit access to the page is enough to save a bundle; each file is then
    // authorized on its own (preparePublicationBundle). New files belong to the
    // page owner, so an editor's save never leaves the owner's page depending on
    // the editor's artifacts. The injected visibility/shares are the page's
    // current values, written under the same edit access a plain save has.
    let creator=actor as PublicationActor,newFilesRefused=false;
    if(body.publicationBundle!==undefined){
      if(!await getOwnedArtifactFor(actor,id)){
        // A group page's files can be created as the group only by its editors, who own the page already. A group's
        // sign-in never creates files as the page's owner (a person, their token and quota): it adds none.
        if(current.group_id||actor.principalGroup)newFilesRefused=true;
        else creator={...writerFor(current),tokenId:current.token_id??creator.tokenId!};
      }
      const sharing=await getSharingFor(actor,id);
      body={...body,visibility:body.visibility??current.visibility,shares:body.shares??sharing?.shares};
    }
    const bundled=await preparePublicationBundle(body,actor as PublicationActor,base,creationKeys(options.request),(dependency,dependencyKeys)=>createArtifactFromBodyPrepared(dependency,creator,base,dependencyKeys),(dependencyId,input,key)=>updateBundleDependency(actor as PublicationActor,base,dependencyId,input,key),{id,dependencies:Array.isArray(current.meta.htmlPublicationDependencies)?current.meta.htmlPublicationDependencies:[],creator,newFilesRefused},options.page);
    if(bundled instanceof Reply)return bundled;
    body=bundled.body;bundleReceipts=bundled.receipts;bundleEntryPath=bundled.entryPath;authored=bundled.authored;
  }
  /*
   * A FOLDER HAS NO CONTENT, AND THE REPLACE DOOR IS WHERE THAT IS ENFORCED.
   *
   * Measured on main before this: a plain `PUT {markup}` on a folder answered
   * 200 and rewrote `format` to `'markup'` — which orphaned every child (their
   * `ancestor_ids` still named a row that was no longer a folder), took the row
   * out of the shelf's `folders` partition, and made the id permanently
   * unusable as a `parent_id` (`resolveParent` refuses a non-folder). One
   * `update_artifact` destroyed the folder, irreversibly as far as any door
   * here is concerned.
   *
   * So the row's format is the truth and the body may not change it. Content
   * is refused BY NAME with the code the data tiers already answer — a folder
   * is a place, and `not_editable` is exactly what it means — and the METADATA
   * a folder does have (title, visibility, placement) still goes through, which
   * is how an agent renames one without a second door to learn.
   *
   * Above `parseContentInput` deliberately, for the reason the governance check
   * above gives: that parse FETCHES, and a refused write must not import the
   * caller's images on the way to being refused.
   */
  if (current.format === 'folder') {
    if (CONTENT_FIELDS.some((f) => body[f] !== undefined)) {
      return reply({ error: 'not_editable', details: ['a folder has no content — its page is its listing. Only title, visibility and folder are editable, in the folder YAML you push'] }, 400);
    }
  }
  const prepared: PreparedContent | Reply = current.format === 'folder'
    ? {content: { format: 'folder', source: '', meta: {}, derivedTitle: null }, objects: []}
    : await prepareContentInput({...(current.format==='dataset'?{columns:((current.meta.columns??[]) as import('@artifactbin/contracts/sql').DatasetColumn[]).filter(c=>c.type==='user')}:{}),template:current.meta.template,...body}, {
      authored,
      prepareDataset: (input,objects) => prepareCatalog(input,current,objects),
      loadRef: refLoaderForActor(owner),
      // Account-owned imports may have no historical creator credential.
      // A group's sign-in is charged to its group, never the page owner's token, and imports no remote input.
      overByteQuota: publisherByteQuota(actor, owner),
    }, {allowRemoteInputs:!options.dryRun&&!actor.principalGroup});
  if (prepared instanceof Reply) return prepared;
  const visibility = parseVisibilityValue(body.visibility, !!actor.userId||!!actor.principalGroup);
  if (visibility instanceof Reply) return visibility;
  const parent = parseParentField(body);
  if (parent instanceof Reply) return parent;
  const access = parseAccessValue(body.access, prepared.content.format);
  if (access instanceof Reply) return access;
  const shares = await publicationShares(actor, body.shares);
  if (shares instanceof Reply) return shares;
  const link = publicationLink(body);
  if (link instanceof Reply) return link;
  const expectedSharingRevision=parseSharingRevision(sent);
  if(expectedSharingRevision instanceof Reply)return expectedSharingRevision;
  /*
   * PLACEMENT IS RESOLVED HERE, AFTER the scope answered `current` above — a
   * row this caller cannot reach is the uniform 404 whatever the body says,
   * and validating the parent first would answer 400 for an id that does not
   * exist for them, which is an existence oracle.
   *
   * …and it is the OWNER's verb, which this door alone has to say out loud:
   * the replace scope is `editorScope`, so a named editor reaches this line,
   * while every other way to move a row (the PATCH) is owner-scoped and
   * refuses them with the uniform 404 before a parent is ever looked at. An
   * editor may rewrite the document; filing it — into a folder of the owner's,
   * or out to the root — is not theirs to do (lib/artifacts ownerScope: "delete,
   * sharing, folder, dataset access, listing"). PLACEMENT only: `visibility` and
   * `access` above are on `canGovern`'s list too and this door has always let an
   * editor set them — refused above, on the same one ownership read this
   * shares. The read is what asks, so the ONE ownership rule stays
   * in SQL rather than being mirrored in JS here, and it is paid for only when
   * a placement or a governance field was actually asked for. The refusal is `invalid_parent`, which
   * already conflates "not a folder you may file into" — there is no second
   * code to learn, and it says nothing about whether the parent exists.
   */
  const placement = await placementFor(writerFor(current), parent, { id: current.id, format: current.format }, !!owned);
  if (placement instanceof Reply) return placement;

  const conflict = versionConflictFor(current, expected);
  if (conflict) return reply(conflict, 409);
  const htmlData=await prepareHtmlDatasets(prepared,body.html,owner,actor);if(htmlData instanceof Reply)return htmlData;
  if (options.dryRun) return preflightReply(prepared);
  // The bytes are put as the write transaction's last step, so a refused write stores nothing.
  const persistPrepared=await preparedPersistence(prepared);
  const publication = bundleSupplied ? publicationRecord(bundleReceipts,bundleEntryPath)
    : current.meta.htmlPublicationDependencies ? publicationRecord(current.meta.htmlPublicationDependencies as unknown[],current.meta.htmlPublicationEntryPath) : {};
  const input: ArtifactInput = {
    ...storedPageInput(prepared,body,htmlData,publication,false),
    ...(visibility ? { visibility } : {}),
    ...(placement ? { ancestor_ids: placement.ancestor_ids } : {}),
    ...(access ? { access } : {}),
    ...(link ? {link_role:link} : {}),
  };
  /*
   * A FOLDER'S WRITE IS THE METADATA WRITE — the PATCH door's, not a replace.
   *
   * Everything a folder takes is metadata (the content fields were refused
   * above), so there is nothing to archive and nothing to diff: routing it
   * through the replace door filed an archived copy of an empty state, wrote an
   * edit-log row and moved the version — the one number a caller reads to learn
   * that a document changed — for a rename. One code path (lib/artifacts
   * setMetadataFor) means the browser renaming a folder and an agent's
   * `update_artifact` are the same act, down to the trim on the title. The
   * observed version and state were already answered above, as for any write.
   */
  // Resolve advisory effects before the storage transaction so the exact wire reply
  // can be committed atomically without querying outside PGLite's transaction connection.
  const receiptOwner = await documentOwner(current);
  const dependents = (row: Pick<ArtifactRow,'id'|'format'>) => ['dataset','image','pdf','file'].includes(row.format) ? findDependentsFor(actor,row.id) : null;
  const receiptAffected = options.mutationReceipt ? await dependents({id,format:input.format}) : null;
  const responseBody = (row: ArtifactRow, affected: ArtifactRow[] | null) => ({
    ...replacedArtifactWire(row,base,{affected,openAnnotations:committedOpenAnnotations(row)},receiptOwner),
    ...(bundleReceipts.length?{dependencyReceipts:bundleReceipts}:{}),
  });
  let row;
  // The write's own transaction reads the prepared bytes before its last step stores them.
  try { row = await readingPrepared(prepared.objects, async () => current.format === 'folder'
    ? await setMetadataFor(actor, id, {
      ...(shares!==undefined?{shares}:{}),
      ...(body.title===null || typeof body.title === 'string' ? { title: body.title } : {}),
      ...(visibility ? { visibility } : {}),
      ...(placement ? { ancestor_ids: placement.ancestor_ids } : {}),
    }, {...expected,expectedSharingRevision})
    : await replaceArtifactFor(actor, id, input, {...expected,expectedSharingRevision,shares,persistPrepared,...(options.mutationReceipt?{mutationReceipt:options.mutationReceipt,mutationReply:async(saved:ArtifactRow):Promise<MutationReply>=>({status:200,body:responseBody(saved,receiptAffected)})}:{})}));
  } catch(error) {if(error instanceof DatasetError)return reply({error:"dataset_error",details:[error.message]},error.status);if(error instanceof FollowsLeader)return reply(followsLeaderBody(error.leader),409);throw error;}
  // A refusal the replace composed for itself — `policy_locked` (409) or
  // `policy_mismatch` (400). It exists so this door stops answering the
  // uniform 404 below for a governed dataset the caller is looking straight
  // at; it is already the answer, and is not re-worded here.
  if (row instanceof Reply) return row;
  if (isVersionConflict(row)) { const {conflict:_conflict,...body}=row; return reply(body, 409); }
  if (!row) return reply({ error: 'not_found' }, 404);

  if(row.format==='html')void trackEvent('edit',row.id,{userId:actor.userId??null});

  const affected = options.mutationReceipt ? receiptAffected : await dependents(row);
  return reply(responseBody(row, affected));
}

/**
 * The JSON create pipeline — one implementation for the bearer route and the
 * operations registry (lib/operations). The HTTP route keeps one
 * transport-only branch of its own: a raw `Content-Type: image/*` body, which
 * has no JSON envelope for this function to read.
 */
export async function createArtifactFromBody(body:Record<string,unknown>,actor:PublicationActor,base:string,request?:Request,options:{dryRun?:boolean;page?:ParsedHtml}={}):Promise<Reply>{
 if(options.dryRun&&body.publicationBundle!==undefined)return reply({error:'bundle_preflight_requires_dependency_plan'},400);
 const keys=creationKeys(request);
 // Only files attached to an explicitly targeted new HTML page use its publication allowance.
 // The dependency callback is internal and each dependency rechecks the same destination.
 const bundleDestination=body.destination as {type?:unknown}|undefined;
 const memberBundle=typeof body.html==='string' && bundleDestination?.type==='group'
   && body.shares===undefined && (body.linkRole===undefined || body.linkRole==='viewer')
   && (body.visibility===undefined || ['private','unlisted','public'].includes(String(body.visibility)));
 // A follower page names no destination of its own (its leader owns its access), so the files its bundle writes go where
 // the leader's owner is, as the page itself does (createArtifactFromBodyPrepared): never the account's preference or
 // the deployment default, which a company deployment refuses (its top-level group holds no pages).
 const leaderOwner=typeof body.leader_id==='string'&&ID_RE.test(body.leader_id)?await getArtifactById(body.leader_id):null;
 const dependencyDestination=leaderOwner&&!leaderOwner.deleted_at?(leaderOwner.group_id?{type:'group' as const,id:leaderOwner.group_id}:{type:'personal' as const}):null;
 const bundled=await preparePublicationBundle(body,actor,base,keys,(dependency,dependencyKeys)=>createArtifactFromBodyPrepared(dependencyDestination&&dependency.destination===undefined?{...dependency,destination:dependencyDestination}:dependency,actor,base,dependencyKeys,{bundleDependency:memberBundle||!!dependencyDestination}),(dependencyId,input,key)=>updateBundleDependency(actor,base,dependencyId,input,key),undefined,options.page);
 if(bundled instanceof Reply)return bundled;

 // The files this bundle wrote for the new page (its receipts name it) become the page's private followers as it is created.
 const pageId=bundled.body.reserved_id;
 const adopt=(bundled.receipts as Array<{id?:unknown;page?:unknown}>).flatMap(receipt=>typeof receipt.id==='string'&&receipt.page===pageId?[receipt.id]:[]);
 const created=await createArtifactFromBodyPrepared(bundled.body,actor,base,keys,{...options,page:bundled.authored,bundleReceipts:bundled.receipts,bundleEntryPath:bundled.entryPath,adopt});
 if(!bundled.receipts.length)return created;
 return reply({...created.body,dependencyReceipts:bundled.receipts},created.status);
}

async function createArtifactFromBodyPrepared(
  body: Record<string, unknown>,
  actor: PublicationActor,
  base: string,
  keys: CreationKeys = {},
  options: {dryRun?:boolean;bundleReceipts?:unknown[];bundleEntryPath?:string;bundleDependency?:boolean;page?:ParsedHtml;adopt?:string[]} = {},
): Promise<Reply> {
  // FOLLOWS: `leader_id` creates the artifact as a private follower of an artifact the caller may edit, stored under
  // that artifact's owner (lib/artifacts follows). Its access is the leader's, so none of its own may be asked for.
  const leaderId=body.leader_id;
  if(leaderId!==undefined&&leaderId!==null&&(typeof leaderId!=='string'||!ID_RE.test(leaderId)))return reply({error:'invalid_leader',hint:'leader_id is the id of an artifact you may edit.'},400);
  if(typeof leaderId==='string'&&['visibility','shares','linkRole','destination'].some(key=>body[key]!==undefined))return reply({error:'leader_owns_access',hint:'A follower takes its access and owner from its leader: drop visibility, shares, linkRole and destination.'},400);
  let destination;
  try{destination=parseArtifactDestination(body.destination);}catch(error){if(error instanceof DatasetError)return reply({error:'invalid_destination',details:[error.message]},error.status);throw error;}
  // A follower is stored under its leader's owner, so that owner is its destination: never the account's preference or
  // the deployment default (a company deployment's default is its top-level group, which holds no pages). Whether the
  // caller may edit the leader is decided when the follower is attached (`leader` below), in the same transaction.
  const leaderRow=typeof leaderId==='string'?await getArtifactById(leaderId):null;
  if(typeof leaderId==='string'){
   if(!leaderRow||leaderRow.deleted_at)return reply({error:'leader_not_found',hint:'leader_id must name a live artifact you may edit.'},404);
   destination=leaderRow.group_id?{type:'group' as const,id:leaderRow.group_id}:{type:'personal' as const};
  }
  if(body.reserved_id!==undefined&&(typeof body.reserved_id!=='string'||!ID_RE.test(body.reserved_id)))return reply({error:'invalid_reserved_id'},400);
  if(Object.hasOwn(body,'policy')||Object.hasOwn(body,'expectedPolicyRevision'))return reply({error:'combined_policy_write',hint:'Publish the dataset first, pull its YAML, then change its policy.'},400);
  // LINEAGE. A fork is made locally — a draft with the source's identity stripped
  // and `forked_from` recorded — and its FIRST create presents that id here. The
  // claim is checked, not trusted: provenance may only name a source this actor
  // can actually read, by the same rule `fork_artifact` and the export door use,
  // and unreachable is unknown. Written once at creation; no later write touches it.
  let forkedFrom: string | undefined;
  if (body.forked_from !== undefined && body.forked_from !== null) {
    if (typeof body.forked_from !== 'string' || !ID_RE.test(body.forked_from)) return reply({ error: 'invalid_metadata', hint: 'forked_from is the id of the artifact this copy came from.' }, 400);
    const source = await getArtifactById(body.forked_from);
    if (!source || (!ownsArtifact(source,actor) && !(await canReadArtifact(source, actor)))) return reply({ error: 'not_found', hint: 'forked_from must name an artifact you can read.' }, 404);
    forkedFrom = source.id;
  }
  let receiptOwner:UserPagesOwner|null = null;
  const responseBody = (row: ArtifactRow) => createdArtifactWire(row,base,receiptOwner);
  // A live dataset (`connection`): its secret fields never reach the creation ledger's fingerprint.
  let live:ReturnType<typeof prepareLiveDataset>|undefined;
  if(body.connection!==undefined&&body.connection!==null){
   if(CONTENT_FIELDS.some(field=>body[field]!==undefined&&body[field]!==null))return reply({ error: 'one_of_html_dataset_viz_image_pdf_file' }, 400);
   try{live=prepareLiveDataset(body.connection);}catch(error){if(error instanceof LiveDatasetRefusal)return reply(error.body,error.status);throw error;}
  }
  let operation;
  try {operation = await prepareCreation(actor,base,keys.idempotencyKey,live?{...body,connection:withoutSecrets(body.connection)}:body,row=>({status:201,body:responseBody(row)}),keys.account);}
  catch(error){if(error instanceof LiveRegionRefusal)return reply({error:error.code,details:error.details},409);if(error instanceof CreationReplay)return reply(error.reply.body,error.reply.status);throw error;}
  // A group's sign-in shares nothing (sharing is its Admins'), and its count quota is its group's, never a token's.
  if (actor.principalGroup && body.shares !== undefined) return reply({ error: 'group_principal_refused', details: ['A sign-in acting as a group does not share; ask an Admin of the group.'] }, 403);
  const countQuota = await publicationCountQuotaExceeded(actor);
  if (countQuota === 'group') return reply({ error: 'quota_exceeded', details: ['this group has hit its artifact COUNT quota for agent sign-ins — deleting does not free it'] }, 403);
  if (countQuota === 'token') return reply({ error: 'quota_exceeded', details: ['this token has hit its artifact COUNT quota — deleting does not free it (nothing is erased), so ask your user for another token'] }, 403);
  const shares = await publicationShares(actor, body.shares);
  if (shares instanceof Reply) return shares;
  const link = publicationLink(body);
  if (link instanceof Reply) return link;
  const parent = parseParentField(body);
  if (parent instanceof Reply) return parent;
  // Nothing exists yet to be unreachable, so there is no ordering question
  // here: the parent is the only row being read, and it must be the caller's
  // own folder or this is the one refusal.
  // Resolve and authorize the destination before looking up its folder namespace.
  const visibility = parseVisibilityValue(body.visibility, !!actor.userId||!!actor.principalGroup);
  if (visibility instanceof Reply) return visibility;
  const explicitGroup=destination?.type==='group';
  const pagePublication={explicitGroup,hasShares:body.shares!==undefined,asGroupOwner:false,bundleDependency:options.bundleDependency||!!leaderRow};
  const mayPublishPage=permitsMemberPage({format:typeof body.html==='string'?'html':body.dataset!==undefined?'dataset':body.file!==undefined?'file':undefined,visibility,explicitGroup,shares:body.shares,linkRole:link,bundleDependency:options.bundleDependency||!!leaderRow});
  try{destination=await newArtifactDestination(actor,destination,parent,mayPublishPage);}catch(error){if(error instanceof ArtifactParentRefusal)return reply(PARENT_REFUSED,400);if(error instanceof GroupPersonalDestination)return reply({error:'group_principal_personal_refused',details:[error.message]},403);if(error instanceof DatasetError)return reply({error:'invalid_destination',details:[error.message]},error.status);throw error;}
  const placementOwner = destination.type==='group' ? {...identityForUser(actor.userId,actor.tokenId),groupId:destination.id} : actor;
  const placement = (await placementFor(placementOwner, parent, null)) ?? { ancestor_ids: [] };
  if (placement instanceof Reply) return placement;
  receiptOwner = await documentOwner({user_id:actor.userId,group_id:destination?.type==='group'?destination.id:null});
  // A group publishes as the group: the creating token, no account, the group as owner (never the actor's grant).
  // A group's sign-in resolves what it publishes as itself, by its own rule (never as the group's owner).
  const groupId=destination.type==='group'?destination.id:null;
  const asGroupOwner=!!groupId && !actor.principalGroup && await actorGroupRole(actor,groupId)==='admin';
  pagePublication.asGroupOwner=asGroupOwner;
  const publicationActor:AccessActor=asGroupOwner?{...identityForUser(null,actor.tokenId),groupId}:actor;
  const prepared: PreparedContent | Reply = live ? {content:live.content,objects:[]} : await prepareContentInput(body, {
    creating: true,
    authored: options.page,
    prepareDataset: (input,objects) => prepareCatalog(input,undefined,objects),
    loadRef: refLoaderForActor(publicationActor),
    overByteQuota: publisherByteQuota(actor),
  }, {allowRemoteInputs:!options.dryRun&&!actor.principalGroup});
  if (prepared instanceof Reply) return prepared;
  const access = parseAccessValue(body.access, prepared.content.format);
  if (access instanceof Reply) return access;

  const htmlData=await prepareHtmlDatasets(prepared,body.html,publicationActor,actor);if(htmlData instanceof Reply)return htmlData;
  if (options.dryRun) return preflightReply(prepared);
  // The bytes are put as the write transaction's last step, so a refused write stores nothing.
  const persistPrepared=await preparedPersistence(prepared);
  let row;
  // The creation's own transaction reads the prepared bytes before its last step stores them.
  try{row = await readingPrepared(prepared.objects, () => createArtifact(actor.tokenId ?? actor.principalGroup?.tokenId ?? null, actor.userId, {
    ...storedPageInput(prepared,body,htmlData,options.bundleReceipts?.length?publicationRecord(options.bundleReceipts,options.bundleEntryPath):{},true),
    ...(visibility ? { visibility } : {}),
    ...(access ? { access } : {}),
    ancestor_ids: placement.ancestor_ids,
    destination,
  }, {persistPrepared,pagePublication,...(actor.principalGroup?{principalActor:actor}:{}),...(actor.acting?{acting:actor.acting}:{}),...(live?{liveConnection:live.connection}:{}),reservedId:body.reserved_id as string|undefined,operation,shares,...(link?{linkRole:link}:{}),...(forkedFrom?{forkedFrom}:{}),...(typeof leaderId==='string'?{leader:{id:leaderId,may:'edit' as const}}:{}),...(options.adopt?.length?{adopt:options.adopt}:{})}));}catch(error){if(error instanceof FollowRefused)return reply({error:'leader_not_found',hint:'leader_id must name a live artifact you may edit.'},404);if(error instanceof LiveRegionRefusal)return reply({error:error.code,details:error.details},409);if(error instanceof CreationReplay)return reply(error.reply.body,error.reply.status);if(error instanceof DatasetError)return reply({error:'dataset_error',details:[error.message]},error.status);throw error;}
  return reply(responseBody(row), 201);
}


/**
 * REFRESH — one pipeline, two doors (the `refresh_asset` operation and the
 * owner's menu row), because a bearer agent and a person clicking a menu must
 * not be able to mean different things by it.
 *
 * `url` refreshes one URL we hold. `id` refreshes every external URL a DOCUMENT
 * names that we hold a copy of — the shape a person actually wants ("this deck's
 * pictures are stale"), and the one an agent can call without first knowing
 * which URLs are in there. Publish copies nothing (a written URL is served as
 * written), so a copy exists only where a reader's view asked for one
 * (app/a/[id]/assets); a URL with no copy has nothing to refresh and is left
 * out of the report rather than named as a failure.
 * Reach for the document form is the WRITE scope, not the read one: refreshing
 * changes bytes every reader of every document naming that URL will see, so it
 * belongs to someone who may change the document, and the miss is the uniform
 * 404 that every other door answers.
 *
 * The hourly web-import allowance is the same bucket a publish spends
 * (lib/auth) and is charged PER URL inside `refreshWebAssets`, because these
 * are the same fetches: one call must not buy N of them for one slot. A url
 * that cannot be paid for comes back in `failed` as `rate_limited`, beside the
 * urls that could — a partial refresh is more useful than a refused one.
 */
export async function refreshAssetsFor(
  actor: AccessActor,
  input: { url?: unknown; id?: unknown },
): Promise<Reply> {
  const url = typeof input.url === 'string' && input.url ? input.url : null;
  const id = typeof input.id === 'string' && input.id ? input.id : null;
  if (!url && !id) return reply({ error: 'nothing_to_refresh', details: ['name a url, or the id of a document whose external urls should be refreshed'] }, 400);

  let urls: string[];
  let by: WebAssetImporter = actor;
  if (id) {
    const row = await getArtifactFor(actor, id);
    if (!row) return reply({ error: 'not_found' }, 404);
    const named = row.format==='html' ? htmlAssetLinks(row.source ?? '').imageUrls : [];
    const held = await lookupWebAssets(named);
    urls = named.filter((u) => held.has(u));
    // The bytes belong to whoever the DOCUMENT belongs to, exactly as they did
    // when the view-time door imported them — an editor refreshing does not take them over.
    by = writerFor(row);
  } else {
    urls = [url!];
  }
  return reply(await refreshWebAssets(urls, by));
}

function preflightReply(prepared:PreparedContent):Reply {
  return reply({valid:true,dry_run:true,markup:prepared.content.source,format:prepared.content.format,
    planned:{objects:prepared.objects.length},
    commit_checks:['authorization','quota','references','observed_state']});
}
