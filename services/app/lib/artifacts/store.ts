import {artifactQuotaLimit} from './quota-policy';
import {createHash} from 'node:crypto';
import {convertLegacyPage,editableRegions,LiveRegionRefusal} from '../live-regions';
import type { ConnectionSummary } from '@artifactbin/contracts/connectors';
import { isDeepStrictEqual } from 'node:util';
import { libraryVersions } from '@/lib/libraries';
import type {HtmlDatasetLink, HtmlDefaultConnectionLink, HtmlLiveDatasetLink, HtmlPageLink} from '@artifactbin/contracts/html-page';
import { completeMutationReceipt, type MutationReceipt, type MutationReply } from './mutation-receipt';
import { canonicalizeHtmlPage, type HtmlIdentityLedger, type HtmlPageAnalysis, type HtmlPageShape } from '../html-page';
import {parseSource} from '../html-page/html-source';
import {scriptFingerprint} from '../html-autofix';
import {assertOwnerPlacement,assertDestination,newArtifactDestination,permitsMemberPage} from './ownership';
import { identityForUser, type AccessActor, type PublicationActor } from '@/lib/accounts';
import { groupAdminSql, subtreeSql } from '@/lib/groups';
import type {ArtifactDestination} from '@artifactbin/contracts/groups';
import { LEADER_ACCESS_SQL, LIVE_ARTIFACT_SQL, leaderAccessSql, ownedListingPredicate, SHARE_PREDICATE, actingAudiencePredicate, actingReader, actingSharePredicate, groupMemberPredicate, editorScope, lockOrder, ownerScope, replaceNamedShares, sharingScope, writerFor, type ArtifactRow, type Scope } from '@/lib/artifact-access';
import { headBumpSql, notifyArtifactSql } from './table';
import { adoptFollowers, leaderForCreation, refuseAudienceChangeWhileFollowing } from './follows';
import type { DatasetPermissions } from '@artifactbin/contracts/dataset-permissions';
import type { DocumentGraph } from '@artifactbin/contracts/document-update';
import { artifactChannel } from '@artifactbin/contracts/live-channels';
import {
  newEditId,
} from '../document';
import { artifactQuery, loadArtifactDocument, sourceStorage } from './document';
import {normalizeNewHtmlPage} from './new-page';
import { seedOwnerJoin } from '@/lib/social';
import { QueryApprovalError, assertAudienceChange, endQueryApprovals } from '@/lib/query-approvals';
import { claimArtifactId } from './identities';
import { bindDatasetUserScope, datasetCreationDefaults, DatasetError, liveConnectionOf, prepareDatasetReplacement, prepareDatasetRestore, validateDatasetPolicyForRow, validatePublishedDataset } from '@/lib/datasets';
import { userKindOf } from '@/lib/user-kinds';
import { reserveCreation, completeCreation, type CreationOperation } from './creation-ledger';
import { artifactState, observedChange, versionConflict, type ConflictChange } from './state';
import { trackEvent } from '../analytics';
import { ALLOW_PUBLIC_VISIBILITY, getDb, retryOnConflict, type Queryable, actorSubject, emit, generateFileId } from '../platform';
import { COUNTED_ARTIFACT_SQL, assetByteQuotaExceeded, groupAssetByteQuotaExceeded } from './asset-quota';
import { closeLiveRegions, installMigratedRegion, liveRevisionOf, pageLedger, planRegionMerge, planRegionSave, type RegionPlan, type SaveDue } from './regions';
import { docTitleAfterSave } from './doc-title';
import { withWebAssets } from './web-assets';
import type { ArtifactFormat } from '@artifactbin/contracts/artifact-format';
import { Reply, reply, thrownMessage } from '../http';
import { servableDocument } from './servable';
import { ancestorsForMove, notifyParent, parentOf } from './placement';
import type { DatasetAccess, ShareEntry, ShareRole, Visibility } from '@artifactbin/contracts/sharing';

const openAnnotationsSql=(artifactId:string)=>`(SELECT count(*)::int FROM annotations a WHERE a.artifact_id=${artifactId} AND a.root_id IS NULL AND a.deleted_at IS NULL AND a.status='open')`;

// `link_role` is deliberately absent: SUMMARY_COLS does not select it, and a
// listing is an index rather than a bulk read. The general-access role is read
// through the sharing surface, where it is edited.
export type ArtifactSummary = Omit<ArtifactRow, 'source' | 'token_id' | 'actor_user_id' | 'actor_token_id' | 'actor_group_id' | 'content_publisher_user_id' | 'link_role' | 'forked_from' | 'deleted_at'>;

/** The stored representation of one artifact state (built by parseContentInput). */
/** A new live dataset's connection (lib/live-datasets): its fields without secrets, and the secrets sealed to the new ID. */
export interface LiveConnectionInsert { config: Record<string, unknown>; seal: (datasetId: string) => string | null }
/**
 * Update the stored connection and its artifact summary in the caller's locked transaction. The connection
 * revision moves to invalidate cached connections. The artifact version stays at its current value.
 */
export async function saveLiveDatasetConnection(tx: Queryable, id: string, config: Record<string, unknown>, sealed: string | null, summary: ConnectionSummary): Promise<void> {
  await tx.query('UPDATE dataset_connections SET config = $2::jsonb, sealed = $3, revision = revision + 1, updated_at = now() WHERE dataset_id = $1', [id, JSON.stringify(config), sealed]);
  await tx.query(`UPDATE artifacts SET meta = jsonb_set(meta, '{connection}', $2::jsonb), updated_at = now() WHERE id = $1 AND format = 'dataset' AND meta ? 'connection'`, [id, JSON.stringify(summary)]);
}

export interface ArtifactInput {
  /** Server-prepared only; never decoded from caller metadata. */
  htmlPage?:HtmlPageAnalysis;
  /** The page's dataset links and default-connection links, in source order. */
  htmlDatasets?:readonly (HtmlDatasetLink|HtmlDefaultConnectionLink|HtmlLiveDatasetLink)[];
  destination?:ArtifactDestination;
  title?: string | null;
  description?: string | null;
  format: ArtifactFormat;
  source: string | null;
  meta: Record<string, unknown>;
  /** Absent on replace = keep the current value. */
  visibility?: Visibility;
  /** Absent on replace = keep the current value. Datasets only (routes refuse it elsewhere). */
  access?: DatasetAccess;
  /**
   * PLACEMENT, already resolved. The WIRE speaks `parent_id` (an agent holds a
   * folder's id and nothing else); the array is what the parent's own row
   * answers, through lib/folders `resolveParent` — which reads a row, and so
   * runs only AFTER the ownership scope has resolved the row being written.
   * Absent on replace = leave it where it is.
   */
  ancestor_ids?: string[];
  link_role?: ShareRole;
}

const SUMMARY_COLS = 'id, user_id, group_id, title, description, format, meta, version, visibility, access, ancestor_ids, created_at, updated_at, leader_id';

// ── Per-token quota ──────────────────────────────────────────────────────────

/**
 * True when the token is at its artifact cap (0 ⇒ unlimited). Creation-time
 * only — edits never block.
 *
 * `creating` is how many rows the caller is about to make, which is 1 for every
 * ordinary create and more for the ONE call that makes several at once: a fork
 * of an app creates the page PLUS a copy of each dataset it writes, and a cap
 * that only saw the page would let the quota be walked past a dataset at a time.
 */
/**
 * THE COUNT QUOTA FOR A GROUP'S SIGN-INS (lib/accounts `GroupPrincipal`): charged to the GROUP, never the sign-in's
 * rotating token: every row any of the group's sign-ins created, deleted or not, against the same cap.
 */
async function groupArtifactQuotaExceeded(groupId: string, creating = 1): Promise<boolean> {
  const cap = artifactQuotaLimit();
  if (!cap) return false;
  const r = await (await getDb()).query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM artifacts WHERE token_id IN (SELECT id FROM tokens WHERE group_id = $1) AND ${COUNTED_ARTIFACT_SQL}`, [groupId]);
  return (r.rows[0]?.n ?? 0) + creating > cap;
}

export async function artifactQuotaExceeded(tokenId: string, creating = 1): Promise<boolean> {
  const cap = artifactQuotaLimit();
  if (!cap) return false;
  const db = await getDb();
  /*
   * EVERY ROW, deleted or not — the one deliberate reader past the trash gate
   * outside lib/trash, and the only quota rule that survives having no purge.
   * Nothing is ever erased, so a deleted document still occupies its row, its
   * versions, its edit log and its bytes forever; counting live rows alone
   * would make delete-and-recreate an unlimited cap with an extra call in it.
   * The trade is stated in the docs rather than hidden: deleting does not free
   * you to publish another one.
   */
  const r = await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM artifacts WHERE token_id = $1 AND ${COUNTED_ARTIFACT_SQL}`, [tokenId]);
  return (r.rows[0]?.n ?? 0) + creating > cap;
}

/** A group sign-in charges the group; all other publications charge the presenting token. */
export async function publicationCountQuotaExceeded(actor: PublicationActor): Promise<'group' | 'token' | null> {
  if (actor.principalGroup) return await groupArtifactQuotaExceeded(actor.principalGroup.id) ? 'group' : null;
  return await artifactQuotaExceeded(actor.tokenId!) ? 'token' : null;
}

