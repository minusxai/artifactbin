import {nativeHtml} from './native-html-fixture';
import { revokeShares } from '@/__tests__/artifact-fixtures';
import {afterEach,expect,it,vi} from 'vitest';
import {observedRequest} from './conditional-request';
import {useAppHarness,request,mintAccountToken,params} from './harness';
import { ANONYMOUS_ACTOR, identityForUser } from '@/lib/accounts';
import { createUser } from '@/lib/accounts/testing';
import {overrideConfig,resetConfigOverrides} from '@/lib/platform/config';
import {getDb} from '@/lib/platform/db';
import {POST as create,GET as list} from '@/app/api/artifacts/route';
import {PUT as replace} from '@/app/api/artifacts/[id]/route';
import {POST as transfer} from '@/app/api/artifacts/[id]/transfer/route';
import { effectiveRole, ownsArtifact } from '@/lib/artifact-access';
import { getArtifactById, getOwnedArtifactFor, selectChildren, canReadArtifact } from '@/lib/artifacts';
import { canWriteDataset } from '@/lib/document-data';
import {accountWorkspaceCoreFor, trashArtifactFor, restoreArtifactFor} from '@/lib/workspace';
import {subscribeChannel} from '@/lib/publish';
import {artifactChannel} from '@artifactbin/contracts/live-channels';
import {POST as fork} from '@/app/api/artifacts/[id]/fork/route';
import { seedShares, setArtifact } from '@/__tests__/rows';
useAppHarness();
afterEach(()=>resetConfigOverrides());
async function fixture(){
 const creator=await createUser({email:'mxmx_test_group_creator@example.com'}),editor=await createUser({email:'mxmx_test_group_editor@example.com'}),viewer=await createUser({email:'mxmx_test_group_viewer@example.com'});
 const a=await mintAccountToken('group creator',creator.id),b=await mintAccountToken('group editor',editor.id),c=await mintAccountToken('group viewer',viewer.id);
 const db=await getDb();await db.query("INSERT INTO groups(id,handle,name,description,created_by) VALUES('grp_ownership','ownership','Ownership','',$1)",[creator.id]);
 for(const [user,role] of [[creator,'admin'],[editor,'admin'],[viewer,'member']] as const)await db.query('INSERT INTO group_members(group_id,user_id,role) VALUES($1,$2,$3)',['grp_ownership',user.id,role]);
 const make=async(body:object)=>{const response=await create(request('/api/artifacts',{method:'POST',token:a.token,json:body}));expect(response.status,await response.clone().text()).toBe(201);return (await response.json()).id as string;};
 const move=(id:string,destination:object,bearer=a.token)=>transfer(request(`/api/artifacts/${id}/transfer`,{method:'POST',token:bearer,json:{destination}}),params(id));
 return {creator,editor,viewer,a,b,c,db,make,move};
}
it('lists group viewer documents as shared without granting ownership and revokes discovery on removal',async()=>{
 const f=await fixture();
 const first=await f.make({html:nativeHtml('<p>Company review one</p>'),title:'Company review one',visibility:'private',destination:{type:'group',id:'grp_ownership'}});
 const second=await f.make({html:nativeHtml('<p>Company review two</p>'),title:'Company review two',visibility:'private',destination:{type:'group',id:'grp_ownership'}});
 await f.make({html:nativeHtml('<p>Unrelated personal</p>'),visibility:'public',destination:{type:'personal'}});
 const page=async(query:string,token=f.c.token)=>{
  const response=await list(request(`/api/artifacts${query}`,{token}));expect(response.status).toBe(200);return response.json();
 };
 expect((await page('')).artifacts.map((r:{id:string})=>r.id).sort()).toEqual([first,second].sort());
 expect((await page('?relationship=owned')).artifacts).toEqual([]);
 const filtered=await page('?relationship=shared&search=review&limit=1');expect(filtered.artifacts).toHaveLength(1);expect(filtered.next_cursor).toBeTruthy();
 const next=await page(`?relationship=shared&search=review&limit=1&cursor=${encodeURIComponent(filtered.next_cursor)}`);
 expect([...filtered.artifacts,...next.artifacts].map((r:{id:string})=>r.id).sort()).toEqual([first,second].sort());
 expect((await page('?relationship=owned',f.b.token)).artifacts).toHaveLength(2);
 expect((await replace(await observedRequest(`/api/artifacts/${first}`,{method:'PUT',token:f.c.token,json:{html:nativeHtml('<p>Denied viewer edit</p>')}}),params(first))).status).toBe(404);
 await f.db.query('DELETE FROM group_members WHERE user_id=$1',[f.viewer.id]);
 expect((await page('')).artifacts).toEqual([]);
});
it('echoes canonical ownership and immutable creator metadata from personal and group publication',async()=>{
 const f=await fixture();
 for(const destination of [{type:'personal'},{type:'group',id:'grp_ownership'}]){
  const response=await create(request('/api/artifacts',{method:'POST',token:f.b.token,json:{html:nativeHtml('<p>Ownership echo</p>'),destination}}));
  expect(response.status,await response.clone().text()).toBe(201);
  const wire=await response.json();
  expect(wire).toMatchObject({owner:destination,group_id:destination.type==='group'?'grp_ownership':null,creator_user_id:f.editor.id});
  expect(await getArtifactById(wire.id)).toMatchObject({group_id:wire.group_id,creator_user_id:wire.creator_user_id});
 }
});
it('transfers ownership, revokes creator and token fallback, and reflects live membership roles',async()=>{
 const f=await fixture();const id=await f.make({html:nativeHtml('<p id="hello">Hello</p>'),visibility:'private'});
 const moved=await f.move(id,{type:'group',id:'grp_ownership'});expect(moved.status,await moved.clone().text()).toBe(200);
 await f.db.query('DELETE FROM group_members WHERE user_id=$1',[f.creator.id]);
 const row=(await getArtifactById(id))!;expect(row).toMatchObject({user_id:null,group_id:'grp_ownership',creator_user_id:f.creator.id});
 expect(ownsArtifact(row,identityForUser(f.creator.id, f.a.id))).toBe(false);
 expect(await getOwnedArtifactFor(identityForUser(f.creator.id, f.a.id),id)).toBeNull();
 expect(await canReadArtifact(row,identityForUser(f.creator.id, null, f.creator.email!))).toBe(false);
 const copied=await fork(request(`/api/artifacts/${id}/fork`,{method:'POST',token:f.a.token,json:{}}),params(id));expect(copied.status).toBe(404);
 expect(await effectiveRole(row,identityForUser(f.editor.id, f.b.id))).toBe('owner');
 expect(await effectiveRole(row,identityForUser(f.viewer.id, f.c.id))).toBe('viewer');
 await seedShares(f.db, { artifact_id: id, email: f.viewer.email, user_id: f.viewer.id, role: 'editor' });
 expect(await effectiveRole(row,identityForUser(f.viewer.id, f.c.id))).toBe('editor');
 await revokeShares(id);
 expect((await accountWorkspaceCoreFor(f.viewer.id,null,'grp_ownership'))?.artifacts.map(r=>r.id)).toContain(id);
 await f.db.query('DELETE FROM group_members WHERE user_id=$1',[f.viewer.id]);
 expect(await effectiveRole(row,identityForUser(f.viewer.id, f.c.id))).toBe('none');
 expect(await accountWorkspaceCoreFor(f.viewer.id,null,'grp_ownership')).toBeNull();
 expect((await f.move(id,{type:'personal'},f.b.token)).status).toBe(200);
 expect((await getArtifactById(id))?.user_id).toBe(f.editor.id);
 expect((await getArtifactById(id))?.creator_user_id).toBe(f.creator.id);
 expect(ownsArtifact((await getArtifactById(id))!,identityForUser(null, f.a.id))).toBe(false);
});
it('moves entire folders including trash and rejects unsafe dependencies without changing any row',async()=>{
 const f=await fixture();const folder=await f.make({format:'folder',title:'Reports'}),child=await f.make({html:nativeHtml('<p>Child</p>'),parent_id:folder});
 await trashArtifactFor(identityForUser(f.creator.id, f.a.id),child);
 expect((await f.move(folder,{type:'group',id:'grp_ownership'})).status).toBe(200);
 const state=(await f.db.query<{group_id:string;deleted_at:string|null}>('SELECT group_id,deleted_at FROM artifacts WHERE id=$1',[child])).rows[0];expect(state.group_id).toBe('grp_ownership');expect(state.deleted_at).not.toBeNull();
 expect(await restoreArtifactFor(identityForUser(f.editor.id, f.b.id),child)).not.toBeNull();
 const shelf=await selectChildren((await getArtifactById(folder))!,identityForUser(f.viewer.id, f.c.id, f.viewer.email!));expect(shelf.children.map(r=>r.id)).toContain(child);expect(shelf.numbers).toBe(false);
 const dataset=await f.make({dataset:[{n:1}]});const report=await f.make({html:`<!doctype html><html><head><link rel="af-dataset" data-af-name="data" href="ref:${dataset}" data-af-mode="live"></head><body><p>Report</p></body></html>`});
 expect((await f.move(dataset,{type:'group',id:'grp_ownership'})).status).toBe(409);
 expect((await getArtifactById(dataset))?.user_id).toBe(f.creator.id);expect((await getArtifactById(report))?.user_id).toBe(f.creator.id);
});
it('explicit creation destination beats preferences and group viewers cannot write dataset owner grants',async()=>{
 const f=await fixture();
 const made=await create(request('/api/artifacts',{method:'POST',token:f.b.token,json:{dataset:[{n:1}],destination:{type:'group',id:'grp_ownership'}}}));expect(made.status,await made.clone().text()).toBe(201);
 const row=(await getArtifactById((await made.json()).id))!;expect(row.group_id).toBe('grp_ownership');
 expect(await canWriteDataset(row,identityForUser(f.viewer.id, f.c.id))).toBe('dataset_read_only');
 await setArtifact(f.db, row.id, { dataset_policy: JSON.stringify({version:3,tables:[{table:{schema:'public',name:'rows'},select_permissions:['viewer','signed_in','anonymous'].map(role=>({role,permission:{columns:'*',filter:{},allow_aggregations:true}}))}]}) });
 const writable=(await getArtifactById(row.id))!;
 expect(await canWriteDataset(writable,identityForUser(f.editor.id, f.b.id))).toBeNull();
 expect(await canWriteDataset(writable,identityForUser(f.viewer.id, f.c.id))).toBe('dataset_read_only');
 await f.db.query('DELETE FROM group_members WHERE user_id=$1',[f.editor.id]);
 expect(await canWriteDataset(writable,identityForUser(f.editor.id, f.b.id))).toBe('dataset_read_only');
});

