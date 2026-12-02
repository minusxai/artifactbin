/**
 * ACTING AS A MEMBER OF ONE GROUP (contracts acting): Root ⊃ {Team ⊃ Squad, Sibling}. Ada administers Root (so every
 * group below it); acting as a Member of Team she must hold, on everything a group decides, exactly the role Mia holds,
 * a direct Member of Team and of nothing else, by every decision source: the JavaScript rule over live, preloaded and
 * transaction facts, `readThrough`, every SQL scope, the policy reader, the comment monitor and the listing. Her own
 * pages and the shares that name her stay hers; nothing acting gives is above what she holds without it.
 */
import {describe,it,expect} from 'vitest';
import {useAppHarness,admitGroupMember} from '@/__tests__/harness';
import {account,mine,head,sql,dataset,type Account} from '@/__tests__/artifact-fixtures';
import {createGroup} from '@/lib/groups';
import {setArtifactGroupShare,listArtifactPageFor,getArtifactFor} from '@/lib/artifacts';
import {datasetWriteAccess} from '@/lib/dataset-permissions';
import {getDb} from '@/lib/platform';
import {shareRolesAtLeast,rankOf,type ArtifactRole} from '@artifactbin/contracts/sharing';
import type {AccessActor} from '@/lib/accounts';
import {effectiveRole,roleWithoutLink,liveAccessFacts,preloadAccessFacts,transactionAccessFacts,snapshotAccessFacts,readThrough,reactionScope,annotationScope,editorScope,ownerScope,sharingScope,commentMonitorScope,policyReaderSql,type Scope} from '..';
useAppHarness();

const admitted=async(scope:Scope,id:string)=>(await sql(`SELECT id FROM artifacts WHERE id=$1 AND ${scope.where('$2')}`,[id,scope.val])).length===1;
const reaches=(role:ArtifactRole,min:ArtifactRole)=>role==='owner'||(min!=='owner'&&shareRolesAtLeast(min).includes(role as never));
/** The one role every source gives `actor` on `id`, after asserting they all agree with it. */
async function roleOf(id:string,actor:AccessActor&{userId:string}):Promise<ArtifactRole>{
 const db=await getDb(),row=await head(id);
 const live=await effectiveRole(row,actor,liveAccessFacts(actor));
 expect(await effectiveRole(row,actor,await preloadAccessFacts(db,actor,[row])),'preloaded').toBe(live);
 expect(await db.transaction(tx=>effectiveRole(row,actor,transactionAccessFacts(actor,tx))),'transaction').toBe(live);
 // Acting, a page view's snapshot (the person's own shares, read with the row) is never what decides.
 if(actor.acting)expect(await effectiveRole(row,actor,snapshotAccessFacts(actor,id,{kind:'account',named:[],group:[]})),'snapshot').toBe(live);
 const read=live!=='none';
 expect(await readThrough(db,row,actor),'readThrough').toBe(read);
 if(!row.group_id)expect(await admitted(reactionScope(actor),id),'sql viewer').toBe(read);
 expect((await sql(`SELECT id FROM artifacts WHERE id=$1 AND ${policyReaderSql('$2','$3',actor.acting?{group:'$4',role:actor.acting.role}:undefined)}`,actor.acting?[id,actor.userId,null,actor.acting.groupId]:[id,actor.userId,null])).length===1,'sql policy reader').toBe(read);
 // A relationship to the row (never the link) lists it and observes its comments; a link observes them only at commenter.
 const held=await roleWithoutLink(row,actor,liveAccessFacts(actor));
 expect(await admitted(commentMonitorScope(actor),id),'sql comment monitor').toBe(held!=='none'||reaches(live,'commenter'));
 expect(await admitted(annotationScope(actor),id),'sql commenter').toBe(reaches(live,'commenter'));
 expect(await admitted(editorScope(actor),id),'sql editor').toBe(reaches(live,'editor'));
 expect(await admitted(sharingScope(actor),id),'sql sharing').toBe(reaches(live,'editor'));
 expect(await admitted(ownerScope(actor),id),'sql owner').toBe(live==='owner');
 expect((await listArtifactPageFor(actor,100)).rows.some(r=>r.id===id),'listing').toBe(held!=='none');
 expect(!!(await getArtifactFor(actor,id)),'serving read').toBe(reaches(live,'editor'));
 return live;
}
/** Root ⊃ {Team ⊃ Squad, Sibling}: Ada administers Root; Mia is a direct Member of Team, Rita of Root; Zed authors. */
async function tree(){
 const ada=await account('mxmx_test_act_ada@example.com'),zed=await account('mxmx_test_act_zed@example.com');
 const mia=await account('mxmx_test_act_mia@example.com'),rita=await account('mxmx_test_act_rita@example.com');
 const root=await createGroup(ada.userId,{handle:'act_root',name:'Root'});
 const team=await createGroup(ada.userId,{handle:'act_team',name:'Team',parent_id:root.id});
 const squad=await createGroup(ada.userId,{handle:'act_squad',name:'Squad',parent_id:team.id});
 const sibling=await createGroup(ada.userId,{handle:'act_sibling',name:'Sibling',parent_id:root.id});
 await admitGroupMember(ada.userId,team.id,mia.userId,'member');
 await admitGroupMember(ada.userId,root.id,rita.userId,'member');
 for(const group of [root,team,squad,sibling])await admitGroupMember(ada.userId,group.id,zed.userId,'member');
 const owned=async(group:{id:string},title:string)=>(await mine(ada,title,{visibility:'private',destination:{type:'group',id:group.id}})).id;
 const shared=async(group:{id:string},role:'viewer'|'commenter'|'editor',title:string)=>{const doc=await mine(zed,title,{visibility:'private'});await setArtifactGroupShare(zed,doc.id,group.id,role);return doc.id;};
 const rows={
  rootOwned:await owned(root,'Root owned'),teamOwned:await owned(team,'Team owned'),squadOwned:await owned(squad,'Squad owned'),siblingOwned:await owned(sibling,'Sibling owned'),
  toRoot:await shared(root,'viewer','To Root'),toTeam:await shared(team,'commenter','To Team'),toTeamEditor:await shared(team,'editor','To Team as editor'),
  toSquad:await shared(squad,'editor','To Squad'),toSibling:await shared(sibling,'editor','To Sibling'),
  linkCommenter:(await mine(zed,'Link commenter',{visibility:'unlisted'},{linkRole:'commenter'})).id,
  publicPage:(await mine(zed,'Public',{visibility:'public'})).id,
  teamData:(await dataset(ada,{version:3,tables:[]},{visibility:'private',destination:{type:'group',id:team.id}})).id,
 };
 return {ada,zed,mia,rita,root,team,squad,sibling,rows};
}
const acting=(actor:Account,group:{id:string},role:'member'|'admin'='member'):AccessActor&{userId:string}=>({...actor,acting:{groupId:group.id,role}});