/** First owning report attachment freezes unresolved memberOf scopes atomically. */
async function bindCurrentUserScopes(tx:Queryable,document:ArtifactRow,memberPublication=false):Promise<void> {
 if(document.format!=='html')return;
 const bindings=(document.meta.htmlLinks??[]) as readonly HtmlPageLink[];
 const refs=document.format==='html'?bindings.filter((link):link is HtmlDatasetLink=>link.kind==='dataset'&&link.mode==='live').map(link=>({id:link.datasetId})):(document.meta.refs as Array<{id:string}>|undefined)??[];
 // The one multi-artifact lock order (lib/artifact-access lockOrder): the page is held; its datasets by id.
 for(const ref of [...refs].sort((a,b)=>lockOrder(a.id,b.id))) {
  const dataset=(await artifactQuery<ArtifactRow>(tx,`SELECT *, ${LEADER_ACCESS_SQL} FROM artifacts WHERE id=$1 AND format='dataset' AND deleted_at IS NULL FOR UPDATE`,[ref.id])).rows[0];
  if (!dataset) continue;
  const ownsDataset = document.group_id ? dataset.group_id===document.group_id
    : !dataset.group_id && (document.user_id ? dataset.user_id===document.user_id : dataset.token_id===document.token_id);
  const bound = bindDatasetUserScope(dataset,document.id,!memberPublication&&ownsDataset);
  if (!bound) continue;
  await archiveVersion(tx,dataset);
  const updated=(await artifactQuery<ArtifactRow>(tx,'UPDATE artifacts SET meta=$2,source=$3,version=version+1,edit_id=$4,updated_at=now() WHERE id=$1 RETURNING *',[dataset.id,JSON.stringify(bound.meta),bound.source,newEditId()])).rows[0];
  await logWholeDocumentWrite(tx,dataset,updated);
 }
}

export async function createArtifact(
  tokenId: string | null,
  userId: string | null,
  input: ArtifactInput,
  /**
   * What only CREATION may set, deliberately NOT fields on ArtifactInput: that
   * shape is shared with the replace path, and neither of these is a thing a
   * content write may change.
   *   forkedFrom — provenance; written once and never updated.
   *   linkRole   — GENERAL ACCESS, the role the LINK grants. Every other
   *                creation leaves it NULL (which `linkRoleOf` reads as
   *                'viewer') and the sharing surface owns it afterwards; a
   *                FORK carries the source's, exactly as it carries visibility
   *                and access — the same axis, and carrying the tier while
   *                resetting the role would be incoherent.
   *   datasetPolicy— the stored write policy, copied WITH the dataset it
   *                governs (a fork of an app copies both). Every other route to
   *                a policy is the document data module's `setDatasetPolicy`, which
   *                needs the row to exist first; a copy has no "first".
   *   seedOwnerParticipation — trusted migration may supply false when an exact
   *                captured relation adapter owns membership. Ordinary creation
   *                defaults to the normal accepted owner join.
   *   tx         — run inside the caller's OPEN transaction instead of opening
   *                one. The caller then owns the post-commit effects
   *                (`afterCreated`): reaching trackEvent/notifyParent from
   *                inside a transaction would enqueue a query behind the
   *                transaction that holds PGLite's one connection.
   */
  atCreation: { liveConnection?: LiveConnectionInsert; seedOwnerParticipation?:boolean; reservedId?:string; forkedFrom?: string; linkRole?: ShareRole | null; operation?: CreationOperation | null; shares?:ShareEntry[]; datasetPolicy?: { policy: unknown; revision: number }; tx?: Queryable; persistPrepared?:()=>Promise<unknown>;
    /** A GROUP's sign-in creating (lib/accounts `GroupPrincipal`): `tokenId` is its sign-in's row, `userId` null. */
    pagePublication?: {explicitGroup:boolean;hasShares:boolean;asGroupOwner:boolean;bundleDependency?:boolean};
    principalActor?: AccessActor;
    /** A person creating while acting as a Member of one group (contracts acting): every decision here is that Member's. */
    acting?: AccessActor['acting'];
    /**
     * FOLLOWS: create the row as a follower of `id` (./follows `leaderForCreation`: held until commit, a follower's
     * leader taken in its place), PRIVATE by its own settings (rule 5) and stored under the leader's owner, its
     * creator kept as `creator_user_id` and the head's writer. `may`: who decided the creator may (see the seam).
     */
    leader?: { id: string; may: 'edit' | 'door' };
    /** FOLLOWS: rows this new artifact's bundle wrote for it before it existed, made its private followers (./follows `adoptFollowers`). */
    adopt?: readonly string[] } = {},
): Promise<ArtifactRow> {
  if (!userId && !tokenId) throw new Error("Artifact creation requires a user or token");
  const destination=atCreation.tx ? (input.destination??{type:'personal'} as const) : await newArtifactDestination(atCreation.principalActor??{...identityForUser(userId,tokenId),acting:atCreation.acting??null},input.destination,input.ancestor_ids?.at(-1),memberPagePublication(input,atCreation));
  input={...input,destination};
  let sourceIds: readonly string[] = [];
  let htmlShape: HtmlPageShape | undefined;
  if(input.format==='html'&&input.source){
    const page=normalizeNewHtmlPage(input.source,{},input.htmlPage);
    htmlShape=page.shape;
    input={...input,source:page.html,meta:{...input.meta,htmlIdentity:page.ledger,htmlScriptFingerprint:scriptFingerprint(htmlShape),htmlLibraries:libraryVersions()}};
    sourceIds=page.indexIds();
  }
  // A document is born in the current data syntax (lib/dataflow/data-syntax).
  input = { ...input, meta: { ...input.meta } };
  // INSIDE THE CALLER'S TRANSACTION: no retry (a PK violation has already
  // poisoned it — the ids are reserved beforehand instead) and no post-commit
  // effects, which are the caller's to run once its own transaction commits.
  if (atCreation.tx) return insertArtifact(atCreation.tx, atCreation.reservedId ?? generateFileId(), tokenId, userId, input, sourceIds, atCreation, htmlShape);
  const db = await getDb();
  // Birthday collisions at 62^6 are routine once the table is large, so the
  // PK-violation retry is a working path, not a theoretical one.
  const ID_MINT_ATTEMPTS = 5;
  for (let attempt = 0; ; attempt++) {
    const id = atCreation.reservedId ?? generateFileId();
    try {
      // A group-owned publish locks the group before the page and its datasets (against lib/artifact-access's lock
      // order): a deadlock with a guarded write aborts one side, and the whole creation is retried.
      const row = await retryOnConflict(async() => {
        return db.transaction((tx) => insertArtifact(tx, id, tokenId, userId, input, sourceIds, atCreation, htmlShape));
      });
      await afterCreated(row, userId);
      return row;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (!atCreation.reservedId && code === '23505' && attempt < ID_MINT_ATTEMPTS) continue;
      throw error;
    }
  }
}

/** What a creation says to the rest of the system, AFTER its transaction committed. */
export async function afterCreated(row: ArtifactRow, userId: string | null): Promise<void> {
  void trackEvent('create', row.id, { userId, parentId: parentOf(row) });
  // Its diagrams are drawn to stored SVG in the background; nothing waits on it.
  // A child arriving wakes the folder it landed in, so an open listing
  // re-runs its own query with no reload.
  await notifyParent(parentOf(row));
}

function memberPagePublication(input:ArtifactInput,options:NonNullable<Parameters<typeof createArtifact>[3]>):boolean {
 const publication=options.pagePublication;
 return !!publication && !publication.asGroupOwner && permitsMemberPage({
  format:input.format,visibility:input.visibility,explicitGroup:publication.explicitGroup,
  shares:publication.hasShares||options.shares?.length ? true : undefined,linkRole:options.linkRole,bundleDependency:publication.bundleDependency,
 });
}