it('consults unavailable deployment defaults only after explicit, parent and preference destinations',async()=>{
 const f=await fixture();overrideConfig({}, {APP__DEPLOYMENT_MODE:'company',APP__DEPLOYMENT_OWNER_EMAIL:f.creator.email!});
 // Admission is a separate fence: this existing account was already admitted.
 await f.db.query('INSERT INTO deployment_members(user_id) VALUES($1)',[f.creator.id]);
 const make=(destination?:object)=>create(request('/api/artifacts',{method:'POST',token:f.a.token,json:{html:nativeHtml('<p>Default</p>'),...(destination?{destination}:{})}}));
 expect((await make()).status).toBe(409);
 expect((await make({type:'personal'})).status).toBe(201);
 await f.db.query('INSERT INTO account_preferences(user_id,default_destination) VALUES($1,$2::jsonb)',[f.creator.id,JSON.stringify({type:'group',id:'grp_ownership'})]);
 expect((await make()).status).toBe(201);
});

it('preserves unlisted link reading while refusing former owner data writes and inaccessible destinations',async()=>{
 const f=await fixture();const id=await f.make({dataset:[{n:1}],visibility:'unlisted'});
 expect((await f.move(id,{type:'group',id:'grp_ownership'},f.c.token)).status).toBe(404);
 expect((await f.move(id,{type:'group',id:'grp_ownership'})).status).toBe(200);
 await f.db.query('DELETE FROM group_members WHERE user_id=$1',[f.creator.id]);
 const row=(await getArtifactById(id))!;expect(await canReadArtifact(row,ANONYMOUS_ACTOR)).toBe(true);
 expect(await canWriteDataset(row,identityForUser(f.creator.id, f.a.id))).toBe('dataset_read_only');
 expect((await create(request('/api/artifacts',{method:'POST',token:f.c.token,json:{dataset:[{n:2}],destination:{type:'group',id:'grp_ownership'}}}))).status).toBe(403);
});

