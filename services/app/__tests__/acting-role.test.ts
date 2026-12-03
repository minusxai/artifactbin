/**
 * `X-Artifactbin-Acting: <group>; role=member` END TO END (contracts acting), through the composed host (the identity host
 * in front of the app). The tree is Root > Team > Squad: Ada created all three, Eve administers Team and so Squad, Sam is
 * a direct Member of Squad and of nothing else. Eve acting as a Member of Squad must get, route by route, what Sam gets;
 * where Sam is refused and Eve, not acting, would not be, she is refused 403 with `acting_role`. A refusal she would get
 * anyway keeps its own answer. Her personal space is hers; the header refuses 400 wherever it cannot be applied.
 */
import {ACTING_HEADER,ACTING_INVALID} from '@artifactbin/contracts/acting';
import {describe,expect,it} from 'vitest';
import {admitGroupMember,request,useAppHarness} from './harness';
import {composed,origin,page,sql,useGroupPrincipalHost,world} from './group-principal-fixture';
import {createGroup} from '@/lib/groups';
import {exportKeyReader,mintExportKey} from '@/lib/export';
import {pagesSessionOf} from '@/lib/accounts';
useAppHarness();
useGroupPrincipalHost();

type Host=Awaited<ReturnType<typeof composed>>;
type Reply={status:number;body:Record<string,unknown>|null};
interface Caller {token:string;cookie:string;userId:string}
/** One request as `who`, by bearer (default) or by browser session (same-site), optionally acting: the harness's request. */
async function send(host:Host,who:Caller,method:string,path:string,body?:unknown,options:{acting?:string;session?:boolean}={}):Promise<Reply>{
 const response=await host.fetch(request(path,{method,...(body===undefined?{}:{json:body}),...(options.session?{cookie:who.cookie,origin:'same' as const}:{token:who.token}),
  headers:options.acting===undefined?{}:{[ACTING_HEADER]:options.acting}}));
 return {status:response.status,body:await response.json().catch(()=>null) as Record<string,unknown>|null};
}
const member=(group:{id:string})=>`${group.id}; role=member`;
const admin=(group:{id:string})=>`${group.id}; role=admin`;

async function setting(){
 const host=await composed(),w=await world(host);
 const sam=await host.signIn('mxmx_test_ga_sam@example.test');
 await admitGroupMember(w.ada.userId,w.squad.id,sam.userId,'member');
 // A Squad-owned dataset everyone may read and Editors write; a page outside every group Eve or Sam is in.
 const data=String((await host.call('POST','/api/artifacts',w.ada.token,{title:'Squad data',dataset:[{n:1}],access:'readwrite',destination:{type:'group',id:w.squad.id},visibility:'private'})).body!.id);
 const elsewhere=await createGroup(w.ada.userId,{handle:'ga_elsewhere',name:'Elsewhere'});
 const outside=String((await host.call('POST','/api/artifacts',w.ada.token,{title:'Elsewhere page',html:page('Elsewhere'),destination:{type:'group',id:elsewhere.id},visibility:'private'})).body!.id);
 return {host,...w,sam,data,outside,elsewhere};
}

/** Sam's answer and Eve's acting answer to the same request: equal when Sam's succeeds; Sam's refusal, flagged, when not. */
async function sameAsTwin(s:Awaited<ReturnType<typeof setting>>,method:string,path:string,body?:unknown|(()=>Promise<unknown>),label=`${method} ${path}`){
 const fresh=async()=>typeof body==='function'?await (body as ()=>Promise<unknown>)():body;
 const twin=await send(s.host,s.sam,method,path,await fresh());
 const acting=await send(s.host,s.eve,method,path,await fresh(),{acting:member(s.squad)});
 if(twin.status<400){
  expect(acting.status,`${label}: ${JSON.stringify(acting.body)}`).toBe(twin.status);
 }else{
  expect(acting.status,`${label}: ${JSON.stringify(acting.body)}`).toBeGreaterThanOrEqual(400);
  expect(acting.body?.error,label).toBe(twin.body?.error);
  if(acting.body?.acting_role!==undefined)expect(acting.status,label).toBe(403);
 }
 return {twin,acting};
}