/** The creation itself: every row one artifact is born with, and nothing outside the transaction. */
async function insertArtifact(
  tx: Queryable,
  id: string,
  tokenId: string | null,
  userId: string | null,
  input: ArtifactInput,
  sourceIds: readonly string[],
  atCreation: Parameters<typeof createArtifact>[3] = {},
  htmlShape?:HtmlPageShape,
): Promise<ArtifactRow> {
  // The creator as the row records it: ownership, placement and reservations read its ids, never a grant.
  const creatorId = userId ?? tokenId;
  if (!creatorId) throw new Error("Artifact creation requires a user or token");
  // A group's sign-in creates as its principal: never as the bare token its row id names.
  const creator = atCreation.principalActor??{...identityForUser(userId, tokenId),acting:atCreation.acting??null};
  const actorGroupId = creator.principalGroup?.id ?? null;
  await assertOwnerPlacement(tx,{...creator,groupId:input.destination?.type==='group'?input.destination.id:null},input.ancestor_ids??[]);
  const memberPublication=await assertDestination(tx,creator,input.destination??{type:'personal'},memberPagePublication(input,atCreation));
  if (atCreation.operation) await reserveCreation(tx,atCreation.operation);
  await claimArtifactId(tx,id,creator,!!atCreation.reservedId);
  await validatePublishedDataset(tx,input,userId,atCreation.forkedFrom);
  const ownerKind = await userKindOf(userId, tx);
  /*
   * THE SANDBOX CEILING. A test user's work never lists anywhere and is never
   * `public`: it exists to be looked at by the account that minted it and by
   * the other throwaway people in there, and it is ERASED with its owner. A
   * `public` ask is stored as `unlisted` rather than refused — the copy is
   * still reachable by link, which is what the asker wanted it for — and the
   * create reply carries the visibility it really got.
   */
  const visibility = ownerKind === 'testuser'
    ? (input.visibility === 'public' || input.visibility === undefined ? 'unlisted' : input.visibility)
    : input.visibility ??
      (!userId && !actorGroupId ? (ALLOW_PUBLIC_VISIBILITY ? 'public' : 'unlisted')
        : input.format === 'image' || input.format === 'dataset' || input.format === 'pdf' || input.format === 'file' ? 'unlisted' : 'private');
  // A follower is born private under its leader's owner (rule 5): a path that misses the leader fails closed.
  const leader = atCreation.leader ? await leaderForCreation(tx, creator, atCreation.leader.id, atCreation.leader.may) : null;
  const datasetSettings = datasetCreationDefaults(input,atCreation);
  if(input.format==='html'&&input.htmlDatasets)input={...input,meta:{...input.meta,htmlLinks:[...input.htmlDatasets]}};
  if (!!atCreation.liveConnection !== !!liveConnectionOf(input.meta) || (atCreation.liveConnection && input.format !== 'dataset')) throw new Error('A live dataset is created with its connection, and only it');
  const created = await artifactQuery<ArtifactRow>(tx,
  // The genesis edit row makes the creation's edit_id resolvable like any
  // other: an agent that creates and then edits against that id is on an
  // ordinary (if empty) base, not an unknown one. Data-modifying CTEs
  // always execute, so the log row lands even though nothing reads it.
  `WITH created AS (
     INSERT INTO artifacts (id, token_id, user_id, group_id, creator_user_id, title, description, format, source, meta, visibility, link_role, ancestor_ids, edit_id, access, forked_from, actor_user_id, actor_token_id, actor_group_id, dataset_policy, policy_revision, document, leader_id)
     VALUES ($1, CASE WHEN $21::text IS NULL THEN $2 ELSE $22::text END, CASE WHEN $21::text IS NULL THEN (CASE WHEN $19::text IS NULL THEN $3 ELSE NULL END) ELSE $23::text END,
       CASE WHEN $21::text IS NULL THEN $19 ELSE $24::text END, $3, $4, $5, $6, CASE WHEN $18::jsonb IS NULL THEN $7::text ELSE NULL END, $8, $9, $10, $11, $12, $13, $14, $3, $2, $20::text, $16::jsonb, $17::int, $18::jsonb, $21::text) RETURNING *
   ), genesis AS (
     INSERT INTO artifact_edits (artifact_id, edit_id, splice_start, removed, inserted, span_start, span_end, actor_user_id, actor_token_id, actor_group_id, document_state)
     SELECT id, edit_id, 0, '', COALESCE($7::text, ''), 0, 0, $3, $2, $20::text, jsonb_build_object('epoch',COALESCE(document->>'epoch',document#>>'{prose,epoch}'),'version',version) FROM created
   ), reserved AS (
     INSERT INTO artifact_source_ids (artifact_id, source_id, provenance, first_version)
     SELECT $1, value #>> '{}', 'authored', 1 FROM jsonb_array_elements($15::jsonb)
   ), policy_audit AS (
     INSERT INTO dataset_policy_audit (dataset_id, revision, policy, actor_user_id, actor_token_id, actor_group_id)
     SELECT $1, $17::int, $16::jsonb, $3, $2, $20::text WHERE $16::jsonb IS NOT NULL
   )
   SELECT created.*, ${leaderAccessSql('created')} FROM created`,
  [
    id,
    tokenId,
    userId,
    input.title ?? null,
    input.description ?? null,
    input.format,
    input.source,
    JSON.stringify(withWebAssets(input.format, htmlShape??input.source, input.meta)),
    // Accounts create private documents, except assets, born
    // unlisted: a public document reaches them at read time, and a
    // born-private ref bakes a 404 into every shared document that uses
    // it. Routes validate an explicit ask upstream. Decided above, because a
    // test user's ceiling is part of the same one decision.
    leader ? 'private' : visibility,
    // NULL reads as 'viewer' (linkRoleOf), which is what every ordinary
    // creation grants whoever holds the link.
    leader ? null : atCreation.linkRole ?? null,
    input.ancestor_ids ?? [],
    newEditId(),
    datasetSettings.access,
    atCreation.forkedFrom ?? null,
    JSON.stringify(sourceIds),
    // A DATASET carried whole, policy included. NULL for every other
    // creation, which is also what makes the audit CTE above a no-op.
    datasetSettings.policy ? JSON.stringify(datasetSettings.policy) : null,
    datasetSettings.revision,
    sourceStorage(input.format,input.source,!atCreation.forkedFrom).document,
    input.destination?.type==='group'?input.destination.id:null,
    actorGroupId,
    leader?.id ?? null,
    leader?.token_id ?? null,
    leader?.group_id ? null : leader?.user_id ?? null,
    leader?.group_id ?? null,
  ],
  );
  Object.assign(created.rows[0],await writeShares(tx,id,atCreation.shares??[],created.rows[0].sharing_revision??0));
  await bindCurrentUserScopes(tx,created.rows[0],memberPublication);
  if (atCreation.adopt?.length && !leader) await adoptFollowers(tx, { id, user_id: created.rows[0].user_id, group_id: created.rows[0].group_id ?? null }, atCreation.adopt);
  // A live dataset's connection is born with it, in this transaction: its secret fields sealed to this dataset's ID.
  if (atCreation.liveConnection) await tx.query('INSERT INTO dataset_connections (dataset_id, config, sealed) VALUES ($1, $2::jsonb, $3)', [id, JSON.stringify(atCreation.liveConnection.config), atCreation.liveConnection.seal(id)]);
  if(atCreation.seedOwnerParticipation!==false&&input.format==='html'&&userId)await seedOwnerJoin(tx,id,userId);
  if (atCreation.operation) await completeCreation(tx,atCreation.operation,created.rows[0]);
  if(atCreation.persistPrepared)await atCreation.persistPrepared();
  return created.rows[0];
}

async function listArtifactsScoped(scope: Scope): Promise<ArtifactSummary[]> {
  const db = await getDb();
  const r = await db.query<ArtifactSummary>(
    `SELECT ${SUMMARY_COLS} FROM artifacts WHERE artifacts.leader_id IS NULL AND ${scope.where('$1')} ORDER BY updated_at DESC LIMIT 100`,
    [scope.val],
  );
  return r.rows;
}

interface VersionSummary {
  version: number;
  title: string | null;
  description: string | null;
  format: string;
  /**
   * The handle of the account that produced this state, or of the GROUP when an agent signed in as it did (handles are
   * one namespace); null for a token or an unnamed account.
   */
  by: string | null;
  created_at: string;
}

async function archiveVersion(tx: Queryable, current: ArtifactRow): Promise<void> {
  await tx.query(
    `INSERT INTO artifact_versions (artifact_id, version, title, description, format, source, meta, actor_user_id, actor_token_id, actor_group_id, document)
     VALUES ($1, $2, $3, $4, $5, CASE WHEN $10::jsonb IS NULL THEN $6::text ELSE NULL END, $7, $8, $9, $11::text, $10::jsonb) ON CONFLICT DO NOTHING`,
    [current.id, current.version, current.title, current.description, current.format, current.source, JSON.stringify(current.meta), current.actor_user_id, current.actor_token_id,sourceStorage(current.format,current.source,false,current.version).document,current.actor_group_id ?? null],
  );
  await tx.query('UPDATE artifacts SET document_archived_at=now() WHERE id=$1',[current.id]);
}

/**
 * The two actor columns a write stamps, in the order every statement binds them. A group's sign-in stamps no person and
 * its sign-in's token row; the group itself goes in `actor_group_id` (`groupStamp`).
 */
const actorStamp = (actor: AccessActor): [string | null, string | null] => [actor.userId, actor.tokenId || actor.principalGroup?.tokenId || null];
const groupStamp = (actor: AccessActor): string | null => actor.principalGroup?.id ?? null;

/** Full-replace of the share list. A change moves the sharing revision to `base`+1 — the head this write observed — so
 * one write moves it once however many access settings it changes. */
export async function writeShares(tx:Queryable,id:string,shares:ShareEntry[],base:number):Promise<{shares:ShareEntry[];sharing_revision:number}>{
 const normalized=normalizeShares(shares);
 if(await sharesChange(tx,id,normalized)){
  await replaceNamedShares(tx,id,normalized);
  await tx.query('UPDATE artifacts SET sharing_revision=$2 WHERE id=$1',[id,base+1]);
  // Followers share their leader's audience (lib/artifact-access leader): wake their readers at commit.
  await tx.query(`SELECT ${notifyArtifactSql('id','edit_id')} FROM artifacts WHERE leader_id=$1 AND deleted_at IS NULL`,[id]);
 }
 const row=(await tx.query<{sharing_revision:number}>('SELECT sharing_revision FROM artifacts WHERE id=$1',[id])).rows[0];
 return {shares:normalized,sharing_revision:row.sharing_revision};
}

/** Emails lowercased and collapsed (the LAST role given for an address wins), sorted by email. */
const normalizeShares=(shares:ShareEntry[]):ShareEntry[]=>[...new Map(shares.map(entry=>[entry.email.trim().toLowerCase(),entry.role])).entries()].sort(([a],[b])=>a.localeCompare(b)).map(([email,role])=>({email,role}));
const sharesChange=async(tx:Queryable,id:string,normalized:ShareEntry[]):Promise<boolean>=>
 JSON.stringify((await tx.query<ShareEntry>('SELECT email,role FROM artifact_shares WHERE artifact_id=$1 ORDER BY email',[id])).rows)!==JSON.stringify(normalized);

/** The access settings a write asks for: who reaches the row (lib/artifact-access `sharingScope`). */
interface SharingChange { visibility?: Visibility; link_role?: ShareRole; access?: DatasetAccess; shares?: ShareEntry[]; policy?: unknown }

/**
 * May this write make its access changes: yes when none of them changes the locked head `current` (a save that
 * carries the current visibility or link role back changes nothing, so an editor link's ordinary save goes on),
 * otherwise only for an actor who manages sharing (lib/artifact-access `sharingScope`: never by the link, never by
 * the host's document-editor grant). Asked inside the write's transaction, right after its row lock, so a refusal is
 * the same uniform miss a stranger gets before any conflict or named refusal.
 */