it('resolves group publication refs as the saved group owner and refuses creator private dependencies',async()=>{
 const f=await fixture();const make=async(body:object)=>create(request('/api/artifacts',{method:'POST',token:f.b.token,json:{...body,destination:{type:'group',id:'grp_ownership'}}}));
 const dataset=await make({dataset:[{n:1}],visibility:'private'});expect(dataset.status).toBe(201);const {id}=await dataset.json();
 const doc=await make({html:`<!doctype html><html><head><link rel="af-dataset" data-af-name="data" href="ref:${id}" data-af-mode="live"></head><body><p>Group data</p></body></html>`});expect(doc.status,await doc.clone().text()).toBe(201);
 const personal=await create(request('/api/artifacts',{method:'POST',token:f.b.token,json:{dataset:[{n:2}],visibility:'private',destination:{type:'personal'}}}));expect(personal.status).toBe(201);const own=(await personal.json()).id;
 const broken=await make({html:`<!doctype html><html><head><link rel="af-dataset" data-af-name="data" href="ref:${own}" data-af-mode="live"></head><body><p>Personal data</p></body></html>`});expect(broken.status).toBe(400);
});


it('wakes existing artifact ACL subscribers only after transferred ownership is committed',async()=>{
 const f=await fixture(),id=await f.make({html:nativeHtml('<p>Private</p>'),visibility:'private'});
 expect((await f.move(id,{type:'group',id:'grp_ownership'})).status).toBe(200);
 let observed:string|null|undefined;
 const stop=await subscribeChannel(artifactChannel(id),()=>{void getArtifactById(id).then(row=>{observed=row?.user_id;});});
 try{expect((await f.move(id,{type:'personal'},f.b.token)).status).toBe(200);await vi.waitFor(()=>expect(observed).toBe(f.editor.id));}
 finally{await stop();}
});

