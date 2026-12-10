import {admitGroupMember} from '@/__tests__/harness';
import {nativeHtml} from './native-html-fixture';
import {afterEach,describe,expect,it} from 'vitest';
import {request,useAppHarness,mintAccountToken,params,setDatasetPolicy} from './harness';
import { identityForUser } from '@/lib/accounts';
import { createUser } from '@/lib/accounts/testing';
import {createGroup,getGroupDetail,removeGroupMember,setAccountPreferences} from '@/lib/groups';
import {admitDeploymentIdentity,setupDeployment} from '@/lib/deployment';
import {overrideConfig,resetConfigOverrides} from '@/lib/platform/config';
import {getDb} from '@/lib/platform/db';
import {POST as publish} from '@/app/api/artifacts/route';
import {POST as transfer} from '@/app/api/artifacts/[id]/transfer/route';
import {POST as start} from '@/app/api/start/route';
import {PUT as share,DELETE as unshare} from '@/app/api/artifacts/[id]/group-shares/[groupId]/route';
import {PUT as edit} from '@/app/api/artifacts/[id]/route';
import {POST as comment} from '@/app/api/artifacts/[id]/annotations/route';
import {POST as pageSql} from '@/app/api/artifacts/[id]/sql/route';
import {nativeAnchor} from './native-annotation-fixture';
import {getArtifactById,transferArtifact} from '@/lib/artifacts';
import {loadDatasetRows} from '@/lib/datasets';
useAppHarness();
afterEach(resetConfigOverrides);
async function account(name:string){
 const user=await createUser({email:`mxmx_test_group_publication_${name}@example.com`});
 const token=await mintAccountToken(name,user.id);return{user,token:token.token};
}
async function create(token:string,json:Record<string,unknown>,headers?:Record<string,string>){
 const response=await publish(request('/api/artifacts',{method:'POST',token,json,...(headers?{headers}:{})}));
 return{status:response.status,body:await response.json() as {id?:string;error?:string;version?:number;state?:string}};
}
async function owner(id:string|undefined){
 const db=await getDb();return(await db.query('SELECT user_id,group_id,creator_user_id,ancestor_ids FROM artifacts WHERE id=$1',[id])).rows[0];
}
describe('publication uses shared account destination through the real HTTP handler',()=>{
 it('keeps inaccessible group parents indistinguishable from missing parents',async()=>{
  const a=await account('folder-owner'),b=await account('folder-outsider');
  const group=await createGroup(a.user.id,{handle:'private_folders',name:'Private folders'});
  const folder=await create(a.token,{format:'folder',title:'Reports',destination:{type:'group',id:group.id}});
  expect(folder.status).toBe(201);
  const missing=await create(b.token,{html:nativeHtml('<p>Report</p>'),parent_id:'zzzzzz'});
  const inaccessible=await create(b.token,{html:nativeHtml('<p>Report</p>'),parent_id:folder.body.id});
  expect(missing.status).toBe(400);expect(missing.body).toMatchObject({error:'invalid_parent'});
  expect(inaccessible).toEqual(missing);
 });
 it('accepts a present but empty request stream from the HTTP server',async()=>{
  const a=await account('empty-stream');const base=request('/api/start',{method:'POST',token:a.token});
  const incoming=new Request(base.url,{method:'POST',headers:base.headers,body:''});
  expect(incoming.body).not.toBeNull();expect((await start(incoming)).status).toBe(201);
 });
 it.each(['{','[]','null'])('refuses a nonempty invalid starter body %s',async raw=>{
  const a=await account('invalid-body');const base=request('/api/start',{method:'POST',token:a.token});
  const incoming=new Request(base.url,{method:'POST',headers:base.headers,body:raw});
  expect((await start(incoming)).status).toBe(400);
 });
 it('refuses malformed explicit starter destinations instead of ignoring them',async()=>{
  const a=await account('starter');
  const response=await start(request('/api/start',{method:'POST',token:a.token,json:{destination:{type:'personal',id:'unexpected'}}}));
  expect(response.status).toBe(400);
 });
 it('keeps an explicitly Personal starter personal even with a saved group default',async()=>{
  const a=await account('starter');const group=await createGroup(a.user.id,{handle:'starter_group',name:'Starter group'});
  await setAccountPreferences(a.user.id,{type:'group',id:group.id});
  const grouped=await start(request('/api/start',{method:'POST',token:a.token}));
  expect(grouped.status).toBe(201);expect(await owner((await grouped.json()).id)).toMatchObject({group_id:group.id});
  const personal=await start(request('/api/start',{method:'POST',token:a.token,json:{destination:{type:'personal'}}}));
  expect(personal.status).toBe(201);expect(await owner((await personal.json()).id)).toMatchObject({group_id:null,user_id:a.user.id});
 });
 it('applies the saved group to new documents and permits explicit personal publication',async()=>{
  const a=await account('owner');const group=await createGroup(a.user.id,{handle:'publishing',name:'Publishing'});
  await setAccountPreferences(a.user.id,{type:'group',id:group.id});
  const grouped=await create(a.token,{html:nativeHtml('<p id="intro">Group content</p>')});
  expect(grouped.status,JSON.stringify(grouped.body)).toBe(201);
  expect(await owner(grouped.body.id)).toMatchObject({user_id:null,group_id:group.id,creator_user_id:a.user.id});
  const personal=await create(a.token,{html:nativeHtml('<p id="intro">Personal content</p>'),destination:{type:'personal'}});
  expect(personal.status,JSON.stringify(personal.body)).toBe(201);
  expect(await owner(personal.body.id)).toMatchObject({user_id:a.user.id,group_id:null,creator_user_id:a.user.id});
 });
 it('uses parent ownership before the saved preference and refuses conflicting explicit ownership',async()=>{
  const a=await account('owner');const group=await createGroup(a.user.id,{handle:'publishing',name:'Publishing'});
  const folder=await create(a.token,{format:'folder',title:'Personal folder'});expect(folder.status).toBe(201);
  await setAccountPreferences(a.user.id,{type:'group',id:group.id});
  const child=await create(a.token,{html:nativeHtml('<p id="intro">Child</p>'),parent_id:folder.body.id});
  expect(child.status,JSON.stringify(child.body)).toBe(201);
  expect(await owner(child.body.id)).toMatchObject({user_id:a.user.id,group_id:null});
  const conflict=await create(a.token,{html:nativeHtml('<p id="intro">Wrong owner</p>'),parent_id:folder.body.id,destination:{type:'group',id:group.id}});
  expect(conflict.status).toBeGreaterThanOrEqual(400);expect(conflict.status).toBeLessThan(500);
 });
 it('publishes to a member’s saved group by explicit visibility and refuses private publication without an explicit group',async()=>{
  const a=await account('owner'),b=await account('member');const group=await createGroup(a.user.id,{handle:'publishing',name:'Publishing'});
  await admitGroupMember(a.user.id,group.id,b.user.id,'member');
  await setAccountPreferences(b.user.id,{type:'group',id:group.id});
  const page={html:nativeHtml('<p>Member publication</p>')};
  expect((await create(b.token,page)).status).toBe(403);
  const published=await create(b.token,{...page,visibility:'unlisted'});
  expect(published.status,JSON.stringify(published.body)).toBe(201);
  expect(await owner(published.body.id)).toMatchObject({user_id:null,group_id:group.id,creator_user_id:b.user.id});
  const destination={type:'group',id:group.id};
  expect((await create(b.token,{format:'folder',title:'No folder',destination})).status).toBe(403);
  expect((await create(b.token,{...page,destination,shares:[{email:a.user.email,role:'viewer'}]})).status).toBe(403);
  const child=await createGroup(a.user.id,{handle:'child_group',name:'Child',parent_id:group.id});
  expect((await create(b.token,{...page,destination:{type:'group',id:child.id}})).status).toBe(403);
  await removeGroupMember(a.user.id,group.id,b.user.id);
  expect((await create(b.token,{...page,visibility:'unlisted'})).status).toBe(403);
 });
 it('keeps pages out of the company root, for admins too, while shares with it still reach everyone',async()=>{
  const a=await account('company-owner'),b=await account('company-member');
  overrideConfig({}, {APP__DEPLOYMENT_MODE:'company',APP__DEPLOYMENT_OWNER_EMAIL:a.user.email!,AUTH__ALLOWED_EMAIL_PATTERNS:'*@example.com',AUTH__INVITE_ONLY:'false'});
  expect(await admitDeploymentIdentity({userId:a.user.id,email:a.user.email!,emailVerified:true})).toBe(true);
  const root=await createGroup(a.user.id,{handle:'company_root',name:'Company root'});
  await setupDeployment(a.user.id,root.id);
  expect(await admitDeploymentIdentity({userId:b.user.id,email:b.user.email!,emailVerified:true})).toBe(true);
  const destination={type:'group' as const,id:root.id};
  const page={html:nativeHtml('<p>Company publication</p>'),visibility:'unlisted'};
  const refused=async(token:string,json:Record<string,unknown>)=>{const r=await create(token,json);expect(r.status).toBe(403);expect(JSON.stringify(r.body)).toContain('top-level group holds no pages');};
  // The deployment default is the root: with no destination, admins and members alike are told to pick a group.
  await refused(a.token,page);
  await refused(b.token,page);
  await refused(a.token,{...page,destination});
  await refused(a.token,{format:'folder',title:'Reports',destination});
  await setAccountPreferences(b.user.id,destination);
  await refused(b.token,page);
  expect(await getGroupDetail(a.user.id,root.id)).toMatchObject({can_publish_pages:false});
  const subgroup=await createGroup(a.user.id,{handle:'nested_group',name:'Nested group',parent_id:root.id});
  await admitGroupMember(a.user.id,subgroup.id,b.user.id,'member');
  expect(await getGroupDetail(b.user.id,subgroup.id)).toMatchObject({can_publish_pages:true});
  const inGroup=await create(b.token,{...page,destination:{type:'group',id:subgroup.id}});
  expect(inGroup.status).toBe(201);
  const folder=await create(a.token,{format:'folder',title:'Reports',destination:{type:'group',id:subgroup.id}});
  expect(folder.status).toBe(201);
  const folderId=folder.body.id!;
  const adminPage=await create(a.token,{...page,parent_id:folderId});
  expect(adminPage.status).toBe(201);
  expect((await create(b.token,{...page,destination:{type:'personal'}})).status).toBe(201);
  await expect(transferArtifact(identityForUser(a.user.id,null),adminPage.body.id!,destination)).rejects.toThrow('top-level group holds no pages');
  expect(await owner(adminPage.body.id)).toMatchObject({group_id:subgroup.id});
  const moveFolder=(groupId:string)=>transfer(request(`/api/artifacts/${folderId}/transfer`,{method:'POST',token:a.token,json:{destination:{type:'group',id:groupId}}}),params(folderId));
  const denied=await moveFolder(root.id);
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({error:'transfer_refused',details:[expect.stringContaining('top-level group holds no pages')]});
  expect(await owner(folderId)).toMatchObject({user_id:null,group_id:subgroup.id,ancestor_ids:[]});
  expect(await owner(adminPage.body.id)).toMatchObject({user_id:null,group_id:subgroup.id,ancestor_ids:[folderId]});
  const sibling=await createGroup(a.user.id,{handle:'recipient_group',name:'Recipient group',parent_id:root.id});
  expect((await moveFolder(sibling.id)).status).toBe(200);
  expect(await owner(folderId)).toMatchObject({user_id:null,group_id:sibling.id,ancestor_ids:[]});
  expect(await owner(adminPage.body.id)).toMatchObject({user_id:null,group_id:sibling.id,ancestor_ids:[folderId]});
  const id=adminPage.body.id!;
  expect((await share(request(`/api/artifacts/${id}/group-shares/${root.id}`,{method:'PUT',token:a.token,json:{role:'viewer'}}),{params:Promise.resolve({id,groupId:root.id})})).status).toBe(200);
 });
 it('creates a follower under its leader\'s owner in a company deployment, never at the root default',async()=>{
  const a=await account('company-lead-owner'),b=await account('company-lead-member');
  overrideConfig({}, {APP__DEPLOYMENT_MODE:'company',APP__DEPLOYMENT_OWNER_EMAIL:a.user.email!,AUTH__ALLOWED_EMAIL_PATTERNS:'*@example.com',AUTH__INVITE_ONLY:'false'});
  expect(await admitDeploymentIdentity({userId:a.user.id,email:a.user.email!,emailVerified:true})).toBe(true);
  const root=await createGroup(a.user.id,{handle:'lead_root',name:'Company root'});
  await setupDeployment(a.user.id,root.id);
  expect(await admitDeploymentIdentity({userId:b.user.id,email:b.user.email!,emailVerified:true})).toBe(true);
  // A member's own page (as a shared chat is): its followers name only their leader, and are the member's too.
  const personal=await create(b.token,{html:nativeHtml('<p>Shared chat</p>'),visibility:'unlisted',destination:{type:'personal'}});
  expect(personal.status,JSON.stringify(personal.body)).toBe(201);
  const file=await create(b.token,{leader_id:personal.body.id,file:{filename:'notes.txt',contentType:'text/plain',base64:Buffer.from('hi').toString('base64')}});
  expect(file.status,JSON.stringify(file.body)).toBe(201);
  expect(await owner(file.body.id)).toMatchObject({user_id:b.user.id,group_id:null});
  const inner=await create(b.token,{leader_id:personal.body.id,html:nativeHtml('<p>Inline page</p>')});
  expect(inner.status,JSON.stringify(inner.body)).toBe(201);
  // A subgroup's page: its follower is the subgroup's.
  const subgroup=await createGroup(a.user.id,{handle:'lead_nested',name:'Nested group',parent_id:root.id});
  const grouped=await create(a.token,{html:nativeHtml('<p>Group page</p>'),visibility:'unlisted',destination:{type:'group',id:subgroup.id}});
  expect(grouped.status,JSON.stringify(grouped.body)).toBe(201);
  const groupFile=await create(a.token,{leader_id:grouped.body.id,file:{filename:'g.txt',contentType:'text/plain',base64:Buffer.from('g').toString('base64')}});
  expect(groupFile.status,JSON.stringify(groupFile.body)).toBe(201);
  expect(await owner(groupFile.body.id)).toMatchObject({group_id:subgroup.id});
 });
 it('publishes a follower page\'s own bundle files under its leader\'s owner in a company deployment',async()=>{
  const a=await account('company-bundle-owner'),b=await account('company-bundle-member');
  overrideConfig({}, {APP__DEPLOYMENT_MODE:'company',APP__DEPLOYMENT_OWNER_EMAIL:a.user.email!,AUTH__ALLOWED_EMAIL_PATTERNS:'*@example.com',AUTH__INVITE_ONLY:'false'});
  expect(await admitDeploymentIdentity({userId:a.user.id,email:a.user.email!,emailVerified:true})).toBe(true);
  const root=await createGroup(a.user.id,{handle:'bundle_root',name:'Company root'});
  await setupDeployment(a.user.id,root.id);
  expect(await admitDeploymentIdentity({userId:b.user.id,email:b.user.email!,emailVerified:true})).toBe(true);
  // A shared chat: the member's own page leads; an inline page it showed follows it and carries its CSV.
  const lead=await create(b.token,{html:nativeHtml('<p>Shared chat</p>'),visibility:'unlisted',destination:{type:'personal'}});
  expect(lead.status,JSON.stringify(lead.body)).toBe(201);
  const html=`<!doctype html><html><head><link rel="af-dataset" data-af-name="sales" href="./sales.csv"></head><body><p>Sales</p></body></html>`;
  const inline=await create(b.token,{leader_id:lead.body.id,html,publicationBundle:{entryPath:'sales.html',files:[{path:'sales.csv',contentType:'text/csv',base64:Buffer.from('q,s\nQ1,1\n').toString('base64')}]}},{'Idempotency-Key':'company_bundle_follower_key_0001'});
  expect(inline.status,JSON.stringify(inline.body)).toBe(201);
  expect(await owner(inline.body.id)).toMatchObject({user_id:b.user.id,group_id:null});
 });
 it('requires root Admin authority to widen a page group share and allows removing legacy shares',async()=>{
  const admin=await account('share-admin'),member=await account('share-member');
  const root=await createGroup(admin.user.id,{handle:'share_root',name:'Share root'});
  const ordinary=await createGroup(admin.user.id,{handle:'share_ordinary',name:'Ordinary group'});
  const nested=await createGroup(admin.user.id,{handle:'share_nested',name:'Nested group',parent_id:root.id});
  for(const group of [root,ordinary,nested])await admitGroupMember(admin.user.id,group.id,member.user.id,'member');
  const page={html:nativeHtml('<p>Report</p>'),visibility:'private',destination:{type:'personal'}};
  const legacy=await create(member.token,page),personal=await create(member.token,page),adminPage=await create(admin.token,page);
  for(const created of [legacy,personal,adminPage])expect(created.status).toBe(201);
  const groupShare=(token:string,id:string,groupId:string,role?:'viewer'|'commenter'|'editor')=>{
   const url=`/api/artifacts/${id}/group-shares/${groupId}`,context={params:Promise.resolve({id,groupId})};
   return role?share(request(url,{method:'PUT',token,json:{role}}),context):unshare(request(url,{method:'DELETE',token}),context);
  };
  expect((await groupShare(member.token,legacy.body.id!,root.id,'commenter')).status).toBe(200);
  overrideConfig({}, {APP__DEPLOYMENT_MODE:'company',APP__DEPLOYMENT_OWNER_EMAIL:admin.user.email!,AUTH__INVITE_ONLY:'false'});
  expect(await admitDeploymentIdentity({userId:admin.user.id,email:admin.user.email!,emailVerified:true})).toBe(true);
  await setupDeployment(admin.user.id,root.id);
  expect(await admitDeploymentIdentity({userId:member.user.id,email:member.user.email!,emailVerified:true})).toBe(true);
  const db=await getDb();
  await db.query("UPDATE deployment_state SET default_group_id=$1 WHERE id='company'",[nested.id]);

  for(const role of ['viewer','commenter','editor'] as const){
   const denied=await groupShare(member.token,personal.body.id!,root.id,role);
   expect(denied.status).toBe(403);
   expect(await denied.json()).toEqual({error:'share_refused'});
  }
  expect((await db.query('SELECT role FROM artifact_group_shares WHERE artifact_id=$1',[personal.body.id])).rows).toEqual([]);
  expect((await groupShare(member.token,legacy.body.id!,root.id,'editor')).status).toBe(403);
  expect((await groupShare(member.token,legacy.body.id!,root.id,'commenter')).status).toBe(200);
  expect((await groupShare(member.token,legacy.body.id!,root.id,'viewer')).status).toBe(200);
  expect((await groupShare(member.token,legacy.body.id!,root.id)).status).toBe(200);
  expect((await groupShare(member.token,personal.body.id!,ordinary.id,'viewer')).status).toBe(200);
  expect((await groupShare(member.token,personal.body.id!,nested.id,'viewer')).status).toBe(200);
  expect((await groupShare(admin.token,adminPage.body.id!,root.id,'viewer')).status).toBe(200);
 });
 it('keeps comments, edits and dataset rows on existing root pages governed by their grants',async()=>{
  const admin=await account('interactive-admin'),member=await account('interactive-member');
  const root=await createGroup(admin.user.id,{handle:'interactive_root',name:'Interactive root'});
  const destination={type:'group',id:root.id};
  await admitGroupMember(admin.user.id,root.id,member.user.id,'member');
  const data=await create(admin.token,{dataset:[{note:'seed'}],access:'readwrite',visibility:'private',destination});
  expect(data.status).toBe(201);
  const source=(note:string)=>nativeHtml(`<link rel="af-dataset" data-af-name="notes" href="ref:${data.body.id}"><p data-af-id="intro">${note}</p>`);
  const page=(role?:'commenter'|'editor')=>create(admin.token,{html:source('Report'),visibility:'private',destination,
   ...(role?{shares:[{email:member.user.email,role}]}:{})});
  const viewer=await page(),commenter=await page('commenter'),editor=await page('editor');
  for(const created of [viewer,commenter,editor])expect(created.status,JSON.stringify(created.body)).toBe(201);

  overrideConfig({}, {APP__DEPLOYMENT_MODE:'company',APP__DEPLOYMENT_OWNER_EMAIL:admin.user.email!,AUTH__INVITE_ONLY:'false'});
  expect(await admitDeploymentIdentity({userId:admin.user.id,email:admin.user.email!,emailVerified:true})).toBe(true);
  await setupDeployment(admin.user.id,root.id);
  expect(await admitDeploymentIdentity({userId:member.user.id,email:member.user.email!,emailVerified:true})).toBe(true);

  const say=(doc:typeof viewer.body)=>comment(request(`/api/artifacts/${doc.id}/annotations`,{
   method:'POST',token:member.token,json:{anchor:nativeAnchor('intro',doc.version!),body:'A note'},
  }),params(doc.id!));
  expect((await say(viewer.body)).status).toBe(404);
  expect((await say(commenter.body)).status).toBe(201);
  const replace=(doc:typeof viewer.body)=>edit(request(`/api/artifacts/${doc.id}`,{
   method:'PUT',token:member.token,json:{html:source('Updated'),expectedVersion:doc.version,expectedState:doc.state},
  }),params(doc.id!));
  expect((await replace(commenter.body)).status).toBe(404);
  const edited=await replace(editor.body);
  expect(edited.status,await edited.clone().text()).toBe(200);
  const shareUrl=`/api/artifacts/${editor.body.id}/group-shares/${root.id}`;
  expect((await share(request(shareUrl,{method:'PUT',token:member.token,json:{role:'editor'}}),
   {params:Promise.resolve({id:editor.body.id!,groupId:root.id})})).status).toBe(404);

  const write=(sql:string)=>pageSql(request(`/api/artifacts/${viewer.body.id}/sql`,{
   method:'POST',token:member.token,json:{sql,revision:String(viewer.body.version)},
  }),params(viewer.body.id!));
  const insert="insert into notes (note) values ('allowed')";
  const denied=await write(insert);
  expect(denied.status,await denied.clone().text()).toBe(403);
  await setDatasetPolicy(identityForUser(admin.user.id),data.body.id!,{version:3,tables:[{
   table:{schema:'public',name:'rows'},insert_permissions:[{role:'viewer',permission:{columns:['note'],check:{note:{_eq:'allowed'}}}}],
  }]},0);
  const saved=await write(insert);
  expect(saved.status,await saved.clone().text()).toBe(200);
  expect((await write("insert into notes (note) values ('blocked')")).status).toBe(403);
  const rows=await loadDatasetRows((await getArtifactById(data.body.id!))!);
  expect(rows.map(row=>row.note).sort()).toEqual(['allowed','seed']);
 });
 it('allows a direct member to create within its group folder',async()=>{
  const a=await account('folder-admin'),b=await account('folder-member');
  const group=await createGroup(a.user.id,{handle:'member_folders',name:'Member folders'});
  await admitGroupMember(a.user.id,group.id,b.user.id,'member');
  const folder=await create(a.token,{format:'folder',title:'Reports',visibility:'private',destination:{type:'group',id:group.id}});
  expect(folder.status,JSON.stringify(folder.body)).toBe(201);
  const child=await create(b.token,{html:nativeHtml('<p>Count: 7</p>'),visibility:'private',destination:{type:'group',id:group.id},parent_id:folder.body.id});
  expect(child.status,JSON.stringify(child.body)).toBe(201);
  expect(await owner(child.body.id)).toMatchObject({user_id:null,group_id:group.id,creator_user_id:b.user.id});
  const db=await getDb();
  expect((await db.query('SELECT ancestor_ids FROM artifacts WHERE id=$1',[child.body.id])).rows[0].ancestor_ids).toEqual([folder.body.id]);
 });
});