async function maySetSharing(tx: Queryable, actor: AccessActor, current: ArtifactRow, change: SharingChange): Promise<boolean> {
  const changed = (change.visibility !== undefined && change.visibility !== current.visibility)
    || (change.link_role !== undefined && change.link_role !== (current.link_role ?? 'viewer'))
    || (change.access !== undefined && change.access !== current.access)
    || (change.policy !== undefined && !isDeepStrictEqual(change.policy, current.dataset_policy ?? null))
    || (change.shares !== undefined && await sharesChange(tx, current.id, normalizeShares(change.shares)));
  if (!changed) return true;
  // A follower's audience is its leader's: refused by name (a dataset's own access and policy are its own).
  const audience = (change.visibility !== undefined && change.visibility !== current.visibility)
    || (change.link_role !== undefined && change.link_role !== (current.link_role ?? 'viewer'))
    || (change.shares !== undefined && await sharesChange(tx, current.id, normalizeShares(change.shares)));
  if (audience) refuseAudienceChangeWhileFollowing(current);
  const scope = sharingScope(actor);
  return (await tx.query('SELECT 1 FROM artifacts WHERE id=$1 AND ' + scope.where('$2'), [current.id, scope.val])).rows.length > 0;
}

/**
 * Whole-document writes (PUT, revert) join the edit protocol rather than
 * sitting outside it: they mint a fresh `edit_id`, log one splice covering the
 * entire old document for restoration/migration. Ordinary markup replacement
 * records its actual node-scoped changes so unrelated stale edits can rebase.
 * Both paths wake live readers.
 * Callers must already hold the row inside `tx`.
 */
async function logWholeDocumentWrite(tx: Queryable, before: ArtifactRow, after: ArtifactRow, _nodeScoped=false): Promise<void> {
  const oldText = before.source ?? '';
  const newText = after.source ?? '';
  await tx.query(
    `INSERT INTO artifact_edits (artifact_id, edit_id, splice_start, removed, inserted, span_start, span_end, actor_user_id, actor_token_id, actor_group_id, changes)
     VALUES ($1, $2, 0, $3, $4, 0, $5, $6, $7, $9::text, $8::jsonb)`,
    [after.id, after.edit_id, oldText, newText, oldText.length, after.actor_user_id, after.actor_token_id, null, after.actor_group_id ?? null],
  );
  await tx.query('SELECT pg_notify($1, $2)', [artifactChannel(after.id), after.edit_id]);
}

/** The locked whole-document write, scoped to ONE transaction and its authorized head.
 * Doors own refusal/policy decisions and content preparation. Publication always archives,
 * bumps/stamps the head and moves any folder subtree.
 * No notification/telemetry outside tx may run here (PGLite has one serialized connection). */
async function lockArtifactWrite(tx: Queryable, actor: AccessActor, id: string, maintenance = false) {
  const scope = maintenance ? {where: (parameter:string) => `${parameter}::text IS NULL`,val:null} : editorScope(actor);
  const current = (await artifactQuery<ArtifactRow>(tx,
    `SELECT *, ${LEADER_ACCESS_SQL} FROM artifacts WHERE id = $1 AND ${scope.where('$2')} FOR UPDATE`, [id, scope.val],
  )).rows[0];
  if (!current) return null;
  return {
    current,
    async publish(content: ArtifactInput, htmlShape?:HtmlPageShape): Promise<ArtifactRow> {
      await archiveVersion(tx, current);
      const updated = (await artifactQuery<ArtifactRow>(tx,
        `UPDATE artifacts
         SET format=$3, source=CASE WHEN $15::jsonb IS NULL THEN $4::text ELSE NULL END, document=$15::jsonb,
             meta=$5, title=$6, description=$7, visibility=COALESCE($9,visibility),
             ancestor_ids=COALESCE($10::text[],ancestor_ids), access=COALESCE($11,access), link_role=COALESCE($14,link_role),
             sharing_revision=sharing_revision+CASE WHEN (COALESCE($9,visibility),COALESCE($11,access),COALESCE($14,link_role)) IS DISTINCT FROM (visibility,access,link_role) THEN 1 ELSE 0 END,
             ${headBumpSql('$8', '$12', '$13', '$16')}
         WHERE id=$1 AND ${scope.where('$2')} RETURNING *, ${LEADER_ACCESS_SQL}`,
        [id, scope.val, content.format, content.source, JSON.stringify(withWebAssets(content.format, htmlShape??content.source, content.meta)),
          content.title !== undefined ? content.title : current.title,
          content.description !== undefined ? content.description : current.description,
          newEditId(), content.visibility ?? null, content.ancestor_ids ?? null, content.access ?? null,
          ...actorStamp(actor), content.link_role ?? null, sourceStorage(content.format, content.source).document, groupStamp(actor)],
      )).rows[0];
      // Its followers' audience moved with it (lib/artifact-access leader): wake their readers at commit.
      if (updated.sharing_revision !== current.sharing_revision) await tx.query(`SELECT ${notifyArtifactSql('id','edit_id')} FROM artifacts WHERE leader_id=$1 AND deleted_at IS NULL`,[id]);
      if (content.ancestor_ids && current.format === 'folder') {
        const swap = ancestorsForMove(current, content.ancestor_ids);
        await tx.query(swap.sql, swap.params);
      }
      // A query approval covers exactly the query it was given: a head that no longer declares it ends it for good.
      if (current.format === 'html') await endQueryApprovals(tx, actor, id, 'edited', updated);
      return updated;
    },
  };
}

/** Restore only reactivates known IDs; replace also reserves newly authored ones. */
async function reconcileSourceIds(tx: Queryable, updated: ArtifactRow, mode: 'restore' | 'replace', sourceIds?:readonly string[]): Promise<void> {
  if (updated.format!=='html' || !updated.source) return;
  const ids = sourceIds??canonicalizeHtmlPage(updated.source).nodeIds;
  const restore = () => tx.query('UPDATE artifact_source_ids SET retired_version=NULL WHERE artifact_id=$1 AND source_id=ANY($2::text[])', [updated.id, ids]);
  if (mode === 'replace') await tx.query(`INSERT INTO artifact_source_ids (artifact_id,source_id,provenance,first_version)
    SELECT $1,value #>> '{}','authored',$2 FROM jsonb_array_elements($3::jsonb) ON CONFLICT DO NOTHING`, [updated.id, updated.version, JSON.stringify(ids)]);
  else await restore();
  await tx.query('UPDATE artifact_source_ids SET retired_version=$2 WHERE artifact_id=$1 AND retired_version IS NULL AND NOT (source_id=ANY($3::text[]))', [updated.id, updated.version, ids]);
  if (mode === 'replace') await restore();
}

/** Every restored head is native, regardless of receipts; archive bytes remain immutable. */
function restoredContent(input: ArtifactInput): ArtifactInput | Reply {
  if (input.format !== 'html') return input;
  try { return {...input, source: convertLegacyPage(input.source ?? '').html}; }
  catch (error) {
    if (error instanceof LiveRegionRefusal) return reply({error: error.code, details: error.details}, 409);
    throw error;
  }
}

type ArtifactWrite = NonNullable<Awaited<ReturnType<typeof lockArtifactWrite>>>;

/** What saving a page's live regions came to: the head that holds their text, each region's sequence in it, and whether it is new. */
export interface RegionSave { published: boolean; version: number; regions: Record<string, number> }

/**
 * SAVING LIVE REGIONS, through the write this transaction holds (the artifacts row FOR UPDATE): every region with
 * unsaved edits is compacted into the saved source (./regions planRegionSave) and published as ONE new version by the
 * normal path (archive, head bump, edit log and its NOTIFY, source ids). An unchanged page publishes nothing. With
 * `due` (the idle backstop) it saves only when some region is due (./regions saveIsDue).
 */
async function saveRegionsLocked(tx: Queryable, actor: AccessActor, write: ArtifactWrite, options: { due?: SaveDue } = {}): Promise<RegionSave> {
  const { current } = write;
  const unchanged = (regions: Record<string, number> = {}): RegionSave => ({ published: false, version: current.version, regions });
  if (current.format !== 'html') return unchanged();
  const plan = await planRegionSave(tx, current, await pageLedger(tx, current), options);
  if (!plan) return unchanged();
  if (plan.html === current.source) return unchanged(await plan.commit(tx, null, actor));
  const named = docTitleAfterSave(current, plan.html), html = named?.html ?? plan.html;
  const input: ArtifactInput = {
    format: 'html', source: html, ...(named ? { title: named.title } : {}),
    meta: { ...current.meta, htmlIdentity: plan.ledger, htmlScriptFingerprint: scriptFingerprint(html), htmlLibraries: libraryVersions(), htmlIdentityCarry: undefined },
  };
  await validatePublishedDataset(tx,input,actor.userId);
  const updated = await write.publish(input);
  await logWholeDocumentWrite(tx, current, updated, true);
  await reconcileSourceIds(tx, updated, 'replace');
  return { published: true, version: updated.version, regions: await plan.commit(tx, updated.version, actor) };
}

/**
 * Saves a page's live regions as one new version inside the caller's transaction (lib/region-sessions: a flush, the
 * last editor leaving, the idle backstop). Null when the actor may not edit the page (the uniform not-found).
 */
export async function saveLiveRegionsInTx(tx: Queryable, actor: AccessActor, id: string, options: { due?: SaveDue } = {}): Promise<RegionSave | null> {
  const write = await lockArtifactWrite(tx, actor, id);
  return write && saveRegionsLocked(tx, actor, write, options);
}

/**
 * A CHECKPOINT BEFORE AN AGENT'S READ (operations get_artifact, read_region): when the page has unsaved live text and
 * the actor may edit it, that text is saved as a version first, so what the agent reads is a saved version and the
 * write it makes from it merges three-way from that version's snapshot (./regions): never re-applying, so never
 * duplicating, people's unsaved typing. True when a version was made; readers (who cannot write) save nothing.
 */