it('supports a verified browser account transfer without a bearer or token ID and preserves CSRF',async()=>{
 const f=await fixture(),id=await f.make({html:nativeHtml('<p>Browser</p>')});
 const actor={credential:'session' as const,userId:f.creator.id,email:f.creator.email!,emailVerified:true};
 const body={destination:{type:'group',id:'grp_ownership'}};
 const response=await transfer(request(`/api/artifacts/${id}/transfer`,{method:'POST',actor,origin:'same',json:body}),params(id));expect(response.status,await response.clone().text()).toBe(200);
 const denied=await transfer(request(`/api/artifacts/${id}/transfer`,{method:'POST',actor,origin:'https://other.example',json:{destination:{type:'personal'}}}),params(id));expect(denied.status).toBe(403);
 expect((await getArtifactById(id))?.group_id).toBe('grp_ownership');
});

it('uses nonblocking transfer locks and rolls back a busy ownership change; the group is read, never locked',async()=>{
 const f=await fixture(),id=await f.make({html:nativeHtml('<p>Busy ownership</p>')});
 const original=f.db.transaction.bind(f.db);const statements:string[][]=[];
 for(const busy of ['artifacts']){
  const spy=vi.spyOn(f.db,'transaction').mockImplementation(fn=>original(tx=>{
   const queries:string[]=[];statements.push(queries);
   return fn({query:async(sql,values)=>{
    queries.push(sql);
    if(busy==='artifacts'&&sql.startsWith('LOCK TABLE artifacts'))throw Object.assign(new Error('could not obtain lock'),{code:'55P03'});
    return tx.query(sql,values);
   }});
  }));
  try{
   const response=await f.move(id,{type:'group',id:'grp_ownership'});
   expect(response.status).toBe(409);expect(await response.json()).toMatchObject({error:'transfer_conflict',details:['Work is changing; retry ownership transfer']});
  }finally{spy.mockRestore();}
  expect(await getArtifactById(id)).toMatchObject({user_id:f.creator.id,group_id:null});
  expect((await f.db.query('SELECT id FROM ownership_transfers WHERE artifact_id=$1',[id])).rows).toHaveLength(0);
 }
 const spy=vi.spyOn(f.db,'transaction').mockImplementation(fn=>original(tx=>{
  const queries:string[]=[];statements.push(queries);
  return fn({query:async(sql,values)=>{queries.push(sql);return tx.query(sql,values);}});
 }));
 try{expect((await f.move(id,{type:'group',id:'grp_ownership'})).status).toBe(200);}finally{spy.mockRestore();}
 // The transfer's own transactions (after it, the identity module queues the group's mail in its own).
 for(const queries of statements.filter(queries=>queries[0]?.startsWith('LOCK TABLE'))){
  expect(queries[0]).toBe('LOCK TABLE artifacts IN EXCLUSIVE MODE NOWAIT');
  for(const sql of queries.filter(sql=>/FOR (UPDATE|SHARE)/.test(sql)))expect(sql).toContain('NOWAIT');
  expect(queries.filter(sql=>/FROM groups/.test(sql)&&/FOR (UPDATE|SHARE)/.test(sql))).toEqual([]);
 }
});

