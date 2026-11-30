/**
 * De-risk probe (not for merge): one statement reads the page's access columns and receipts, the asset's access
 * columns and its meta at the asked revision, and every fact the JS read rule asks for a user-owned page; the JS rule
 * (effectiveRole over facts built from that row) then decides exactly as canReadArtifact does today.
 */
import {describe,expect,it} from 'vitest';
import {mintAccountToken,useAppHarness,request} from '@/__tests__/harness';
import {POST} from '@/app/api/artifacts/route';
import {ANONYMOUS_ACTOR,identityForUser,type AccessActor} from '@/lib/accounts';
import {canReadArtifact,getArtifactById} from '@/lib/artifacts';
import {effectiveRole,liveAccessFacts,ownsArtifact,writerFor,type AccessFacts} from '@/lib/artifact-access';
import {getDb,measureQueries} from '@/lib/platform';
import {reachedGroupsSql} from '@/lib/groups';
import {canRead,maxRole,type ArtifactRole} from '@artifactbin/contracts/sharing';
useAppHarness();
const COLUMNS='id,token_id,user_id,group_id,visibility,link_role,format,version';
const ONE_STATEMENT=`WITH page AS (SELECT ${COLUMNS},meta->'htmlPublicationDependencies' AS receipts FROM artifacts WHERE id=$1 AND deleted_at IS NULL)
SELECT row_to_json(page) AS page,row_to_json(asset) AS asset,
 CASE WHEN asset.version::text IS DISTINCT FROM $5 THEN (SELECT v.meta FROM artifact_versions v WHERE v.artifact_id=$2 AND v.version::text=$5 AND v.format IN ('file','image','pdf')) END AS archived_meta,
 CASE WHEN page.visibility='private' AND $3::text IS NOT NULL THEN json_build_object(
  'kind',(SELECT kind FROM users WHERE id=$3),
  'named',ARRAY(SELECT s.role::text FROM artifact_shares s WHERE s.artifact_id=$1 AND (s.user_id=$3 OR (s.user_id IS NULL AND (s.email=$4 OR s.email=(SELECT email FROM users WHERE id=$3))))),
  'group',ARRAY(SELECT s.role::text FROM artifact_group_shares s JOIN users u ON u.id=$3 WHERE s.artifact_id=$1 AND u.kind='account' AND s.group_id IN (${reachedGroupsSql('$3')}))) END AS facts
FROM page LEFT JOIN LATERAL (SELECT ${COLUMNS},meta FROM artifacts WHERE id=$2 AND deleted_at IS NULL AND format IN ('file','image','pdf')) asset ON true`;
interface Snapshot {kind:string|null;named:ArtifactRole[];group:ArtifactRole[]}
function snapshotFacts(actor:AccessActor,pageId:string,snapshot:Snapshot|null):AccessFacts{
 const live=liveAccessFacts(actor);
 return {...live,
  userKind:async id=>id===actor.userId&&snapshot?snapshot.kind as never:live.userKind(id),
  namedRole:async id=>id===pageId&&snapshot?maxRole(...snapshot.named):live.namedRole(id),
  groupShareRole:async id=>id===pageId&&snapshot?maxRole(...snapshot.group):live.groupShareRole(id)};
}
async function admitOnce(actor:AccessActor,pageId:string,dependency:string,revision:string){
 const db=await getDb();
 return measureQueries(async()=>{
  const row=(await db.query<{page:Record<string,unknown>&{visibility:string;receipts:{id:string;revision:string}[]};asset:Record<string,unknown>|null;archived_meta:unknown;facts:Snapshot|null}>(ONE_STATEMENT,[pageId,dependency,actor.userId,actor.email??'',revision])).rows[0];
  if(!row?.page||!row.asset)return false;
  const page=row.page as never as Parameters<typeof effectiveRole>[0];
  const readable=row.page.visibility!=='private'||canRead(await effectiveRole({...page,token_id:''},{...actor,tokenId:null},snapshotFacts(actor,pageId,row.facts)));
  const receipt=row.page.receipts.some(entry=>entry.id===dependency&&entry.revision===revision);
  const ownerReads=ownsArtifact(row.asset as never,writerFor(page as never));
  return readable&&receipt&&ownerReads;
 });
}
async function bundled(visibility:'private'|'unlisted',shareWith?:string){
 const owner=await mintAccountToken('probe_owner_'+visibility);
 const response=await POST(request('/api/artifacts',{method:'POST',token:owner.token,headers:{'Idempotency-Key':'probe_one_query_'+visibility+'_01'},json:{visibility,...(shareWith?{shares:[{email:shareWith,role:'viewer'}]}:{}),html:'<img src="./logo.svg">',publicationBundle:{entryPath:'index.html',files:[{path:'logo.svg',contentType:'image/svg+xml',base64:Buffer.from('<svg/>').toString('base64')}]}}}));
 const saved=await response.json() as {id:string;dependencyReceipts:{id:string;revision:string}[]};expect(response.status,JSON.stringify(saved)).toBe(201);
 return {owner:identityForUser(owner.userId,owner.id),id:saved.id,receipt:saved.dependencyReceipts[0]!};
}
describe('one statement admits a page file',()=>{
 it('decides as canReadArtifact does, in exactly one statement, for each reader',async()=>{
  const shared=await mintAccountToken('probe_shared_reader');
  const {createUser}=await import('@/lib/accounts/testing');
  const stranger=await mintAccountToken('probe_stranger');
  for(const visibility of ['private','unlisted'] as const){
   const sharedUser=await (await getDb()).query<{email:string}>('SELECT email FROM users WHERE id=$1',[shared.userId]);
   const {owner,id,receipt}=await bundled(visibility,sharedUser.rows[0]!.email);
   const page=(await getArtifactById(id))!;
   for(const [name,actor] of [['owner',owner],['shared',identityForUser(shared.userId,shared.id)],['stranger',identityForUser(stranger.userId,stranger.id)],['anonymous',ANONYMOUS_ACTOR]] as const){
    const today=await canReadArtifact(page,actor);
    const {value,stats}=await admitOnce(actor,id,receipt.id,receipt.revision);
    console.log(`[probe] ${visibility} ${name}: canReadArtifact=${today} one-statement=${value} statements=${stats.count}`);
    expect(value).toBe(today);expect(stats.count).toBe(1);expect(today).toBe(visibility==='unlisted'||name==='owner'||name==='shared');
   }
   expect((await admitOnce(owner,id,receipt.id,'9')).value).toBe(false);
  }
  void createUser;
 });
});