export async function checkpointLiveRegions(actor: AccessActor, id: string): Promise<boolean> {
  const db = await getDb();
  if (!(await db.query("SELECT 1 FROM region_states WHERE artifact_id = $1 AND dirty_since IS NOT NULL AND region_id NOT LIKE 'cell:%' LIMIT 1", [id])).rows.length) return false;
  return (await db.transaction((tx) => saveLiveRegionsInTx(tx, actor, id)))?.published ?? false;
}

async function listVersionsScoped(scope: Scope, id: string): Promise<VersionSummary[] | null> {
  const db = await getDb();
  const owned = await db.query(`SELECT 1 FROM artifacts WHERE id = $1 AND ${scope.where('$2')}`, [id, scope.val]);
  if (owned.rows.length === 0) return null;
  const r = await db.query<VersionSummary>(
    `SELECT v.version, v.title, v.description, v.format, COALESCE(u.username, vg.handle) AS by, v.created_at
     FROM artifact_versions v LEFT JOIN users u ON u.id = v.actor_user_id LEFT JOIN groups vg ON vg.id = v.actor_group_id
     WHERE v.artifact_id = $1 ORDER BY v.version DESC`,
    [id],
  );
  return r.rows;
}

export interface VersionContent extends VersionSummary {
  document?: DocumentGraph | null;
  source: string | null;
  meta: Record<string, unknown>;
}

/**
 * One archived version WITH content (the editor's version viewer). History
 * stays as stored; a version the current code no longer reads throws
 * UnservableDocument (lib/artifacts/servable) for the door to answer.
 */
async function getVersionScoped(scope: Scope, id: string, version: number): Promise<VersionContent | null> {
  const db = await getDb();
  const owned = await db.query(`SELECT 1 FROM artifacts WHERE id = $1 AND ${scope.where('$2')}`, [id, scope.val]);
  if (owned.rows.length === 0) return null;
  const row = await loadArtifactDocument<VersionContent>(db,
    `SELECT v.artifact_id, v.document, v.version, v.title, v.description, v.format, v.source, v.meta, COALESCE(u.username, vg.handle) AS by, v.created_at
     FROM artifact_versions v LEFT JOIN users u ON u.id = v.actor_user_id LEFT JOIN groups vg ON vg.id = v.actor_group_id
     WHERE v.artifact_id = $1 AND v.version = $2`,
    [id, version],
  );
  return row && servableDocument(row);
}

/**
 * Asked for a version of an artifact that exists and is theirs, but which was
 * never archived. Save-less editing bumps `version` on every accepted edit
 * while snapshots COALESCE, so most version numbers are checkpoints that were
 * skipped — and answering the uniform 404 there would claim the artifact does
 * not exist. Ownership is already proved by this point, so naming the real
 * reason leaks nothing. `GET /versions` lists what can actually be restored.
 */
interface VersionNotArchived {
  notArchived: true;
  refusal?: Reply;
}
export function isVersionNotArchived(r: ArtifactRow | null | VersionNotArchived): r is VersionNotArchived {
  return r !== null && 'notArchived' in r;
}

/**
 * The refusal a dataset's WRITE POLICY answers — 409, by name, never the
 * uniform 404. One spelling for every door that has to say it, because a
 * caller learning "policy_locked" once should not meet a second code for the
 * same fact on the next door.
 */
const policyLocked = (detail: string): Reply => reply({error:'policy_locked',detail},409);

/**
 * Revert to an archived version — as a NEW version (the current state is
 * archived first), so a revert is itself revertible and the URL never moves.
 * Null when the artifact or the requested version doesn't exist.
 */
async function revertScoped(actor: AccessActor, id: string, version: number, opts: ReplaceOpts = {}): Promise<ArtifactRow | null | VersionNotArchived> {
  const db = await getDb();
  const scope = editorScope(actor);
  const initial = (await artifactQuery<ArtifactRow>(db,`SELECT *, ${LEADER_ACCESS_SQL} FROM artifacts WHERE id=$1 AND ${scope.where('$2')}`, [id,scope.val])).rows[0];
  if (!initial) return null;
  // A governed dataset is not revertible: restoring an archived table would
  // drop the rows viewers have written under the policy since. The GUARD is
  // unchanged — what changed is that it now says so instead of answering the
  // uniform 404 for a dataset the caller is looking straight at.
  if (initial.dataset_policy) return {notArchived:true,refusal:policyLocked('a dataset with a write policy cannot be reverted — republish the rows you want as the owner')};
  const condition = (row: ArtifactRow, observed: Pick<ReplaceOpts, 'expectedVersion' | 'expectedState'> = opts): Reply | null => {
    const changed = observedChange(row, observed);
    return changed ? reply(versionConflict(row, changed), 409) : null;
  };
  const refusal = condition(initial); if (refusal) return {notArchived:true,refusal};
  let target = (await artifactQuery<Pick<ArtifactRow, 'title' | 'description' | 'format' | 'source' | 'document' | 'meta'>>(db,'SELECT title,description,format,source,document,meta FROM artifact_versions WHERE artifact_id=$1 AND version=$2',[id,version])).rows[0];
  if (!target) return {notArchived:true};
  if(target.format==='markup')return {notArchived:true,refusal:reply({error:'unsupported_format'},400)};

  // Event fires post-txn: an unawaited query from inside the callback would
  // deadlock PGLite's serialized op queue.
  const result: ArtifactRow | null | VersionNotArchived = await db.transaction(async (tx) => {
    let write = await lockArtifactWrite(tx, actor, id);
    if (!write) return null;
    let { current } = write;
    if (current.dataset_policy) return {notArchived:true,refusal:policyLocked('a dataset with a write policy cannot be reverted — republish the rows you want as the owner')};
    const refusal = condition(current); if (refusal) return {notArchived:true,refusal};
    const moved = condition(current, {expectedVersion: initial.version, expectedState: artifactState(initial)}); if (moved) return {notArchived:true,refusal:moved};
    const normalized = restoredContent(target);
    if (normalized instanceof Reply) return {notArchived:true, refusal:normalized};
    target = {...target, ...normalized};
    // A revert replaces the whole page under its live regions: their unsaved typing is saved as its own version
    // first (the revert archives it), then the regions close and their editors reopen from the reverted text.
    const hadRegions = current.format === 'html';
    if (hadRegions && (await saveRegionsLocked(tx, actor, write)).published) {
      write = (await lockArtifactWrite(tx, actor, id))!;
      current = write.current;
    }

    try { target = await prepareDatasetRestore(tx,target,current,actor.userId); }
    catch(error) { if(error instanceof DatasetError)return {notArchived:true,refusal:reply({error:'dataset_error',details:[error.message]},error.status)};throw error; }

    const updated = await write.publish(target);
    await logWholeDocumentWrite(tx, current, updated);
    await reconcileSourceIds(tx, updated, 'restore');
    if (hadRegions) await closeLiveRegions(tx, id);
    return updated;
  });
  if (result && !isVersionNotArchived(result)) { void trackEvent('revert', result.id, { userId: result.user_id }); }
  return result;
}

/**
 * Optimistic-concurrency miss: the caller's `expectedVersion` no longer names
 * the head. Distinct from `null` (unknown/foreign) — routes answer 409, not
 * 404, and report the head version so the caller can read → merge → replay.
 */
type VersionConflict = {conflict: true} & ReturnType<typeof versionConflict>;
const conflictOf = (current: ArtifactRow, changed: ConflictChange): VersionConflict => ({conflict: true, ...versionConflict(current, changed)});
export function isVersionConflict(r: ArtifactRow | null | VersionConflict | Reply): r is VersionConflict {
  return r !== null && 'conflict' in r;
}

export interface ReplaceOpts {
  persistPrepared?:()=>Promise<unknown>;
  mutationReceipt?:MutationReceipt;
  mutationReply?:(row:ArtifactRow)=>Promise<MutationReply>;
  expectedPolicyRevision?:number;
  /** The sharing revision a write of visibility, link role, access or shares observed. */
  expectedSharingRevision?:number;
  shares?:ShareEntry[];

  expectedState?: string;
  /** When set, the replace applies only if it still names the head version. */
  expectedVersion?: number;
  /**
   * An HTML write made from the page WITH its live text (./current-page `live`): applied only while that is still the
   * page's live revision (else `content` conflicts), and its regions merge from the live state rather than the saved one.
   */
  expectedLive?: number;
}

/**
 * Full replace: archive the current state to artifact_versions, then overwrite
 * with version+1 (the format may change). Omitted title/description keep their
 * current values. Null when no artifact matches (unknown/foreign).
 */
async function replaceScoped(
  actor: AccessActor,
  id: string,
  input: ArtifactInput,
  opts: ReplaceOpts = {},
): Promise<ArtifactRow | null | VersionConflict | Reply> {
  const db = await getDb();
  if(input.format==='markup')return reply({error:'unsupported_format'},400);
  // Event and the parent wakeups fire post-txn — an unawaited query from
  // inside the callback would deadlock PGLite's serialized op queue.
  const effects: ReplaceEffects = { moved: null, unchanged: false };
  // Retried whole on a deadlock with a guarded write (lib/platform retryOnConflict); the effects are the last attempt's.
  const result = await retryOnConflict(() => { effects.moved = null; effects.unchanged = false; return db.transaction((tx) => replaceArtifactInTx(tx, actor, id, input, opts, effects)); });
  const { moved, unchanged } = effects;
  const written = result && !unchanged && !isVersionConflict(result) && !(result instanceof Reply) ? result : null;
  if (written) { void trackEvent('update', written.id, { userId: written.user_id }); }
  // BOTH ends of a move wake: the folder the row left and the one it joined.
  if (moved) await wakeParents(moved);
  if (written) sayMoved(actor, written.id, moved);
  return result;
}