it('refuses inbound dependency representations without materializing unrelated artifact content',async()=>{
 const f=await fixture(),id=await f.make({format:'folder',title:'Transfer target'});
 const foreign=await f.make({html:nativeHtml('<p>Unrelated</p>')});
 await setArtifact(f.db, foreign, { meta: '{"refs":{}}' });
 const original=f.db.transaction.bind(f.db),queries:string[]=[];
 const spy=vi.spyOn(f.db,'transaction').mockImplementation(fn=>original(tx=>fn({query:async(sql,values)=>{queries.push(sql);return tx.query(sql,values);}})));
 try{expect((await f.move(id,{type:'group',id:'grp_ownership'})).status).toBe(200);}finally{spy.mockRestore();}
 expect(queries.some(sql=>/SELECT \* FROM artifacts WHERE format IN/.test(sql))).toBe(false);
 expect((await f.move(id,{type:'personal'})).status).toBe(200);
 const cases=[
  {meta:{refs:[{id}]}},
  {meta:{htmlLinks:[{kind:'dataset',name:'records',datasetId:id,mode:'live'}]}},
  {meta:{userScopeDocument:id}},
  {source:`legacy ref:${id}`},
  {meta:{nested:`ref:${id}`}},
  {dataset_policy:{nested:`ref:${id}`}},
 ];
 for(const fields of cases){
  await setArtifact(f.db, foreign, { source: fields.source??null, document: null, meta: JSON.stringify(fields.meta??{}), dataset_policy: fields.dataset_policy?JSON.stringify(fields.dataset_policy):null });
  const response=await f.move(id,{type:'group',id:'grp_ownership'});expect(response.status,JSON.stringify(fields)).toBe(409);
  expect((await getArtifactById(id))?.user_id).toBe(f.creator.id);
 }
 // Greedy legacy tokenizer takes six through twelve characters, not a short prefix.
 await setArtifact(f.db, foreign, { source: `ref:${id}X`, document: null, meta: '{}', dataset_policy: null });
 expect((await f.move(id,{type:'group',id:'grp_ownership'})).status).toBe(200);
});

it('refuses moving a document a dataset draws people from (memberOf, by its address or the alias) without that dataset',async()=>{
 const f=await fixture();
 for(const named of [(id:string)=>`/a/${id}`,(id:string)=>`ref:${id}`]){
  const id=await f.make({html:nativeHtml('<p>The team</p>')});
  await f.make({dataset:[{who:null}],columns:[{name:'who',type:'user',constraints:{memberOf:[named(id)]}}]});
  expect((await f.move(id,{type:'group',id:'grp_ownership'})).status,named(id)).toBe(409);
  expect((await getArtifactById(id))?.user_id).toBe(f.creator.id);
 }
});

it('preserves the twelve-character truncation of legacy ref tokens',async()=>{
 const f=await fixture(),generated=await f.make({format:'folder',title:'Twelve character target'}),id='Abcdef123456';
 await setArtifact(f.db, generated, { id });
 const foreign=await f.make({html:nativeHtml('<p>Legacy reference</p>')});
 await setArtifact(f.db, foreign, { source: `ref:${id}Z`, document: null });
 expect((await f.move(id,{type:'group',id:'grp_ownership'})).status).toBe(409);
 expect((await getArtifactById(id))?.user_id).toBe(f.creator.id);
});

const livePage=(dataset:string,text:string)=>`<!doctype html><html><head><link rel="af-dataset" data-af-name="data" href="ref:${dataset}" data-af-mode="live"></head><body><p>${text}</p></body></html>`;

it('moves a page together with its own datasets in one call, ids unchanged and readable by the group',async()=>{
 const f=await fixture();
 const dataset=await f.make({dataset:[{n:1}],title:'Own data',visibility:'private'});
 const page=await f.make({html:livePage(dataset,'Own report'),title:'Own report',visibility:'private'});
 const moved=await f.move(page,{type:'group',id:'grp_ownership'});expect(moved.status,await moved.clone().text()).toBe(200);
 expect(await moved.json()).toMatchObject({id:page,group_id:'grp_ownership',user_id:null});
 for(const id of [page,dataset]){
  const row=(await getArtifactById(id))!;expect(row).toMatchObject({id,group_id:'grp_ownership',user_id:null,ancestor_ids:[]});
  expect(await canReadArtifact(row,identityForUser(f.viewer.id,f.c.id,f.viewer.email!))).toBe(true);
 }
 const audit=(await f.db.query<{artifact_id:string}>('SELECT artifact_id FROM ownership_transfers ORDER BY artifact_id COLLATE "C"')).rows.map(row=>row.artifact_id);
 expect(audit).toEqual([page,dataset].sort());
});