describe('acting as a Member of a subgroup she administers through its parent',()=>{
 it('reads, comments and edits exactly as its direct Member does, and is told when acting refused her',async()=>{
  const s=await setting();
  const anchor=async(id:string)=>{const row=(await sql<{source:string;version:number}>('SELECT source,version FROM artifacts WHERE id=$1',[id]))[0]!;return {kind:'html-node',v:1,revision:String(row.version),nodeId:row.source.match(/<p data-af-id="([^"]+)"/)![1]};};
  for(const [name,id] of Object.entries(s.pages)){
   // Her own pages are hers either way; a share to Squad never reached her, an Admin above it (below).
   if(['personal','emailed','sharedSquad'].includes(name))continue;
   await sameAsTwin(s,'GET',`/api/artifacts/${id}`,undefined,`read ${name}`);
   await sameAsTwin(s,'GET',`/api/artifacts/${id}/versions`,undefined,`versions ${name}`);
   await sameAsTwin(s,'GET',`/api/artifacts/${id}/annotations`,undefined,`comments ${name}`);
   await sameAsTwin(s,'GET',`/api/events?artifact_id=${id}&category=comments`,undefined,`feed ${name}`);
   await sameAsTwin(s,'POST',`/api/artifacts/${id}/annotations`,{body:`On ${name}`,anchor:await anchor(id)},`comment ${name}`);
   // Each edit against the page as it stands then: the twin's may have moved it.
   const edit=async()=>{const current=await send(s.host,s.ada,'GET',`/api/artifacts/${id}`);return {html:page(`${name} edited`),expectedVersion:current.body?.version,expectedState:current.body?.state};};
   await sameAsTwin(s,'PUT',`/api/artifacts/${id}`,edit,`edit ${name}`);
   await sameAsTwin(s,'PUT',`/api/artifacts/${id}/group-shares/${s.squad.id}`,{role:'viewer'},`group share ${name}`);
   await sameAsTwin(s,'GET',`/api/my/artifacts/${id}/sharing`,undefined,`sharing ${name}`);
  }
  // Reads that need more than viewing: the history (an editor's) and the invitations (an Admin's), refused saying so.
  for(const path of [`/api/artifacts/${s.pages.squad}/versions`,`/api/groups/${s.squad.id}/invitations`]){
   const {acting}=await sameAsTwin(s,'GET',path);
   expect(acting,path).toMatchObject({status:403,body:{acting_role:'member'}});
  }
  // Squad's own page: its Admin (Eve, through Team) edits and shares it; acting she may not, and is told why.
  const squadEdit=await send(s.host,s.eve,'PUT',`/api/artifacts/${s.pages.squad}/group-shares/${s.team.id}`,{role:'viewer'},{acting:member(s.squad)});
  expect(squadEdit).toMatchObject({status:403,body:{acting_role:'member'}});
  // Acting never raises: a direct Member of Squad reads its share; she, Admin of Team and no member of Squad, reads it
  // neither way, and acting says nothing.
  expect((await send(s.host,s.sam,'GET',`/api/artifacts/${s.pages.sharedSquad}`)).status).toBe(200);
  expect((await send(s.host,s.eve,'GET',`/api/artifacts/${s.pages.sharedSquad}`)).status).toBe(404);
  const share=await send(s.host,s.eve,'GET',`/api/artifacts/${s.pages.sharedSquad}`,undefined,{acting:member(s.squad)});
  expect(share.status).toBe(404);
  expect(share.body?.acting_role).toBeUndefined();
  // A refusal that is not about her access keeps its own answer, though she holds more on the page without acting:
  // an unknown comment image on a page she reads either way, and a cookie write from another site.
  const image=await send(s.host,s.eve,'GET',`/api/artifacts/${s.pages.squad}/comment-images/nope`,undefined,{acting:member(s.squad)});
  expect(image.status).toBe(404);
  expect(image.body?.acting_role).toBeUndefined();
  const crossSite=await s.host.fetch(new Request(origin+`/api/artifacts/${s.pages.squad}/group-shares/${s.team.id}`,{method:'PUT',headers:{cookie:s.eve.cookie,origin:'https://elsewhere.example','content-type':'application/json',[ACTING_HEADER]:member(s.squad)},body:JSON.stringify({role:'viewer'})}));
  expect(crossSite.status).toBe(403);
  expect((await crossSite.json() as Record<string,unknown>).acting_role).toBeUndefined();
  // A page no relationship of hers reaches is refused as it always was: no `acting_role`.
  const outside=await send(s.host,s.eve,'GET',`/api/artifacts/${s.outside}`,undefined,{acting:member(s.squad)});
  expect(outside.status).toBe(404);
  expect(outside.body?.acting_role).toBeUndefined();
 });

 it('publishes, and reads and writes data, as its direct Member does',async()=>{
  const s=await setting();
  await sameAsTwin(s,'POST','/api/artifacts',{title:'Into Squad',html:page('Into Squad'),destination:{type:'group',id:s.squad.id}},'publish into Squad');
  const intoTeam=await sameAsTwin(s,'POST','/api/artifacts',{title:'Into Team',html:page('Into Team'),destination:{type:'group',id:s.team.id}},'publish into Team');
  expect(intoTeam.acting).toMatchObject({status:403,body:{acting_role:'member'}});
  await sameAsTwin(s,'POST',`/api/artifacts/${s.data}/query`,{name:'rows'},'query');
  // Page actions on a Squad page whose dataset's rules let a reader insert: a Member writes, and so does she, acting.
  const ROLES=['viewer','signed_in'];
  const records=String((await s.host.call('POST','/api/artifacts',s.ada.token,{title:'Records',dataset:[{n:1}],access:'readwrite',destination:{type:'group',id:s.squad.id},visibility:'private'})).body!.id);
  await sql('UPDATE artifacts SET dataset_policy=$2::jsonb, policy_revision=policy_revision+1 WHERE id=$1',[records,JSON.stringify({version:3,tables:[{table:{schema:'public',name:'rows'},
   select_permissions:ROLES.map(role=>({role,permission:{columns:'*',filter:{},allow_aggregations:true}})),insert_permissions:ROLES.map(role=>({role,permission:{columns:'*',check:{}}}))}]})]);
  const form=String((await s.host.call('POST','/api/artifacts',s.ada.token,{title:'Form',destination:{type:'group',id:s.squad.id},visibility:'private',
   html:`<!doctype html><html><head><link rel="af-dataset" data-af-name="records" href="ref:${records}" data-af-mode="live"></head><body><h1>Form</h1></body></html>`})).body!.id);
  const insert=await sameAsTwin(s,'POST',`/api/artifacts/${form}/sql`,{revision:'1',sql:'insert into records(n) values($v)',params:{v:2}},'page action insert');
  expect(insert.acting.status,JSON.stringify(insert.acting.body)).toBe(200);
  expect(await sql('SELECT actor_user_id FROM artifacts WHERE id=$1',[records])).toEqual([{actor_user_id:s.eve.userId}]);
  expect((await send(s.host,s.eve,'POST',`/api/artifacts/${form}/sql`,{revision:'1',sql:'select n from records order by n'},{acting:member(s.squad)})).body!.rows).toEqual([{n:1},{n:2},{n:2}]);
  const write=await sameAsTwin(s,'POST',`/api/artifacts/${s.data}/mutate`,{sql:'insert into public.rows (n) values (2)'},'mutate');
  expect(write.acting.status).not.toBe(200);
  expect(await sql('SELECT count(*)::int AS n FROM artifacts WHERE id=$1 AND actor_user_id=$2',[s.data,s.eve.userId])).toEqual([{n:0}]);
 });

 it('sees the groups, members and settings a direct Member sees, and administers none',async()=>{
  const s=await setting();
  const groups=(reply:Reply)=>(reply.body!.groups as Array<{id:string;role:string}>).map(({id,role})=>({id,role})).sort((a,b)=>a.id.localeCompare(b.id));
  const listed=await sameAsTwin(s,'GET','/api/groups');
  expect(groups(listed.acting)).toEqual(groups(listed.twin));
  const detail=(reply:Reply)=>{const body=reply.body as {group:{id:string;role:string;can_publish_pages?:boolean};members:Array<{user_id:string}>;invitations?:unknown;subgroups:unknown[];admin_via?:unknown;can_publish_pages?:boolean};
   return {group:body.group.id,role:body.group.role,members:body.members.map(m=>m.user_id).sort(),invitations:body.invitations!==undefined,subgroups:body.subgroups.length,admin_via:body.admin_via??null,can_publish_pages:body.can_publish_pages};};
  const squad=await sameAsTwin(s,'GET',`/api/groups/${s.squad.id}`);
  expect(detail(squad.acting)).toEqual(detail(squad.twin));
  // Team she administers: acting refused her. Root she has no role on: refused as it always was.
  expect((await sameAsTwin(s,'GET',`/api/groups/${s.team.id}`)).acting).toMatchObject({status:403,body:{acting_role:'member'}});
  const root=(await sameAsTwin(s,'GET',`/api/groups/${s.root.id}`)).acting;
  expect(root.status).toBe(404);
  expect(root.body?.acting_role).toBeUndefined();
  for(const path of [`/api/groups/${s.squad.id}/members`,`/api/groups/${s.squad.id}/artifacts`,`/api/groups/${s.squad.id}/collection`])await sameAsTwin(s,'GET',path);
  const writes:Array<[string,string,unknown]>=[
   ['PUT',`/api/groups/${s.squad.id}/members/${s.sam.userId}`,{role:'admin'}],
   ['POST',`/api/groups/${s.squad.id}/invitations`,{email:'mxmx_test_ga_new@example.test',role:'member'}],
   ['PATCH',`/api/groups/${s.squad.id}`,{name:'Renamed'}],
   ['POST','/api/groups',{handle:'ga_below',name:'Below',parent_id:s.squad.id}],
   ['PUT',`/api/groups/${s.squad.id}/parent`,{parent_id:s.root.id,from_parent_id:s.team.id}],
   ['PATCH',`/api/groups/${s.team.id}`,{name:'Renamed'}],
   ['DELETE',`/api/groups/${s.squad.id}/members/${s.ada.userId}`,undefined],
  ];
  for(const [method,path,body] of writes){
   const {acting}=await sameAsTwin(s,method,path,body);
   expect(acting,`${method} ${path}`).toMatchObject({status:403,body:{acting_role:'member'}});
  }
  expect(await sql('SELECT name FROM groups WHERE id=$1',[s.squad.id])).toEqual([{name:'Squad'}]);
  expect(await sql("SELECT role FROM group_members WHERE group_id=$1 AND user_id=$2",[s.squad.id,s.sam.userId])).toEqual([{role:'member'}]);
 });

 it('over a browser session as over a bearer',async()=>{
  const s=await setting();
  const read=await send(s.host,s.eve,'GET',`/api/groups/${s.team.id}`,undefined,{acting:member(s.squad),session:true});
  expect(read).toMatchObject({status:403,body:{acting_role:'member'}});
  expect((await send(s.host,s.eve,'GET',`/api/groups/${s.team.id}`,undefined,{session:true})).status).toBe(200);
 });
});

/**
 * `role=admin`: Ada created Root and so administers everything; acting as an Admin of Team she must get, route by route,
 * what Eve gets, Team's direct Admin and nothing else: Team and Squad below it administered, Root above it only as its
 * audience, nothing elsewhere. Where Eve is refused and Ada, not acting, would not be, Ada is refused 403 with
 * `acting_role: "admin"`.
 */
describe('acting as an Admin of a group she administers through its parent',()=>{
 async function twins(s:Awaited<ReturnType<typeof setting>>,method:string,path:string,body?:unknown|(()=>Promise<unknown>),label=`${method} ${path}`){
  const fresh=async()=>typeof body==='function'?await (body as ()=>Promise<unknown>)():body;
  const twin=await send(s.host,s.eve,method,path,await fresh());
  const acting=await send(s.host,s.ada,method,path,await fresh(),{acting:admin(s.team)});
  if(twin.status<400)expect(acting.status,`${label}: ${JSON.stringify(acting.body)}`).toBe(twin.status);
  else{
   expect(acting.status,`${label}: ${JSON.stringify(acting.body)}`).toBeGreaterThanOrEqual(400);
   expect(acting.body?.error,label).toBe(twin.body?.error);
   if(acting.body?.acting_role!==undefined)expect(acting,label).toMatchObject({status:403,body:{acting_role:'admin'}});
  }
  return {twin,acting};
 }
 it('reads and edits the pages of her group and the groups below it, and only reads the one above',async()=>{
  const s=await setting();
  for(const name of ['root','team','squad'] as const){
   const id=s.pages[name];
   await twins(s,'GET',`/api/artifacts/${id}`,undefined,`read ${name}`);
   await twins(s,'GET',`/api/artifacts/${id}/versions`,undefined,`versions ${name}`);
   const edit=async()=>{const current=await send(s.host,s.ada,'GET',`/api/artifacts/${id}`);return {html:page(`${name} edited`),expectedVersion:current.body?.version,expectedState:current.body?.state};};
   const edited=await twins(s,'PUT',`/api/artifacts/${id}`,edit,`edit ${name}`);
   expect(edited.acting.status<400,`edit ${name}`).toBe(name!=='root');
   await twins(s,'GET',`/api/my/artifacts/${id}/sharing`,undefined,`sharing ${name}`);
  }
  // Root's page: its Admin may edit it, an Admin of Team below it only reads it, and is told acting refused her.
  const root=await send(s.host,s.ada,'PUT',`/api/artifacts/${s.pages.root}`,{html:page('Root, again')},{acting:admin(s.team)});
  expect(root).toMatchObject({status:403,body:{acting_role:'admin'}});
  for(const path of [`/api/groups/${s.team.id}/artifacts`,`/api/groups/${s.squad.id}/artifacts`,`/api/groups/${s.team.id}/collection`])await twins(s,'GET',path);
  await twins(s,'POST','/api/artifacts',{title:'Into Squad',html:page('Into Squad'),destination:{type:'group',id:s.squad.id}},'publish into Squad');
  const intoRoot=await twins(s,'POST','/api/artifacts',{title:'Into Root',html:page('Into Root'),destination:{type:'group',id:s.root.id}},'publish into Root');
  expect(intoRoot.acting.status).toBe(403);
  // A page of a group beside hers she has no role on, acting: refused, saying acting refused it.
  expect(await send(s.host,s.ada,'GET',`/api/artifacts/${s.outside}`,undefined,{acting:admin(s.team)})).toMatchObject({status:403,body:{acting_role:'admin'}});
 });

 it('sees and administers her group and the groups below it, and no other',async()=>{
  const s=await setting();
  const groups=(reply:Reply)=>(reply.body!.groups as Array<{id:string;role:string}>).map(({id,role})=>({id,role})).sort((a,b)=>a.id.localeCompare(b.id));
  const listed=await twins(s,'GET','/api/groups');
  expect(groups(listed.acting)).toEqual([{id:s.team.id,role:'admin'}]);
  expect(groups(listed.acting)).toEqual(groups(listed.twin));
  const detail=(reply:Reply)=>{const body=reply.body as {group:{id:string;role:string};members:Array<{user_id:string}>;invitations?:unknown;subgroups:Array<{id:string;role:string}>;parent:{id:string;role:string|null}|null;admin_via?:{id:string}};
   return {group:body.group.id,role:body.group.role,members:body.members.map(m=>m.user_id).sort(),invitations:body.invitations!==undefined,subgroups:body.subgroups,parent:body.parent,admin_via:body.admin_via?.id??null};};
  for(const group of [s.team,s.squad]){
   const read=await twins(s,'GET',`/api/groups/${group.id}`);
   expect(detail(read.acting)).toEqual(detail(read.twin));
  }
  expect(detail((await send(s.host,s.ada,'GET',`/api/groups/${s.squad.id}`,undefined,{acting:admin(s.team)}))).admin_via).toBe(s.team.id);
  expect((await twins(s,'GET',`/api/groups/${s.root.id}`)).acting).toMatchObject({status:403,body:{acting_role:'admin'}});
  await twins(s,'GET',`/api/groups/${s.squad.id}/invitations`);
  // Allowed: what an Admin of Team does to Team and Squad.
  let n=0;
  const allowed:Array<[string,string,unknown]>=[
   ['PATCH',`/api/groups/${s.squad.id}`,{name:'Squad'}],
   ['POST',`/api/groups/${s.team.id}/invitations`,{email:'mxmx_test_ga_new@example.test',role:'member'}],
   ['PUT',`/api/groups/${s.squad.id}/members/${s.sam.userId}`,{role:'member'}],
  ];
  for(const [method,path,body] of allowed)expect((await twins(s,method,path,body)).acting.status,`${method} ${path}`).toBeLessThan(300);
  const created=await twins(s,'POST','/api/groups',async()=>({handle:`ga_below_${++n}`,name:'Below',parent_id:s.squad.id}),'create below Squad');
  expect(created.acting.status).toBe(201);
  // Refused: anything that touches Root, a root, or moving her own group out from under its parent.
  const refused:Array<[string,string,unknown]>=[
   ['PATCH',`/api/groups/${s.root.id}`,{name:'Renamed'}],
   ['PUT',`/api/groups/${s.squad.id}/parent`,{parent_id:s.root.id,from_parent_id:s.team.id}],
   ['PUT',`/api/groups/${s.team.id}/parent`,{parent_id:s.elsewhere.id,from_parent_id:s.root.id}],
   ['POST','/api/groups',{handle:'ga_sibling',name:'Sibling',parent_id:s.root.id}],
  ];
  for(const [method,path,body] of refused){
   const {acting}=await twins(s,method,path,body);
   expect(acting,`${method} ${path}`).toMatchObject({status:403,body:{acting_role:'admin'}});
  }
  expect(await sql('SELECT name,parent_id FROM groups WHERE id=$1',[s.root.id])).toEqual([{name:'Root',parent_id:null}]);
  expect(await sql('SELECT parent_id FROM groups WHERE id=$1',[s.squad.id])).toEqual([{parent_id:s.team.id}]);
  // Leaving changes her real seats, which a view never does.
  expect(await send(s.host,s.ada,'DELETE',`/api/groups/${s.team.id}/members/me`,undefined,{acting:admin(s.team)})).toMatchObject({status:403,body:{acting_role:'admin'}});
 });

 it('is refused where it would raise, and records what she does as done acting',async()=>{
  const s=await setting();
  // Sam is a Member of Squad, Eve administers Team (and so Squad) and not Root.
  expect(await send(s.host,s.sam,'GET','/api/groups',undefined,{acting:admin(s.squad)})).toMatchObject({status:400,body:{error:ACTING_INVALID}});
  expect((await send(s.host,s.eve,'GET','/api/groups',undefined,{acting:admin(s.root)})).status).toBe(400);
  expect((await send(s.host,s.eve,'GET','/api/groups',undefined,{acting:admin(s.squad)})).status).toBe(200);
  expect((await send(s.host,s.ada,'PATCH',`/api/groups/${s.squad.id}`,{name:'Squad two'},{acting:admin(s.team)})).status).toBe(200);
  const audit=await sql<{details:{acting?:unknown}}>("SELECT details FROM group_audit WHERE group_id=$1 AND action='updated' ORDER BY created_at DESC LIMIT 1",[s.squad.id]);
  expect(audit[0]?.details.acting).toEqual({group:s.team.id,role:'admin'});
 });
});

describe('her personal space, and the record',()=>{
 it('keeps her own pages, her account and the shares that name her; what she does is recorded as done acting',async()=>{
  const s=await setting(),acting={acting:member(s.squad)};
  // Ada's page shared with Eve by name stays hers to edit.
  const emailed=await send(s.host,s.eve,'GET',`/api/artifacts/${s.pages.emailed}`,undefined,acting);
  expect(emailed.status).toBe(200);
  expect((await send(s.host,s.eve,'GET','/api/my/profile',undefined,{...acting,session:true})).status).toBe(200);
  const own=await send(s.host,s.eve,'POST','/api/artifacts',{title:'Eve own',html:page('Eve own'),destination:{type:'personal'}},acting);
  expect(own.status,JSON.stringify(own.body)).toBe(201);
  const id=String(own.body!.id);
  const current=await send(s.host,s.eve,'GET',`/api/artifacts/${id}`,undefined,acting);
  const edited=await send(s.host,s.eve,'PUT',`/api/artifacts/${id}`,{html:page('Eve own, edited'),expectedVersion:current.body?.version,expectedState:current.body?.state},acting);
  expect(edited.status,JSON.stringify(edited.body)).toBe(200);
  const recorded=async()=>sql<{verb:string;subject_id:string;acting:unknown}>("SELECT verb,subject_id,payload->'acting' AS acting FROM events.events WHERE object_id=$1 ORDER BY at",[id]);
  await expect.poll(async()=>(await recorded()).map(row=>row.verb),{timeout:3000}).toEqual(expect.arrayContaining(['created','edited']));
  for(const row of await recorded())expect(row,row.verb).toMatchObject({subject_id:s.eve.userId,acting:{group:s.squad.id,role:'member'}});
 });
});

describe('a live stream',()=>{
 it('opens for her acting where a direct Member\'s would, and is refused, saying so, where only her Admin role reaches',async()=>{
  const s=await setting();
  const beside=await createGroup(s.ada.userId,{handle:'ga_beside',name:'Beside',parent_id:s.team.id});
  const besidePage=String((await s.host.call('POST','/api/artifacts',s.ada.token,{title:'Beside page',html:page('Beside'),destination:{type:'group',id:beside.id},visibility:'private'})).body!.id);
  const stream=async(id:string,acting?:string)=>{
   const response=await s.host.fetch(new Request(origin+`/a/${id}/events`,{headers:{cookie:s.eve.cookie,...(acting?{[ACTING_HEADER]:acting}:{})}}));
   const body=response.headers.get('content-type')?.includes('json')?await response.json() as Record<string,unknown>:(await response.body?.cancel(),null);
   return {status:response.status,body};
  };
  expect((await stream(s.pages.squad,member(s.squad))).status).toBe(200);
  expect((await stream(besidePage)).status).toBe(200);
  expect(await stream(besidePage,member(s.squad))).toMatchObject({status:403,body:{acting_role:'member'}});
 });
});

describe('a file\'s own bytes',()=>{
 it('are answered at the acting access where a direct Member\'s would be, and refused, saying so, where only her Admin role reaches',async()=>{
  const s=await setting();
  const beside=await createGroup(s.ada.userId,{handle:'ga_file_beside',name:'Beside',parent_id:s.team.id});
  const file=async(group:{id:string},text:string)=>String((await s.host.call('POST','/api/artifacts',s.ada.token,{title:text,file:{filename:'notes.txt',contentType:'text/plain',base64:Buffer.from(text).toString('base64')},destination:{type:'group',id:group.id},visibility:'private'})).body!.id);
  const [squadFile,besideFile]=[await file(s.squad,'Squad notes'),await file(beside,'Beside notes')];
  const raw=async(id:string,acting?:string)=>{
   const response=await s.host.fetch(new Request(origin+`/a/${id}/raw`,{headers:{cookie:s.eve.cookie,...(acting?{[ACTING_HEADER]:acting}:{})}}));
   return {status:response.status,text:await response.text()};
  };
  expect(await raw(squadFile,member(s.squad))).toEqual({status:200,text:'Squad notes'});
  expect(await raw(besideFile)).toEqual({status:200,text:'Beside notes'});
  const refused=await raw(besideFile,member(s.squad));
  expect(refused.status).toBe(403);
  expect(JSON.parse(refused.text)).toMatchObject({acting_role:'member'});
 });
});

describe('the token that created a group\'s row',()=>{
 it('holds nothing extra while acting: its holder reads the row at the acting role, as its direct Member does',async()=>{
  const s=await setting();
  // Ada's token published the Squad dataset, whose rules show its rows to no reader (owners and editors see it whole).
  await sql('UPDATE artifacts SET dataset_policy=$2 WHERE id=$1',[s.data,JSON.stringify({version:3,tables:[]})]);
  const read=async(who:Caller,path:string,acting?:string)=>{
   const response=await s.host.fetch(request(path,{token:who.token,headers:acting===undefined?{}:{[ACTING_HEADER]:acting}}));
   return {status:response.status,text:await response.text()};
  };
  for(const path of [`/a/${s.data}/raw`]){
   // Her own access, with her creating token, reads it whole; a direct Member of Squad does not.
   expect((await read(s.ada,path)).status,path).toBe(200);
   const twin=await read(s.sam,path),acting=await read(s.ada,path,member(s.squad));
   expect(twin.status,path).toBe(404);
   expect(acting,path).toEqual(twin);
  }
  // The API answers her as it answers the Member, never with the rows her token's own access sees.
  await sameAsTwinAs(s,s.ada,'GET',`/api/artifacts/${s.data}`);
  await sameAsTwinAs(s,s.ada,'POST',`/api/artifacts/${s.data}/fork`,{});
 });
});

/** `sameAsTwin` for another acting person than Eve. */
async function sameAsTwinAs(s:Awaited<ReturnType<typeof setting>>,who:Caller,method:string,path:string,body?:unknown){
 const twin=await send(s.host,s.sam,method,path,body);
 const acting=await send(s.host,who,method,path,body,{acting:member(s.squad)});
 const label=`${method} ${path}: ${JSON.stringify(acting.body)}`;
 if(twin.status<400)expect(acting.status,label).toBe(twin.status);
 else{expect(acting.status,label).toBeGreaterThanOrEqual(400);expect(acting.body?.error,label).toBe(twin.body?.error);}
 if(twin.status<400&&method==='GET')expect(acting.body,label).toEqual(twin.body);
}

/** What a host's discussion reads and writes from the browser at the acting role (lib/artifact-backend acting-transport). */
describe('the browser discussion at the acting access',()=>{
 it('lists, posts and reacts through the browser doors as the direct Member does, says the access it answered at, and streams its frame',async()=>{
  const s=await setting();
  const anchor=async(id:string)=>{const row=(await sql<{source:string;version:number}>('SELECT source,version FROM artifacts WHERE id=$1',[id]))[0]!;return {kind:'html-node',v:1,revision:String(row.version),nodeId:row.source.match(/<p data-af-id="([^"]+)"/)![1]};};
  const browser=async(who:Caller,method:string,path:string,body?:unknown,acting?:string)=>send(s.host,who,method,path,body,{session:true,...(acting===undefined?{}:{acting})});
  for(const [name,id] of Object.entries(s.pages)){
   if(['personal','emailed','sharedSquad'].includes(name))continue;
   for(const [method,path,body] of [['GET',`/api/my/artifacts/${id}/annotations`],['POST',`/api/my/artifacts/${id}/annotations`,{body:`At the role on ${name}`,anchor:await anchor(id)}]] as const){
    const twin=await browser(s.sam,method,path,body),acting=await browser(s.eve,method,path,body,member(s.squad));
    const label=`${method} ${name}: ${JSON.stringify(acting.body)}`;
    if(twin.status<400){
     expect(acting.status,label).toBe(twin.status);
     // Posted as the person, never as the role or the group.
     if(method==='POST')expect((acting.body as {thread?:Array<{author?:{user_id?:unknown}}>}).thread?.[0]?.author?.user_id,label).toBe(s.eve.userId);
    }else expect(acting.body?.error,label).toBe(twin.body?.error);
   }
  }
  // The admission answers at the role and says so; without the header it says nothing of it.
  const admitted=await browser(s.eve,'GET',`/api/page/artifact/${s.pages.squad}`,undefined,member(s.squad));
  expect(admitted.body).toMatchObject({role:'viewer',acting:{group:s.squad.id,role:'member'}});
  expect((await browser(s.eve,'GET',`/api/page/artifact/${s.pages.squad}`)).body).not.toHaveProperty('acting');
  // The frame a stream's ping is read from takes the header, as the stream does.
  const frame=await s.host.fetch(new Request(origin+`/a/${s.pages.squad}/events/frame`,{headers:{cookie:s.eve.cookie,[ACTING_HEADER]:member(s.squad)}}));
  expect(frame.status).toBe(200);
  await frame.body?.cancel();
  const beside=await createGroup(s.ada.userId,{handle:'ga_frame_beside',name:'Beside',parent_id:s.team.id});
  const besidePage=String((await s.host.call('POST','/api/artifacts',s.ada.token,{title:'Beside page',html:page('Beside'),destination:{type:'group',id:beside.id},visibility:'private'})).body!.id);
  const refused=await s.host.fetch(new Request(origin+`/a/${besidePage}/events/frame`,{headers:{cookie:s.eve.cookie,[ACTING_HEADER]:member(s.squad)}}));
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({acting_role:'member'});
  // The first-view asset door takes it too: past admission at the role (here a private address it refuses to fetch),
  // and refused, saying so, where only her own access reaches.
  const asset=(id:string)=>s.host.fetch(new Request(origin+`/a/${id}/assets?u=${encodeURIComponent('http://127.0.0.1/x.png')}`,{headers:{cookie:s.eve.cookie,accept:'application/json',[ACTING_HEADER]:member(s.squad)}}));
  const admittedAsset=await asset(s.pages.squad);
  expect(await admittedAsset.json()).toMatchObject({error:'asset_fetch_failed'});
  const refusedAsset=await asset(besidePage);
  expect(refusedAsset.status).toBe(403);
  expect(await refusedAsset.json()).toMatchObject({acting_role:'member'});
 });
});

describe('what outlives the request carries acting, or is not handed out',()=>{
 it('an export\'s capture reads as the acting reader; an app page refuses the header',async()=>{
  const s=await setting();
  const reader={userId:s.eve.userId,tokenId:null,email:null,acting:{groupId:s.squad.id,role:'member' as const}};
  expect(exportKeyReader(s.pages.squad,mintExportKey(s.pages.squad,60_000,Date.now(),reader))).toMatchObject({userId:s.eve.userId,acting:{groupId:s.squad.id,role:'member'}});
  for(const path of [`/a/${s.pages.team}`,'/'])expect((await s.host.fetch(new Request(origin+path,{headers:{cookie:s.eve.cookie,[ACTING_HEADER]:member(s.squad)}}))).status,path).toBe(400);
 });
});

/**
 * A DOCUMENT'S FRAME carries acting: the frame's ticket and the pages session it buys on the document's own origin act as
 * the header asked, and every read there is decided as a request carrying it would be, again on each request.
 */
describe('a document frame at the acting access',()=>{
 type Setting=Awaited<ReturnType<typeof setting>>;
 /** A group beside Squad under Team, and its page: Eve reads it as Team's Admin, a Member of Squad does not. */
 const beside=async(s:Setting)=>{
  const group=await createGroup(s.ada.userId,{handle:'ga_beside',name:'Beside',parent_id:s.team.id});
  return {group,page:String((await s.host.call('POST','/api/artifacts',s.ada.token,{title:'Beside page',html:page('Beside page'),destination:{type:'group',id:group.id},visibility:'private'})).body!.id)};
 };
 /** The frame `who` asks for (acting or not) and, when one is given, the document its first URL serves and the pages cookie it sets. */
 const framed=async(s:Setting,who:Caller,id:string,acting?:string,held?:string)=>{
  const frame=await send(s.host,who,'GET',`/api/page/frame/${id}`,undefined,{session:true,...(acting===undefined?{}:{acting})});
  if(frame.status!==200)return {frame,cookie:null,document:null,self:null};
  const served=await s.host.fetch(new Request(String(frame.body!.src),held?{headers:{cookie:held}}:{}));
  const cookie=/^([^;]+)/.exec(served.headers.get('set-cookie')??'')?.[1]??null;
  return {frame,cookie,self:String(frame.body!.origin),document:{status:served.status,text:await served.text()}};
 };
 /** The document again on its own origin, with a pages cookie: what that session reads now. */
 const again=async(s:Setting,self:string,cookie:string|null,headers:Record<string,string>={})=>{
  const served=await s.host.fetch(new Request(self+'/',{headers:{...(cookie?{cookie}:{}),...headers}}));
  return {status:served.status,text:await served.text()};
 };
 const valueOf=(cookie:string|null)=>cookie?.split('=').slice(1).join('=')??null;

 it('opens where a direct Member\'s would, reading as that Member, and is refused, saying so, where only her own role reaches',async()=>{
  const s=await setting();
  const squad=await framed(s,s.eve,s.pages.squad,member(s.squad));
  expect(squad.frame.status,JSON.stringify(squad.frame.body)).toBe(200);
  expect(squad.document).toMatchObject({status:200});
  expect(squad.document!.text).toContain('Squad page');
  expect((await pagesSessionOf(valueOf(squad.cookie)))?.acting).toEqual({groupId:s.squad.id,role:'member'});
  // A page beside Squad: Sam may not read it, she may, and acting refused her.
  const aside=await beside(s);
  expect((await framed(s,s.sam,aside.page)).frame.status).toBe(404);
  expect((await framed(s,s.eve,aside.page,member(s.squad))).frame).toMatchObject({status:403,body:{acting_role:'member'}});
  expect((await framed(s,s.eve,aside.page)).frame.status).toBe(200);
  // As Squad's Admin alone: Squad's pages, and nothing above it.
  const asAdmin=await framed(s,s.eve,s.pages.squad,admin(s.squad));
  expect(asAdmin.document).toMatchObject({status:200});
  expect((await pagesSessionOf(valueOf(asAdmin.cookie)))?.acting).toEqual({groupId:s.squad.id,role:'admin'});
  expect((await framed(s,s.eve,aside.page,admin(s.squad))).frame).toMatchObject({status:403,body:{acting_role:'admin'}});
  // It never raises: Sam, a Member, may not ask for Admin; a group out of reach is refused.
  expect((await framed(s,s.sam,s.pages.squad,admin(s.squad))).frame).toMatchObject({status:400,body:{error:ACTING_INVALID}});
  expect((await framed(s,s.eve,s.pages.squad,member(s.root))).frame).toMatchObject({status:400,body:{error:ACTING_INVALID}});
 });

 it('decides every later read on the document\'s origin at the acting access, and reads as no one once it no longer stands',async()=>{
  const s=await setting();
  const acting=await framed(s,s.eve,s.pages.squad,member(s.squad));
  const plain=await framed(s,s.eve,s.pages.squad);
  expect(acting.document!.status).toBe(200);
  expect(plain.document!.status).toBe(200);
  // The page moves beside Squad: she reads it herself, a Member of Squad does not, and nor does her acting session.
  const aside=await beside(s);
  await sql('UPDATE artifacts SET group_id=$2 WHERE id=$1',[s.pages.squad,aside.group.id]);
  const mine=await again(s,plain.self!,plain.cookie);
  expect(mine.status).toBe(200);
  expect(mine.text).toContain('Squad page');
  const asMember=await again(s,acting.self!,acting.cookie);
  expect(asMember.text).not.toContain('Squad page');
  await sql('UPDATE artifacts SET group_id=$2 WHERE id=$1',[s.pages.squad,s.squad.id]);
  expect((await again(s,acting.self!,acting.cookie)).text).toContain('Squad page');
  // A header on the document's own origin is refused: it can neither change nor shed the session's acting.
  expect((await again(s,acting.self!,acting.cookie,{[ACTING_HEADER]:admin(s.team)})).status).toBe(400);
  // The session acts as Squad's Admin: once she administers nothing above it, it reads as no one, never as her in full.
  const asAdmin=await framed(s,s.eve,s.pages.squad,admin(s.squad));
  expect(asAdmin.document!.status).toBe(200);
  await sql("UPDATE group_members SET role='member' WHERE group_id=$1 AND user_id=$2",[s.team.id,s.eve.userId]);
  await admitGroupMember(s.ada.userId,s.squad.id,s.eve.userId,'member');
  expect((await again(s,plain.self!,plain.cookie)).text).toContain('Squad page');
  expect((await again(s,asAdmin.self!,asAdmin.cookie)).text).not.toContain('Squad page');
 });

 it('replaces the session the browser held for the document at another access, never sending it back to the cached one',async()=>{
  const s=await setting();
  const plain=await framed(s,s.eve,s.pages.squad);
  const acting=await framed(s,s.eve,s.pages.squad,member(s.squad),plain.cookie!);
  // Not a repeat view (a 302 to the clean address, which would revalidate the other access's document): served afresh.
  expect(acting.document!.status).toBe(200);
  expect((await pagesSessionOf(valueOf(acting.cookie)))?.acting).toEqual({groupId:s.squad.id,role:'member'});
  expect(await pagesSessionOf(valueOf(plain.cookie))).toBeNull();
  const back=await framed(s,s.eve,s.pages.squad,undefined,acting.cookie!);
  expect(back.document!.status).toBe(200);
  expect((await pagesSessionOf(valueOf(back.cookie)))?.acting).toBeNull();
 });

 /**
  * A browser's cookie jar for the pages origins: host-only, so each origin holds its own cookie, and a frame's requests send
  * the one its origin holds. Two mounts of one document in one browser (two tabs) share the jar.
  */
 const browser=(s:Setting)=>{
  const jar=new Map<string,string>();
  const keep=(origin:string,response:Response)=>{const set=/^([^;]+)/.exec(response.headers.get('set-cookie')??'')?.[1];if(set)jar.set(origin,set);};
  return {jar,
   /** Mount `id` as `who`, at `acting` or her own access: the frame's first load, on the origin the frame route names. */
   async mount(who:Caller,id:string,acting?:string){
    const frame=await send(s.host,who,'GET',`/api/page/frame/${id}`,undefined,{session:true,...(acting===undefined?{}:{acting})});
    expect(frame.status,JSON.stringify(frame.body)).toBe(200);
    const origin=String(frame.body!.origin),held=jar.get(origin);
    const served=await s.host.fetch(new Request(String(frame.body!.src),held?{headers:{cookie:held}}:{}));
    keep(origin,served);
    return {origin,status:served.status,text:await served.text()};
   },
   /** A later read of the mounted document on its own origin, with the cookie the jar holds there. */
   async read(origin:string){const held=jar.get(origin);const served=await s.host.fetch(new Request(origin+'/',held?{headers:{cookie:held}}:{}));keep(origin,served);return {status:served.status,text:await served.text()};},
  };
 };

 it('two mounts of one document in one browser, her own and a Member\'s, each read at exactly its own access, whichever mounted last',async()=>{
  const s=await setting();
  const tabs=browser(s);
  const own=await tabs.mount(s.eve,s.pages.squad);
  const asMember=await tabs.mount(s.eve,s.pages.squad,member(s.squad));
  expect(own.text).toContain('Squad page');
  expect(asMember.text).toContain('Squad page');
  // Each access is its own origin, so its own cookie: neither mount can replace or read through the other's session.
  expect(asMember.origin).not.toBe(own.origin);
  expect((await pagesSessionOf(valueOf(tabs.jar.get(own.origin)!)))?.acting).toBeNull();
  expect((await pagesSessionOf(valueOf(tabs.jar.get(asMember.origin)!)))?.acting).toEqual({groupId:s.squad.id,role:'member'});
  // The page moves beside Squad: her own access reads it, a Member of Squad's does not.
  const aside=await beside(s);
  await sql('UPDATE artifacts SET group_id=$2 WHERE id=$1',[s.pages.squad,aside.group.id]);
  const check=async()=>{
   expect((await tabs.read(own.origin)).text).toContain('Squad page');
   expect((await tabs.read(asMember.origin)).text).not.toContain('Squad page');
  };
  await check();
  // Her own tab mounts again: the Member's tab still reads as the Member, never at her own access.
  await sql('UPDATE artifacts SET group_id=$2 WHERE id=$1',[s.pages.squad,s.squad.id]);
  expect((await tabs.mount(s.eve,s.pages.squad)).origin).toBe(own.origin);
  await sql('UPDATE artifacts SET group_id=$2 WHERE id=$1',[s.pages.squad,aside.group.id]);
  await check();
  // The Member's tab mounts again: her own tab still reads at her own access.
  await sql('UPDATE artifacts SET group_id=$2 WHERE id=$1',[s.pages.squad,s.squad.id]);
  expect((await tabs.mount(s.eve,s.pages.squad,member(s.squad))).origin).toBe(asMember.origin);
  await sql('UPDATE artifacts SET group_id=$2 WHERE id=$1',[s.pages.squad,aside.group.id]);
  await check();
  // A session read on another access's origin is no one's there, never its own access: it fails closed both ways.
  await sql('UPDATE artifacts SET group_id=$2 WHERE id=$1',[s.pages.squad,s.squad.id]);
  const across=async(cookieOf:string,at:string)=>(await s.host.fetch(new Request(at+'/',{headers:{cookie:tabs.jar.get(cookieOf)!}}))).text();
  expect(await across(own.origin,asMember.origin)).not.toContain('Squad page');
  expect(await across(asMember.origin,own.origin)).not.toContain('Squad page');
  // A ticket is spent only on the origin it names: an own frame's first URL moved onto the Member's origin buys nothing.
  const frame=await send(s.host,s.eve,'GET',`/api/page/frame/${s.pages.squad}`,undefined,{session:true});
  const moved=String(frame.body!.src).replace(own.origin,asMember.origin);
  const served=await s.host.fetch(new Request(moved));
  expect(await served.text()).not.toContain('Squad page');
  expect(served.headers.get('set-cookie')).toBeNull();
 });
 it('no request another origin starts reads a mount\'s session: a sibling access\'s calls, navigations and subresources read as no one',async()=>{
  const s=await setting();
  const tabs=browser(s);
  const own=await tabs.mount(s.eve,s.pages.squad);
  const asMember=await tabs.mount(s.eve,s.pages.squad,member(s.squad));
  const ownCookie=tabs.jar.get(own.origin)!,memberCookie=tabs.jar.get(asMember.origin)!;
  const ask=async(url:string,headers:Record<string,string>)=>{const served=await s.host.fetch(new Request(url,{headers}));const text=served.headers.get('content-type')?.includes('event-stream')?'':await served.text();await served.body?.cancel().catch(()=>{});return {status:served.status,text};};
  // Its own requests read it: the page and a door (the live stream).
  expect((await ask(own.origin+'/',{cookie:ownCookie,'sec-fetch-site':'same-origin'})).text).toContain('Squad page');
  expect((await ask(`${own.origin}/a/${s.pages.squad}/events`,{cookie:ownCookie,'sec-fetch-site':'same-origin'})).status).toBe(200);
  // A credentialed call from the other access's origin is refused, both ways.
  expect((await ask(`${own.origin}/a/${s.pages.squad}/events`,{cookie:ownCookie,origin:asMember.origin})).status).toBe(403);
  expect((await ask(`${asMember.origin}/a/${s.pages.squad}/events`,{cookie:memberCookie,origin:own.origin})).status).toBe(403);
  // The Member's document navigating its frame onto her own origin, with or without a ticket of its own making: no one.
  for(const path of ['/','/?_pt=madeupticketvalue0000']){
   const navigated=await ask(own.origin+path,{cookie:ownCookie,'sec-fetch-site':'same-site','sec-fetch-mode':'navigate','sec-fetch-dest':'iframe'});
   expect(navigated.text,path).not.toContain('Squad page');
  }
  // A subresource it loads from her own origin (no Origin header): no one.
  expect((await ask(`${own.origin}/a/${s.pages.squad}/events`,{cookie:ownCookie,'sec-fetch-site':'same-site'})).status).not.toBe(200);
  // A repeat view's redirect sends the frame on to the clean address once, from the app: that one load reads the session.
  const frame=await send(s.host,s.eve,'GET',`/api/page/frame/${s.pages.squad}`,undefined,{session:true});
  const repeat=await s.host.fetch(new Request(String(frame.body!.src),{headers:{cookie:ownCookie,'sec-fetch-site':'cross-site','sec-fetch-mode':'navigate'}}));
  expect(repeat.status).toBe(302);
  const renewed=/^([^;]+)/.exec(repeat.headers.get('set-cookie')??'')![1]!;
  const clean=new URL(repeat.headers.get('location')!,own.origin).href;
  const sent={cookie:renewed,'sec-fetch-site':'cross-site','sec-fetch-mode':'navigate','sec-fetch-dest':'iframe'};
  expect((await ask(clean,sent)).text).toContain('Squad page');
  expect((await ask(clean,sent)).text).not.toContain('Squad page');
 });
});

describe('the header refuses 400 wherever it cannot be applied',()=>{
 it('a malformed value, another role, or a group out of the person\'s reach',async()=>{
  const s=await setting();
  for(const value of ['',s.squad.id,`${s.squad.id}; role=viewer`,`${s.squad.id}; role=editor`,`${s.squad.id}; role=member; x=y`,`${s.squad.id} role=member`,'bad id; role=member','nope; role=member']){
   expect(await send(s.host,s.eve,'GET','/api/groups',undefined,{acting:value}),JSON.stringify(value)).toMatchObject({status:400,body:{error:ACTING_INVALID}});
  }
  // Sam belongs to Squad only: Team above it and an unrelated group are out of his reach; Eve's reach does not include Root.
  for(const group of [s.team,s.root,s.elsewhere])expect((await send(s.host,s.sam,'GET','/api/groups',undefined,{acting:member(group)})).status).toBe(400);
  expect((await send(s.host,s.eve,'GET','/api/groups',undefined,{acting:member(s.root)})).status).toBe(400);
  // His own group he may act in.
  expect((await send(s.host,s.sam,'GET','/api/groups',undefined,{acting:member(s.squad)})).status).toBe(200);
 });

 it('on a group\'s sign-in, on nobody, and where a credential would outlive the request',async()=>{
  const s=await setting();
  const agent=await s.eve.asGroup(s.team.id,'member');
  const asGroup=await s.host.fetch(new Request(origin+'/api/groups',{headers:{authorization:`Bearer ${agent.token}`,[ACTING_HEADER]:member(s.team)}}));
  expect(asGroup.status).toBe(400);
  const nobody=await s.host.fetch(new Request(origin+`/api/artifacts/${s.pages.team}`,{headers:{[ACTING_HEADER]:member(s.team)}}));
  expect(nobody.status).toBe(400);
  // The identity host's own credential routes: a token or a service token minted here would not carry it.
  for(const path of ['/api/authentication/token','/api/authentication/service-token']){
   const minted=await s.host.fetch(new Request(origin+path,{method:'POST',headers:{cookie:s.eve.cookie,origin,'content-type':'application/json',[ACTING_HEADER]:member(s.squad)},body:'{}'}));
   expect(minted.status,path).toBe(400);
  }
  // The app's: a browser session browsing as her.
  expect((await send(s.host,s.eve,'POST','/api/browser-sessions',{},{acting:member(s.squad)})).status).toBe(400);
 });

 it('cannot raise: a direct Member acting in her own group is herself, and in a group above hers is refused',async()=>{
  const s=await setting();
  const self=await send(s.host,s.sam,'GET',`/api/groups/${s.squad.id}`,undefined,{acting:member(s.squad)});
  const plain=await send(s.host,s.sam,'GET',`/api/groups/${s.squad.id}`);
  expect(self).toEqual(plain);
  expect((await send(s.host,s.sam,'GET',`/api/artifacts/${s.pages.team}`,undefined,{acting:member(s.team)})).status).toBe(400);
 });
});