/** What a replace leaves for after its commit: the placement it changed, and whether it published at all. */
interface ReplaceEffects { moved: { from: string | null; to: string | null } | null; unchanged: boolean }

/**
 * The replace inside ONE transaction (the caller's): every read and write goes through `tx`, and the after-commit
 * work is reported in `effects`. An HTML page's live regions are merged three-way into the replacement (lib/artifacts
 * regions planRegionMerge), so editors' unsaved typing survives an author's or agent's write from the head; a
 * replacement in another format first saves their typing as its own version, then closes the regions.
 */
async function replaceArtifactInTx(
  tx: Queryable,
  actor: AccessActor,
  id: string,
  input: ArtifactInput,
  opts: ReplaceOpts,
  effects: ReplaceEffects,
): Promise<ArtifactRow | null | VersionConflict | Reply> {
  let write = await lockArtifactWrite(tx, actor, id);
  if (!write) return null;
  let { current } = write;
  if (!await maySetSharing(tx, actor, current, { visibility: input.visibility, link_role: input.link_role, access: input.access, shares: opts.shares })) return null;
  /*
   * A GOVERNED DATASET IS THE OWNER'S TO REPUBLISH — AND NOBODY ELSE'S.
   *
   * This guard used to be `|| current.dataset_policy` on the line above, so
   * every re-push of a dataset carrying a write policy came back as the
   * uniform `not_found` — including the owner's, including one that only
   * added a column. `--policy viewers-write` is the documented way to make a
   * writable dataset, so the shorthand made the dataset permanently
   * unmaintainable and said nothing about why.
   *
   * Who: the ONE ownership rule, asked in SQL (ownerScope), never mirrored
   * in JS here. A named editor was invited to write the document, not to
   * replace the rows other people are writing under the owner's policy, and
   * they are told so BY NAME (`policy_locked`) rather than by a 404.
   */
  if (current.dataset_policy && !(await tx.query('SELECT 1 FROM artifacts WHERE id=$1 AND '+ownerScope(actor).where('$2'), [id, ownerScope(actor).val])).rows.length) {
    return policyLocked('this dataset carries a write policy; only its owner may replace its content');
  }
  if(input.ancestor_ids)await assertOwnerPlacement(tx,writerFor(current),input.ancestor_ids);
  const changed = observedChange(current, opts);
  if (changed) return conflictOf(current, changed);
  // The row is held FOR UPDATE, so no region update commits between this check and the merge below.
  const fromLive = opts.expectedLive !== undefined && current.format === 'html' && input.format === 'html';
  if (fromLive && (await liveRevisionOf(tx, id)).live !== opts.expectedLive) return conflictOf(current, 'content');
  if (opts.expectedSharingRevision !== undefined && (current.sharing_revision ?? 0) !== opts.expectedSharingRevision) return conflictOf(current, 'sharing');
  // A page with a live approved query: only an Admin of its group changes who can open it (lib/query-approvals).
  try { await assertAudienceChange(tx, actor, current, { visibility: input.visibility, link_role: input.link_role, ancestor_ids: input.ancestor_ids, shares: opts.shares }); }
  catch (error) { if (error instanceof QueryApprovalError) return reply(error.body, error.status); throw error; }
  // A page leaving HTML takes its live regions with it: their unsaved typing is saved as its own version first.
  const leavingHtml = current.format === 'html' && input.format !== 'html';
  if (leavingHtml && (await saveRegionsLocked(tx, actor, write)).published) {
    write = (await lockArtifactWrite(tx, actor, id))!;
    current = write.current;
  }
  let regions: RegionPlan | null = null;
  let htmlShape: HtmlPageShape | undefined;
  let indexIds: (()=>readonly string[]) | undefined;
  if(input.format==='html'){
    if(opts.expectedVersion===undefined)return reply({error:'expected_version_required'},400);
    // Only the HTML check sits inside the try: a database failure is not invalid HTML, so it throws on to the route's logged, fixed 500.
    const reserved=(await tx.query<{source_id:string}>('SELECT source_id FROM artifact_source_ids WHERE artifact_id=$1',[id])).rows.map(row=>row.source_id);
    const old=current.meta.htmlIdentity as HtmlIdentityLedger|undefined;
    let page:ReturnType<typeof normalizeNewHtmlPage>;
    try{page=normalizeNewHtmlPage(input.source??'',{previousHtml:current.source??undefined,ledger:{allocatedIds:reserved,nextNodeId:old?.nextNodeId??1}},input.htmlPage);}
    catch(error){if(error instanceof LiveRegionRefusal)return reply({error:error.code,details:error.details},409);return reply({error:'invalid_html',details:[thrownMessage(error,'Invalid HTML')]},400);}
    // Live regions: the written page with editors' unsaved typing merged in, three-way from the head (./regions).
    const merged=current.format==='html'?await planRegionMerge(tx,current,page,{from:fromLive?'live':'saved'}):null;
    if(merged instanceof Reply)return merged;
    regions=merged;
    const html=merged?.html??page.html;
    if(html===page.html){htmlShape=page.shape;indexIds=page.indexIds;}
    else htmlShape=parseSource(html);
    // The version's script fingerprint (lib/html-autofix) lets a reader decide morph vs reload; `htmlIdentityCarry` says how this version's missing IDs were filled (D11).
    input={...input,source:html,meta:{...input.meta,htmlIdentity:merged?.ledger??page.ledger,htmlScriptFingerprint:scriptFingerprint(htmlShape),htmlLibraries:libraryVersions(),htmlIdentityCarry:page.carry?{fromVersion:current.version,...page.carry}:undefined}};
  }
  // Republishing the head's own source (same page, same metadata, nothing else asked) adds no version: the head comes back as the answer.
  if(isUnchangedHtmlRepublish(current,input,opts)){
    effects.unchanged=true;
    if(opts.mutationReceipt&&opts.mutationReply)await completeMutationReceipt(tx,opts.mutationReceipt,await opts.mutationReply(current));
    return current;
  }
  if(input.format==='html')input={...input,meta:{...input.meta,htmlLinks:[...(input.htmlDatasets??[])]}};
  const prepared = await prepareDatasetReplacement(tx,input,current,actor.userId);
  if (prepared instanceof Reply) return prepared;
  const updated = await write.publish(prepared,htmlShape);
  if(opts.shares!==undefined)Object.assign(updated,await writeShares(tx,id,opts.shares,current.sharing_revision??0));
  else updated.shares=(await tx.query<ShareEntry>('SELECT email,role FROM artifact_shares WHERE artifact_id=$1 ORDER BY email',[id])).rows;
  await bindCurrentUserScopes(tx,updated);
  await logWholeDocumentWrite(tx, current, updated,true);
  await reconcileSourceIds(tx, updated, 'replace', indexIds?.());
  if (regions) await regions.commit(tx, updated.version, actor);
  if (leavingHtml) await closeLiveRegions(tx, id);
  if(opts.mutationReceipt&&opts.mutationReply)await completeMutationReceipt(tx,opts.mutationReceipt,await opts.mutationReply(updated));
  if(opts.persistPrepared)await opts.persistPrepared();
  effects.moved = { from: parentOf(current), to: parentOf(updated) };
  return updated;
}

/**
 * True when an HTML replace asks for nothing the head does not already hold: the canonical source is
 * byte-identical and no title, description, placement, access, share, dataset, policy or
 * annotation change rides along. The identity ledger and carry notes are derived from the source, so
 * they are not compared; every other metadata key must match.
 */
function isUnchangedHtmlRepublish(current: ArtifactRow, input: ArtifactInput, opts: ReplaceOpts): boolean {
  if (input.format !== 'html' || current.format !== 'html' || input.source !== current.source) return false;
  if (input.title !== undefined && input.title !== current.title) return false;
  if (input.description !== undefined && input.description !== current.description) return false;
  if (input.visibility !== undefined || input.access !== undefined || input.ancestor_ids !== undefined || input.link_role !== undefined) return false;
  if (input.htmlDatasets?.length || input.destination) return false;
  if (opts.shares !== undefined || opts.expectedPolicyRevision !== undefined) return false;
  return Object.entries(input.meta).every(([key, value]) => value === undefined || key === 'htmlIdentity' || key === 'htmlIdentityCarry' || isDeepStrictEqual(value, current.meta[key]));
}

/**
 * The two channels a placement change wakes — the folder the row LEFT and the
 * one it JOINED — so an open listing at either end re-runs its own query.
 * Deduped, because a rename or a plain content write moves nothing and would
 * otherwise ping the same folder twice.
 */
async function wakeParents({ from, to }: { from: string | null; to: string | null }): Promise<void> {
  for (const id of new Set([from, to])) await notifyParent(id);
}

/**
 * The MOVE, said once, by whichever of the two placement doors ran it — the
 * PATCH that only files a row, and the replace that files it while writing it.
 *
 * Guarded on the ends being DIFFERENT, because a plain content write computes
 * the same pair and would otherwise say a move on every save. Fire-and-forget
 * and outside the transaction, like every other emit here (lib/events).
 */
function sayMoved(actor: AccessActor, id: string, moved: { from: string | null; to: string | null } | null): void {
  if (!moved || moved.from === moved.to) return;
  void emit(actorSubject(actor), 'moved', { kind: 'artifact', id }, { from_parent_id: moved.from, to_parent_id: moved.to });
}

// ── The reference graph ──────────────────────────────────────────────────────

/**
 * The byte quota as the publish door asks it: "is this caller already over?"
 *
 * A closure over the identity, so lib/publish/document/input can guard a tier without
 * knowing who is publishing. The
 * subject is the ACCOUNT when the token has one — a cap keyed on the token
 * alone is bypassed by minting a second one — which lib/asset-quota decides,
 * not this.
 *
 * Its ABSENCE is also what tells the byte tiers they are being previewed:
 * every other ctx member degrades to "do less", and storing the bytes IS what
 * publishing an image or a PDF is, so those two refuse by name instead of
 * quietly working for free (lib/publish/document/input).
 */