it('pulls a dependency out of a folder the actor is not moving and lands it at the destination root',async()=>{
 const f=await fixture();
 const shelf=await f.make({format:'folder',title:'Data shelf'});
 const dataset=await f.make({dataset:[{n:1}],title:'Shelved data',parent_id:shelf});
 const sibling=await f.make({dataset:[{n:2}],title:'Left behind',parent_id:shelf});
 const page=await f.make({html:livePage(dataset,'Shelf report'),title:'Shelf report'});
 const moved=await f.move(page,{type:'group',id:'grp_ownership'});expect(moved.status,await moved.clone().text()).toBe(200);
 expect(await getArtifactById(dataset)).toMatchObject({group_id:'grp_ownership',user_id:null,ancestor_ids:[]});
 expect(await getArtifactById(shelf)).toMatchObject({user_id:f.creator.id,group_id:null});
 expect(await getArtifactById(sibling)).toMatchObject({user_id:f.creator.id,group_id:null,ancestor_ids:[shelf]});
});

it('refuses when a dependency stays used by work left behind, naming that work, and changes nothing',async()=>{
 const f=await fixture();
 const dataset=await f.make({dataset:[{n:1}],title:'Shared data'});
 const page=await f.make({html:livePage(dataset,'Moving report'),title:'Moving report'});
 const other=await f.make({html:livePage(dataset,'Staying report'),title:'Staying report'});
 const refused=await f.move(page,{type:'group',id:'grp_ownership'});expect(refused.status).toBe(409);
 const body=await refused.json();expect(body.error).toBe('transfer_conflict');
 expect(body.details[0]).toContain(other);expect(body.details[0]).toContain('Staying report');expect(body.details).toContain(`"Staying report" (${other})`);
 expect(body.details.join('\n')).toMatch(/together in one folder/);
 for(const id of [page,dataset,other])expect(await getArtifactById(id)).toMatchObject({user_id:f.creator.id,group_id:null});
 expect((await f.db.query('SELECT id FROM ownership_transfers')).rows).toHaveLength(0);
});

it('still refuses a dependency owned by someone else',async()=>{
 const f=await fixture();
 const foreign=await create(request('/api/artifacts',{method:'POST',token:f.b.token,json:{dataset:[{n:1}],title:'Their data',visibility:'private',destination:{type:'personal'}}}));expect(foreign.status).toBe(201);
 const theirs=(await foreign.json()).id as string;
 const page=await f.make({html:nativeHtml('<p>Borrowing</p>'),title:'Borrowing'});
 await setArtifact(f.db,page,{meta:JSON.stringify({htmlLinks:[{kind:'live-dataset',name:'data',datasetId:theirs,mode:'live'}]})});
 const refused=await f.move(page,{type:'group',id:'grp_ownership'});expect(refused.status).toBe(409);
 const body=await refused.json();expect(body.details[0]).toMatch(/different owner/);
 expect(body.details[0]).toContain(theirs);expect(body.details).toContain(theirs);expect(body.details.join('\n')).not.toContain('Their data');
 expect(await getArtifactById(page)).toMatchObject({user_id:f.creator.id});expect(await getArtifactById(theirs)).toMatchObject({user_id:f.editor.id});
});

it('names the actor own trashed work that still uses a dependency and follows dependencies transitively',async()=>{
 const f=await fixture();
 const base=await f.make({dataset:[{n:1}],title:'Base data'});
 const derived=await f.make({dataset:[{n:2}],title:'Derived data'});
 await f.db.query("UPDATE artifacts SET meta=meta||jsonb_build_object('refs',jsonb_build_array(jsonb_build_object('id',$2::text))) WHERE id=$1",[derived,base]);
 const page=await f.make({html:livePage(derived,'Chain report'),title:'Chain report'});
 const old=await f.make({html:livePage(base,'Old report'),title:'Old report'});
 await trashArtifactFor(identityForUser(f.creator.id,f.a.id),old);
 const refused=await f.move(page,{type:'group',id:'grp_ownership'});expect(refused.status).toBe(409);
 expect((await refused.json()).details[0]).toContain(`"Old report" (${old})`);
 await f.db.query('DELETE FROM artifacts WHERE id=$1',[old]);
 const moved=await f.move(page,{type:'group',id:'grp_ownership'});expect(moved.status,await moved.clone().text()).toBe(200);
 for(const id of [page,derived,base])expect(await getArtifactById(id)).toMatchObject({group_id:'grp_ownership',user_id:null});
});