describe('acting as a Member of one group decides as its direct Member does',()=>{
 it('an Admin of the parent, acting as a Member of Team, holds exactly what a direct Member of Team holds, by every source',async()=>{
  const t=await tree(),asMember=acting(t.ada,t.team);
  for(const [name,id] of Object.entries(t.rows)){
   const twin=await roleOf(id,t.mia),held=await roleOf(id,asMember),real=await roleOf(id,t.ada);
   expect(held,name).toBe(twin);
   expect(rankOf(held),`${name}: never above what she holds`).toBeLessThanOrEqual(rankOf(real));
  }
  // Without acting she owns all four groups' pages; acting, Root's and Team's are her audience's, Squad's and Sibling's nothing.
  expect(await roleOf(t.rows.squadOwned,t.ada)).toBe('owner');
  expect(await roleOf(t.rows.squadOwned,asMember)).toBe('none');
  expect(await roleOf(t.rows.rootOwned,asMember)).toBe('viewer');
 });

 it('acting as a Member of Root matches a direct Member of Root',async()=>{
  const t=await tree(),asMember=acting(t.ada,t.root);
  for(const [name,id] of Object.entries(t.rows))expect(await roleOf(id,asMember),name).toBe(await roleOf(id,t.rita));
 });

 it('a direct Member acting as a Member of her own group is unchanged',async()=>{
  const t=await tree(),self=acting(t.mia,t.team);
  for(const [name,id] of Object.entries(t.rows))expect(await roleOf(id,self),name).toBe(await roleOf(id,t.mia));
 });

 it('the dataset role is a Member\'s',async()=>{
  const t=await tree();
  expect((await datasetWriteAccess(await head(t.rows.teamData),acting(t.ada,t.team))).role).toBe((await datasetWriteAccess(await head(t.rows.teamData),t.mia)).role);
  expect((await datasetWriteAccess(await head(t.rows.teamData),t.ada)).role).toBe('owner');
 });
});