export function byteQuotaFor(tokenId: string | null, ownerUserId?: string | null): () => Promise<boolean> {
  return () => assetByteQuotaExceeded(tokenId, ownerUserId);
}
/** The byte quota a publication is charged to: a group's sign-in's GROUP (lib/accounts `GroupPrincipal`), else its token or account. */
export function publisherByteQuota(actor: AccessActor, owner?: Pick<AccessActor, 'tokenId' | 'userId'>): () => Promise<boolean> {
  const groupId = actor.principalGroup?.id;
  if (groupId) return () => groupAssetByteQuotaExceeded(groupId);
  return owner ? byteQuotaFor(owner.tokenId, owner.userId) : byteQuotaFor(actor.tokenId);
}

/** Stable keyset pagination; creation timestamps never move when content is edited. */
interface ArtifactCollectionFilters {group_id?:string;type?:'artifact'|'folder'|'dataset'|'file';visibility?:'private'|'unlisted'|'public';relationship?:'all'|'owned'|'shared';search?:string;parent_id?:string}
export async function listArtifactPageFor(actor: AccessActor, limit: number, cursor?: {created: string; id: string}, filters:ArtifactCollectionFilters={}): Promise<{rows: ArtifactSummary[]; next?: {created: string; id: string}}> {
  // A listing names followers only under their leader (lib/artifact-access leader): the rows here follow nothing.
  const owner=ownedListingPredicate(actor);const values:unknown[]=[owner.val,limit+1];
  const bind=(value:unknown)=>{values.push(value);return '$'+values.length;};
  // Membership is a discovery relationship even when it grants read access only. Acting in one group (lib/accounts
  // `ActingGrant`), that group's (lib/artifact-access acting predicates), over the owner's `<user id> <group id>` at $1.
  const acting=actor.userId&&actor.acting?actingReader('$1',actor.acting.role):null;
  const shared=acting?`(${actingSharePredicate(['viewer','commenter','editor'],acting)} OR ${actingAudiencePredicate(acting)})`
    :actor.userId?`(${SHARE_PREDICATE(['viewer','commenter','editor'],'$1')} OR ${groupMemberPredicate('$1')})`:'FALSE';
  const relationship=filters.relationship??'all';
  const reach=relationship==='owned'?owner.where('$1'):relationship==='shared'?`(${shared} AND NOT (${owner.where('$1')}))`:`(${owner.where('$1')} OR ${shared})`;
  const predicates=[LIVE_ARTIFACT_SQL,'artifacts.leader_id IS NULL',`(${reach})`];
  if(filters.group_id){const group=bind(filters.group_id);
    // Acting, the reader's seat is the acting one; otherwise their own (bound only then: PostgreSQL refuses an unused parameter).
    predicates.push(acting?(acting.role==='admin'?`${group} IN (${subtreeSql(acting.group)})`:`${group}=${acting.group}`):(user=>`(EXISTS (SELECT 1 FROM group_members gm JOIN groups g ON g.id=gm.group_id WHERE gm.group_id=${group} AND gm.user_id=${user} AND g.deleted_at IS NULL) OR ${groupAdminSql(user,group)})`)(bind(actor.userId)));predicates.push(`(artifacts.group_id=${group} OR EXISTS (SELECT 1 FROM artifact_group_shares gs WHERE gs.artifact_id=artifacts.id AND gs.group_id=${group}))`);}
  if(cursor)predicates.push(`(created_at,id)<(${bind(cursor.created)}::timestamptz,${bind(cursor.id)})`);
  if(filters.type)predicates.push(`format=ANY(${bind(filters.type==='file'?['image','pdf','file']:[filters.type==='artifact'?'html':filters.type])}::text[])`);
  if(filters.visibility)predicates.push(`visibility=${bind(filters.visibility)}`);
  if(filters.search)predicates.push(`position(lower(${bind(filters.search)}) in lower(COALESCE(title,'')))>0`);
  if(filters.parent_id)predicates.push(`ancestor_ids[array_length(ancestor_ids,1)]=${bind(filters.parent_id)}`);
  const result=await (await getDb()).query<ArtifactSummary & {page_created:string}>(`SELECT ${SUMMARY_COLS},created_at::text AS page_created FROM artifacts WHERE ${predicates.join(' AND ')} ORDER BY created_at DESC,id DESC LIMIT $2`,values);
  const rows=result.rows.slice(0,limit),last=rows.at(-1);
  return {rows,...(result.rows.length>limit&&last?{next:{created:last.page_created,id:last.id}}:{})};
}

export function listArtifactsFor(actor: AccessActor): Promise<ArtifactSummary[]> {
  return listArtifactsScoped(ownerScope(actor));
}

export function replaceArtifactFor(actor: AccessActor, id: string, input: ArtifactInput, opts: ReplaceOpts = {}): Promise<ArtifactRow | VersionConflict | Reply | null> {
  return replaceScoped(actor, id, input, opts);
}

export async function listVersionPageFor(actor: AccessActor, id: string, limit: number, before?: number, through?:number, filters:{author?:string;since?:string;until?:string}={}): Promise<{rows: VersionSummary[]; next?: number} | null> {
  const scope = editorScope(actor);
  const db = await getDb();
  // Keep authorization and the head/history snapshot in one statement.
  const result = await db.query<VersionSummary & {visible: boolean}>(`
    WITH head AS (SELECT *, ${LEADER_ACCESS_SQL} FROM artifacts WHERE id=$1 AND ${scope.where('$2')}),
    history AS (
      SELECT version,title,description,format,actor_user_id,actor_group_id,updated_at AS created_at FROM head
      UNION ALL
      SELECT v.version,v.title,v.description,v.format,v.actor_user_id,v.actor_group_id,v.created_at
      FROM artifact_versions v WHERE v.artifact_id=$1 AND EXISTS (SELECT 1 FROM head)
    )
    SELECT h.version,h.title,h.description,h.format,COALESCE(u.username,hg.handle) AS by,h.created_at,true AS visible
    FROM history h LEFT JOIN users u ON u.id=h.actor_user_id LEFT JOIN groups hg ON hg.id=h.actor_group_id
    WHERE ($4::bigint IS NULL OR h.version < $4) AND ($5::bigint IS NULL OR h.version <= $5)
      AND ($6::text IS NULL OR COALESCE(u.username,hg.handle) = $6) AND ($7::timestamptz IS NULL OR h.created_at >= $7) AND ($8::timestamptz IS NULL OR h.created_at <= $8)
    ORDER BY h.version DESC LIMIT $3`,
    [id, scope.val, limit + 1, before ?? null,through??null,filters.author??null,filters.since??null,filters.until??null]);
  if (!result.rows.length) {
    const visible = await db.query(`SELECT 1 FROM artifacts WHERE id=$1 AND ${scope.where('$2')}`, [id, scope.val]);
    if (!visible.rows.length) return null;
  }
  const rows = result.rows.slice(0, limit).map(({visible: _visible, ...row}) => row);
  return {rows, ...(result.rows.length > limit ? {next: rows.at(-1)!.version} : {})};
}

export function listVersionsFor(actor: AccessActor, id: string): Promise<VersionSummary[] | null> {
  return listVersionsScoped(editorScope(actor), id);
}

export function getVersionFor(actor: AccessActor, id: string, version: number): Promise<VersionContent | null> {
  return getVersionScoped(editorScope(actor), id, version);
}

/**
 * The version a CAPTURE photographs, in the ROW OWNER's own scope.
 *
 * The exporter shoots the served document in a headless browser that holds no
 * session: it carries the short-lived signed key instead (lib/export-key), and
 * the version ACL for that shot already ran at the export door, on the actor
 * who asked, BEFORE the key was minted. So the render has nothing left to
 * prove with, and this resolves the version as the artifact's own owner —
 * never as the requester, and never without a scope.
 *
 * Only a caller that has verified an export key for THIS row may use it.
 */
export function versionForCapture(row: Pick<ArtifactRow, 'id' | 'user_id' | 'token_id' | 'leader_id'> & Partial<Pick<ArtifactRow,'group_id' | 'leader'>>, version: number): Promise<VersionContent | null> {
  return getVersionScoped(editorScope(writerFor(row)), row.id, version);
}

export function revertArtifactFor(actor: AccessActor, id: string, version: number, opts: ReplaceOpts = {}): Promise<ArtifactRow | null | VersionNotArchived> {
  return revertScoped(actor, id, version, opts);
}

/** What a METADATA write may change: policy ABOUT a row, never its content. */
export interface MetadataPatch {
  policy?:DatasetPermissions|null;
  shares?:ShareEntry[];
  title?: string | null;
  description?: string | null;
  visibility?: Visibility;
  access?: DatasetAccess;
  ancestor_ids?: string[];
  link_role?: ShareRole;
  theme?: string | null;
  template?: string | null;
  colorMode?: 'light' | 'dark' | null;
}

/** Metadata commits as one observed-state transaction, without a content version. */
export function setMetadataFor(actor: AccessActor, id: string, patch: MetadataPatch): Promise<ArtifactRow | null>;
export function setMetadataFor(actor: AccessActor, id: string, patch: MetadataPatch, opts: ReplaceOpts & {allowEditor?:boolean;dryRun?:boolean}): Promise<ArtifactRow | VersionConflict | null>;
export async function setMetadataFor(actor: AccessActor, id: string, patch: MetadataPatch, opts: ReplaceOpts & {allowEditor?:boolean;dryRun?:boolean} = {}): Promise<ArtifactRow | VersionConflict | null> {
  const db = await getDb();
  const scope = opts.allowEditor?editorScope(actor):ownerScope(actor);
  let moved: {from: string | null; to: string | null} | null = null;
  const result = await db.transaction<ArtifactRow | VersionConflict | null>(async tx => {
    const current = (await artifactQuery<ArtifactRow>(tx,`SELECT *, ${LEADER_ACCESS_SQL} FROM artifacts WHERE id=$1 AND ${scope.where('$2')} FOR UPDATE`, [id,scope.val])).rows[0];
    if (!current) return null;
    if(current.format==='markup')return null;
    if(!await maySetSharing(tx,actor,current,patch))return null;
    if(patch.ancestor_ids)await assertOwnerPlacement(tx,writerFor(current),patch.ancestor_ids);
    const changed = observedChange(current, opts);
    if (changed) return conflictOf(current, changed);
    if(patch.policy!==undefined&&current.policy_revision!==opts.expectedPolicyRevision)return conflictOf(current,'policy');
    if(opts.expectedSharingRevision!==undefined&&(current.sharing_revision??0)!==opts.expectedSharingRevision)return conflictOf(current,'sharing');
    const policy=patch.policy===undefined?undefined:validateDatasetPolicyForRow(current,patch.policy);
    if (patch.access && current.format !== 'dataset') return null;
    // A page with a live approved query: only an Admin of its group changes who can open it (lib/query-approvals).
    await assertAudienceChange(tx, actor, current, { visibility: patch.visibility, link_role: patch.link_role, ancestor_ids: patch.ancestor_ids, shares: patch.shares });
    const meta = {...current.meta};
    for (const key of ['theme','template','colorMode'] as const) if (patch[key] !== undefined) meta[key] = patch[key];
    if(opts.dryRun)return {...current,...patch,meta};
    const updated = (await artifactQuery<ArtifactRow>(tx,`UPDATE artifacts SET title=$3,description=$4,meta=$5::jsonb,
      visibility=$6,access=$7,ancestor_ids=$8::text[],link_role=$9,updated_at=now(),actor_user_id=$10,actor_token_id=$11,actor_group_id=$12::text,
      sharing_revision=sharing_revision+CASE WHEN ($6,$7,$9) IS DISTINCT FROM (visibility,access,link_role) THEN 1 ELSE 0 END
      WHERE id=$1 AND ${scope.where('$2')} RETURNING *,${LEADER_ACCESS_SQL},${openAnnotationsSql('artifacts.id')} AS open_annotations`, [id,scope.val,
      patch.title === undefined ? current.title : patch.title?.trim() ?? null,
      patch.description === undefined ? current.description : patch.description,
      JSON.stringify(meta),patch.visibility ?? current.visibility,patch.access ?? current.access,
      patch.ancestor_ids ?? current.ancestor_ids,patch.link_role ?? current.link_role,...actorStamp(actor),groupStamp(actor),
    ])).rows[0];
    if(patch.shares!==undefined)Object.assign(updated,await writeShares(tx,id,patch.shares,current.sharing_revision??0));
    else updated.shares=(await tx.query<ShareEntry>('SELECT email,role FROM artifact_shares WHERE artifact_id=$1 ORDER BY email',[id])).rows;
    if(policy!==undefined){
     const changed=await tx.query<{dataset_policy:DatasetPermissions|null;policy_revision:number}>(`WITH changed AS (
      UPDATE artifacts SET dataset_policy=$2::jsonb,policy_revision=policy_revision+1 WHERE id=$1 RETURNING *, ${LEADER_ACCESS_SQL}
     ), audit AS (
      INSERT INTO dataset_policy_audit(dataset_id,revision,policy,actor_user_id,actor_token_id,actor_group_id)
      SELECT id,policy_revision,dataset_policy,$3,$4,$5::text FROM changed
     ) SELECT dataset_policy,policy_revision FROM changed`,[id,JSON.stringify(policy),actor.userId,actorStamp(actor)[1],groupStamp(actor)]);
     Object.assign(updated,changed.rows[0]);
    }
    if (patch.ancestor_ids && current.format === 'folder') {
      const swap = ancestorsForMove(current,patch.ancestor_ids);
      await tx.query(swap.sql,swap.params);
    }
    if (patch.ancestor_ids) moved = {from:parentOf(current),to:parentOf(updated)};
    return updated;
  });
  if (result && !isVersionConflict(result) && !opts.dryRun) {
    if (moved) {await wakeParents(moved);sayMoved(actor,id,moved);}
    else await notifyParent(parentOf(result));
    if (patch.access || patch.visibility || patch.link_role || patch.shares || patch.policy!==undefined) await db.query('SELECT pg_notify($1,$2)',[artifactChannel(id),result.edit_id]);
    // A leader's audience is its followers' (lib/artifact-access leader): their readers re-decide too.
    if (patch.visibility || patch.link_role || patch.shares) await db.query(`SELECT ${notifyArtifactSql('id','edit_id')} FROM artifacts WHERE leader_id=$1 AND deleted_at IS NULL`,[id]);
  }
  return result;
}

/**
 * A PAGE HELD FOR AN OPERATOR MIGRATION (./follows-migration): the head locked as a maintenance write, and the one change
 * it may make, a new head with the same document re-pointed at other files (`source`, `receipts`), archived and logged
 * as any whole-document write. Never expose this through a public route.
 */
export async function lockPageForMaintenance(tx: Queryable, id: string) {
  const write = await lockArtifactWrite(tx, identityForUser(null), id, true);
  if (!write) return null;
  return {
    current: write.current,
    async republish(source: string, receipts: unknown[]): Promise<ArtifactRow> {
      const updated = await write.publish({ format: 'html', source, meta: { ...write.current.meta, htmlPublicationDependencies: receipts } });
      await logWholeDocumentWrite(tx, write.current, updated);
      return updated;
    },
  };
}

/** Privileged local maintenance door. Never expose this function through a public route. */
export async function migrateLegacyPage(id:string,options:{apply?:boolean}={}):Promise<string>{
 const db=await getDb();
 return db.transaction(async tx=>{
  const actor=identityForUser(null);
  let write=await lockArtifactWrite(tx,actor,id,true);
  if(!write)return 'missing';
  if((await tx.query('SELECT 1 FROM legacy_page_migrations WHERE artifact_id=$1',[id])).rows.length){
   const legacy=write.current.format==='html'&&editableRegions(write.current.source??'').some(region=>region.kind==='rich'||region.kind==='text');
   const live=(await tx.query("SELECT 1 FROM region_states WHERE artifact_id=$1 AND kind IN ('rich','text') AND region_id NOT LIKE 'cell:%' LIMIT 1",[id])).rows.length;
   if(legacy||live)throw new LiveRegionRefusal('unsupported_content',['migrated page contains legacy state']);
   return 'already_migrated';
  }
  if(write.current.format!=='html')return 'ineligible';
  const kinds=editableRegions(write.current.source??'').map(region=>region.kind);
  if(!kinds.includes('rich')&&!kinds.includes('text'))return 'ineligible';
  if(kinds.includes('rich-native-v1'))throw new Error('Mixed generation migration refused');
  const plan=await planRegionSave(tx,write.current,await pageLedger(tx,write.current));
  // Match saveRegionsLocked's complete storage projection, including heading-following titles.
  // Otherwise dry-run accepts dirty docs whose apply fails its post-save equality proof.
  const plannedHtml=plan ? (docTitleAfterSave(write.current,plan.html)?.html??plan.html) : (write.current.source??'');
  const converted=convertLegacyPage(plannedHtml);
  // Saving legacy state can erase unsupported inline anchors: refuse rather than publish such a loss.
  const oldIds=canonicalizeHtmlPage(write.current.source??'').nodeIds;
  const newIds=canonicalizeHtmlPage(converted.html).nodeIds;
  for(const sourceId of oldIds)if(!newIds.includes(sourceId))throw new Error('Migration identity loss');
  if(!converted.states.length)return 'ineligible';
  if(!options.apply)return 'eligible';
  // SQL JSON serialization retains BYTEA as exact hex and timestamp precision, unlike JS row decoding.
  // Rows are ordered by their serialization: unordered they come back in heap order, which every UPDATE reshuffles.
  const backup:Record<string,unknown>={};
  for(const table of ['artifacts','region_states','region_updates','region_snapshots','artifact_source_ids','annotations']){
   const key=table==='artifacts'?'id':'artifact_id';
   const rows=(await tx.query<{value:unknown}>(`SELECT to_jsonb(t) AS value FROM ${table} t WHERE ${key}=$1 ORDER BY to_jsonb(t)::text`,[id])).rows.map(row=>row.value);
   backup[table==='artifacts'?'head':table]=table==='artifacts'?rows[0]:rows;
  }
  const before=write.current;
  if((await saveRegionsLocked(tx,actor,write)).published)write=(await lockArtifactWrite(tx,actor,id,true))!;
  const proof=convertLegacyPage(write.current.source??'');
  if(proof.html!==converted.html)throw new Error('Migration save changed conversion proof');
  const updated=await write.publish({format:'html',source:proof.html,meta:write.current.meta});
  await logWholeDocumentWrite(tx,write.current,updated);
  await closeLiveRegions(tx,id);
  for(const region of proof.states){
   const previousCreatedAt = (backup.region_states as {created_at:string}[]).find(old=>'region_id' in old && old.region_id===region.id)?.created_at??before.created_at;
   await installMigratedRegion(tx,id,updated.version,region,previousCreatedAt);
  }
  const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
  await tx.query('INSERT INTO legacy_page_migrations(artifact_id,backup,receipt) VALUES($1,$2::jsonb,$3::jsonb)',[id,JSON.stringify(backup),JSON.stringify({converter:1,oldVersion:before.version,newVersion:updated.version,oldEdit:before.edit_id,newEdit:updated.edit_id,oldHash:hash(before.source??''),newHash:hash(proof.html)})]);
  return 'migrated';
 });
}