describe('acting as an Admin of one group decides as its direct Admin does',()=>{
 it('an Admin of Root, acting as an Admin of Team, holds exactly what a direct Admin of Team alone holds, by every source',async()=>{
  const t=await tree(),tess=await account('mxmx_test_act_tess@example.com');
  await admitGroupMember(t.ada.userId,t.team.id,tess.userId,'admin');
  const asAdmin=acting(t.ada,t.team,'admin');
  for(const [name,id] of Object.entries(t.rows)){
   const twin=await roleOf(id,tess),held=await roleOf(id,asAdmin),real=await roleOf(id,t.ada);
   expect(held,name).toBe(twin);
   expect(rankOf(held),`${name}: never above what she holds`).toBeLessThanOrEqual(rankOf(real));
  }
  // Team's and Squad's pages are hers to own; Root's she reads as its audience; Sibling's are nothing.
  expect(await roleOf(t.rows.teamOwned,asAdmin)).toBe('owner');
  expect(await roleOf(t.rows.squadOwned,asAdmin)).toBe('owner');
  expect(await roleOf(t.rows.rootOwned,asAdmin)).toBe('viewer');
  expect(await roleOf(t.rows.siblingOwned,asAdmin)).toBe('none');
  expect((await datasetWriteAccess(await head(t.rows.teamData),asAdmin)).role).toBe((await datasetWriteAccess(await head(t.rows.teamData),tess)).role);
  // A listing filtered to a group, acting at either role, is its twin's.
  const listed=async(actor:AccessActor,group:{id:string})=>(await listArtifactPageFor(actor,100,undefined,{group_id:group.id})).rows.map(r=>r.id).sort();
  for(const group of [t.team,t.squad])expect(await listed(asAdmin,group),group.id).toEqual(await listed(tess,group));
  expect(await listed(acting(t.ada,t.team),t.team)).toEqual(await listed(t.mia,t.team));
 });

 it('an Admin of Team alone, acting as an Admin of Squad below it, holds nothing more than without acting',async()=>{
  const t=await tree(),ivy=await account('mxmx_test_act_ivy@example.com');
  await admitGroupMember(t.ada.userId,t.team.id,ivy.userId,'admin');
  const asAdmin=acting(ivy,t.squad,'admin');
  for(const [name,id] of Object.entries(t.rows))expect(rankOf(await roleOf(id,asAdmin)),name).toBeLessThanOrEqual(rankOf(await roleOf(id,ivy)));
  expect(await roleOf(t.rows.squadOwned,asAdmin)).toBe('owner');
  expect(await roleOf(t.rows.teamOwned,asAdmin)).toBe('viewer');
  // Squad's share reaches a direct Admin of Squad, never her, who holds no seat on it.
  expect(await roleOf(t.rows.toSquad,asAdmin)).toBe('none');
 });
});

describe('acting never raises',()=>{
 it('an Admin of Team alone, acting as a Member of Squad below it, holds nothing more than without acting: a share to Squad never reached her',async()=>{
  const t=await tree(),ivy=await account('mxmx_test_act_ivy@example.com');
  await admitGroupMember(t.ada.userId,t.team.id,ivy.userId,'admin');
  const asMember=acting(ivy,t.squad);
  for(const [name,id] of Object.entries(t.rows)){
   const held=await roleOf(id,asMember),real=await roleOf(id,ivy);
   expect(rankOf(held),`${name}: never above what she holds`).toBeLessThanOrEqual(rankOf(real));
  }
  // A direct Member of Squad holds Squad's share; she, an Admin above it and no member of it, holds it neither way.
  expect(await roleOf(t.rows.toSquad,ivy)).toBe('none');
  expect(await roleOf(t.rows.toSquad,asMember)).toBe('none');
  // What her Team seat reaches stays: Team's share, and Root's.
  expect(await roleOf(t.rows.toTeam,asMember)).toBe('commenter');
  expect(await roleOf(t.rows.toRoot,asMember)).toBe('viewer');
 });
});

describe('her personal space stays hers',()=>{
 it('her own pages, and a share that names her, are unchanged; the host editor grant is not hers while acting',async()=>{
  const t=await tree(),asMember=acting(t.ada,t.team);
  const own=await mine(t.ada,'Mine',{visibility:'private'});
  const named=await mine(t.zed,'Named',{visibility:'private'});
  await sql("INSERT INTO artifact_shares (artifact_id,user_id,email,role) VALUES ($1,$2,$3,'editor')",[named.id,t.ada.userId,t.ada.email]);
  expect(await roleOf(own.id,asMember)).toBe('owner');
  expect(await roleOf(named.id,asMember)).toBe('editor');
  const host={...asMember,documentEditor:true};
  const visible=await mine(t.zed,'Unlisted page',{visibility:'unlisted'});
  expect(await effectiveRole(await head(visible.id),{...t.ada,documentEditor:true})).toBe('editor');
  expect(await effectiveRole(await head(visible.id),host)).toBe('viewer');
  expect(await admitted(editorScope(host),visible.id)).toBe(false);
 });
});
