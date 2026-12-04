/** A published page's own files (`/a/<id>/assets?dependency=`): the reader's browser keeps pinned bytes, and one check stays cheap. */
import {beforeEach,expect,it} from 'vitest';
import {useAppHarness,request,testPagesSite} from '@/__tests__/harness';
import {setVisibility} from '@/__tests__/artifact-fixtures';
import {overrideConfig} from '@/lib/platform/config';
import {mintToken} from '@/lib/accounts';
import {createUser,setUsername} from '@/lib/accounts/testing';
import {mintExportKey} from '@/lib/export';
import {pagesOriginFor} from '@/lib/http';
import {getDb,measureQueries} from '@/lib/platform';
import {setArtifact} from '@/__tests__/rows';
import {POST as publish} from '@/app/api/artifacts/route';
import {createAppServer} from '../app';
useAppHarness();
const IMMUTABLE='private, max-age=31536000, immutable';
const REVALIDATE='private, no-cache';
const site=testPagesSite('pages.example.test','https://app.example.test');
const app=()=>createAppServer({indexHtml:async()=>'<html><body>APP</body></html>',pagesSite:site});
beforeEach(()=>overrideConfig({userPagesHost:'u.example.test',publicBaseUrl:'https://app.example.test'}));
const file=(path:string,source:string,contentType:string)=>({path,contentType,base64:Buffer.from(source).toString('base64')});

async function published(handle='alice'){
 const user=await createUser({email:`mxmx_test_assets_${Math.random()}@example.com`});const token=await mintToken('assets-test',user.id);await setUsername(user.id,handle);
 const res=await publish(request('/api/artifacts',{method:'POST',token:token.token,headers:{'Idempotency-Key':`assets_${Math.random().toString(36).slice(2)}`},json:{visibility:'public',title:'Assets',
  html:'<link rel="stylesheet" href="./main.css"><img src="./logo.svg">',
  publicationBundle:{entryPath:'index.html',files:[file('main.css','body{background:url(./logo.svg)}','text/css'),file('logo.svg','<svg xmlns="http://www.w3.org/2000/svg"/>','image/svg+xml')]}}}));
 const saved=await res.json() as {id:string;version:number;dependencyReceipts:{path:string;id:string;revision:string}[]};expect(res.status,JSON.stringify(saved)).toBe(201);
 const receipt=(path:string)=>saved.dependencyReceipts.find(entry=>entry.path===path)!;
 const address=(path:string,pin=true)=>`/a/${saved.id}/assets?dependency=${receipt(path).id}&revision=${receipt(path).revision}${pin?`&version=${saved.version}`:''}`;
 return {user,saved,receipt,address,hosts:{publishing:`https://${handle.replaceAll('_','-')}.u.example.test`,app:pagesOriginFor(saved.id,site)}};
}

it('answers pinned bytes with the immutable rule on the publishing host and the app, and a 304 with the same rule',async()=>{
 const {address,hosts}=await published(),server=app();
 for(const [name,host] of Object.entries(hosts)){
  const pinned=await server.request(host+address('logo.svg'));expect(pinned.status,name).toBe(200);
  expect(pinned.headers.get('cache-control'),name).toBe(IMMUTABLE);const etag=pinned.headers.get('etag');expect(etag,name).toBeTruthy();
  expect(await pinned.text(),name).toContain('<svg');
  const held=await server.request(host+address('logo.svg'),{headers:{'if-none-match':etag!}});expect(held.status,name).toBe(304);
  expect(held.headers.get('cache-control'),name).toBe(IMMUTABLE);
  // The address a current page names it by (its revision alone) is the same immutable bytes.
  const unpinned=await server.request(host+address('logo.svg',false));expect(unpinned.status,name).toBe(200);expect(unpinned.headers.get('cache-control'),name).toBe(IMMUTABLE);
  const stylesheet=await server.request(host+address('main.css'));expect(stylesheet.status,name).toBe(200);expect(stylesheet.headers.get('cache-control'),name).toBe(REVALIDATE);
  expect(await stylesheet.text(),name).toContain('/assets?dependency=');
  const tag=stylesheet.headers.get('etag')!;const revalidated=await server.request(host+address('main.css'),{headers:{'if-none-match':tag}});
  expect(revalidated.status,name).toBe(304);expect(revalidated.headers.get('cache-control'),name).toBe(REVALIDATE);
 }
});

it('never caches a capture-key answer',async()=>{
 const {saved,address,hosts}=await published(),server=app();
 const keyed=await server.request(hosts.app+address('logo.svg')+'&key='+encodeURIComponent(mintExportKey(saved.id)));
 expect(keyed.status).toBe(200);expect(keyed.headers.get('cache-control')).toBe('no-store');expect(keyed.headers.has('etag')).toBe(false);
});

it('stops serving the same address to a guest once the page turns private',async()=>{
 const {saved,address,hosts}=await published(),server=app();
 for(const host of Object.values(hosts))expect((await server.request(host+address('logo.svg'))).status).toBe(200);
 await setVisibility(saved.id,'private');
 for(const host of Object.values(hosts))expect((await server.request(host+address('logo.svg'))).status,host).toBe(404);
});

/** The statements one warm request issues, on any host. */
async function cost(server:ReturnType<typeof app>,url:string){
 expect((await server.request(url)).status,url).toBe(200);
 const {value,stats}=await measureQueries(async()=>server.request(url));
 expect(value.status,url).toBe(200);return stats.count;
}

it('checks a page file in ONE statement on every publishing host, as on the pages host',async()=>{
 const {user,saved,address,hosts}=await published(),server=app(),db=await getDb();
 // The account's host, a page at its root.
 expect(await cost(server,hosts.publishing+address('logo.svg'))).toBe(1);
 expect(await cost(server,hosts.publishing+address('logo.svg',false))).toBe(1);
 expect(await cost(server,hosts.app+address('logo.svg'))).toBe(1);
 // A page two public folders deep, on the account's host and on a named site mounted at the outer folder.
 await db.query("INSERT INTO artifacts(id,user_id,format,title,visibility) VALUES ('fold001',$1,'folder','Outer','public'),('fold002',$1,'folder','Inner','public')",[user.id]);
 await setArtifact(db,'fold002',{ancestor_ids:['fold001']});await setArtifact(db,saved.id,{ancestor_ids:['fold001','fold002']});
 expect(await cost(server,hosts.publishing+address('logo.svg'))).toBe(1);
 await db.query("INSERT INTO user_site_roots(user_id,subdomain_label,folder_id) VALUES ($1,'notes','fold001')",[user.id]);
 expect(await cost(server,'https://alice--notes.u.example.test'+address('logo.svg'))).toBe(1);
 // A group's host.
 await db.query("INSERT INTO groups(id,handle,name,description,created_by) VALUES('grp_file','file_team','Team','',$1)",[user.id]);
 await setArtifact(db,saved.id,{group_id:'grp_file',ancestor_ids:[]});
 expect(await cost(server,'https://file-team.u.example.test'+address('logo.svg'))).toBe(1);
});

it('serves a page file only on the site of the page\'s true current owner, under public folders',async()=>{
 const {user,saved,receipt,address,hosts}=await published(),server=app(),db=await getDb();
 const status=async(host:string,path=address('logo.svg'),init?:RequestInit)=>(await server.request(host+path,init)).status;
 const notes='https://alice--notes.u.example.test',root=hosts.publishing;
 expect(await status(root)).toBe(200);
 // The door's own shape: GET alone, no export key, one dependency, a receipt at its revision.
 expect(await status(root,address('logo.svg'),{method:'HEAD'})).toBe(404);
 expect(await status(root,address('logo.svg')+'&key=x')).toBe(404);
 expect(await status(root,address('logo.svg').replace(/revision=\d+/,'revision=9'))).toBe(404);
 expect(await status(root,`/a/${saved.id}/assets?dependency=${receipt('logo.svg').id}&dependency=${receipt('main.css').id}`)).toBe(404);
 expect(await status(root,`/a/${saved.id}/assets?dependency=${saved.id}&revision=1`)).toBe(404);
 // Another owner's host, and a host nobody holds.
 const bob=await published('bob');
 expect(await status(bob.hosts.publishing,bob.address('logo.svg'))).toBe(200);
 expect(await status(root,bob.address('logo.svg'))).toBe(404);
 expect(await status(bob.hosts.publishing)).toBe(404);
 expect(await status('https://nobody.u.example.test')).toBe(404);
 // A named site that does not exist, then one mounted at a folder: only pages within it, while it is public.
 expect(await status(notes)).toBe(404);
 await db.query("INSERT INTO artifacts(id,user_id,format,title,visibility) VALUES ('fold001',$1,'folder','Notes','public'),('fold002',$1,'folder','Inner','public')",[user.id]);
 await db.query("INSERT INTO user_site_roots(user_id,subdomain_label,folder_id) VALUES ($1,'notes','fold001')",[user.id]);
 expect(await status(notes)).toBe(404);
 await setArtifact(db,'fold002',{ancestor_ids:['fold001']});await setArtifact(db,saved.id,{ancestor_ids:['fold001','fold002']});
 expect(await status(notes)).toBe(200);expect(await status(root)).toBe(200);
 for(const [folder,set] of [['fold002',{visibility:'private'}],['fold002',{visibility:'unlisted'}],['fold002',{user_id:bob.user.id}],['fold002',{deleted_at:{sql:'now()'}}],['fold002',{ancestor_ids:[]}],
  ['fold001',{visibility:'private'}]] as const){
  const before=(await db.query<Record<string,unknown>>(`SELECT ${Object.keys(set).join(',')} FROM artifacts WHERE id=$1`,[folder])).rows[0]!;
  await setArtifact(db,folder,set);
  expect(await status(root),JSON.stringify([folder,set])).toBe(404);expect(await status(notes),JSON.stringify([folder,set])).toBe(404);
  await setArtifact(db,folder,before);
  expect(await status(root)).toBe(200);
 }
 // The account's own host mapped to a folder that is no longer public serves nothing, even outside it.
 await setArtifact(db,saved.id,{ancestor_ids:[]});expect(await status(notes)).toBe(404);
 await db.query("INSERT INTO user_site_roots(user_id,subdomain_label,folder_id) VALUES ($1,'','fold002')",[user.id]);
 expect(await status(root)).toBe(404);
 await setArtifact(db,saved.id,{ancestor_ids:['fold001','fold002']});expect(await status(root)).toBe(200);
 await setArtifact(db,'fold002',{visibility:'unlisted'});expect(await status(root)).toBe(404);
 await db.query("UPDATE user_site_roots SET folder_id=NULL WHERE user_id=$1 AND subdomain_label=''",[user.id]);await setArtifact(db,'fold002',{visibility:'public'});
 await setArtifact(db,saved.id,{ancestor_ids:[]});expect(await status(root)).toBe(200);
 // The page itself: eligible and live.
 for(const set of [{visibility:'private'},{format:'folder'},{deleted_at:{sql:'now()'}},{user_id:bob.user.id}]){
  const before=(await db.query<Record<string,unknown>>(`SELECT ${Object.keys(set).join(',')} FROM artifacts WHERE id=$1`,[saved.id])).rows[0]!;
  await setArtifact(db,saved.id,set);expect(await status(root),JSON.stringify(set)).toBe(404);await setArtifact(db,saved.id,before);
 }
 expect(await status(root)).toBe(200);expect(await status(root,address('logo.svg').replace('/a/','/a/x'))).toBe(404);
});

it('follows a renamed or reclaimed handle and a group page to its live owner\'s host',async()=>{
 const {user,saved,address,hosts}=await published(),server=app(),db=await getDb();
 const status=async(host:string)=>(await server.request(host+address('logo.svg'))).status;
 await setUsername(user.id,'renamed');
 expect(await status(hosts.publishing)).toBe(404);expect(await status('https://renamed.u.example.test')).toBe(200);
 await published('alice');expect(await status(hosts.publishing)).toBe(404);
 await setUsername(user.id,'alice_old');expect(await status('https://renamed.u.example.test')).toBe(404);
 // A merged account's handle serves nothing.
 const merged=await published('merged');await db.query('UPDATE users SET merged_into_user_id=$1 WHERE id=$2',[user.id,merged.user.id]);
 expect((await server.request(merged.hosts.publishing+merged.address('logo.svg'))).status).toBe(404);
 // A group's page: its group's host alone, never a named site of it, nor while the group is deleted or its handle ambiguous.
 await db.query("INSERT INTO groups(id,handle,name,description,created_by) VALUES('grp_file','file_team','Team','',$1)",[user.id]);
 await setArtifact(db,saved.id,{group_id:'grp_file'});
 const team='https://file-team.u.example.test';
 expect(await status(team)).toBe(200);expect(await status('https://alice-old.u.example.test')).toBe(404);
 expect(await status('https://file-team--notes.u.example.test')).toBe(404);
 await db.query("UPDATE groups SET deleted_at=now() WHERE id='grp_file'");expect(await status(team)).toBe(404);
 await db.query("UPDATE groups SET deleted_at=NULL WHERE id='grp_file'");expect(await status(team)).toBe(200);
 const twin=await createUser({email:`mxmx_test_assets_twin_${Math.random()}@example.com`});await setUsername(twin.id,'file_team');
 expect(await status(team)).toBe(404);
});

it('refuses a file the page\'s owner no longer reads, and a trashed one',async()=>{
 const {receipt,address,hosts}=await published(),server=app(),db=await getDb();
 const status=async(host:string)=>(await server.request(host+address('logo.svg'))).status;
 const stranger=await createUser({email:`mxmx_test_assets_stranger_${Math.random()}@example.com`});
 const file=receipt('logo.svg').id;
 // While it follows the page (lib/artifact-access leader) its own owner and visibility decide nothing.
 await setArtifact(db,file,{user_id:stranger.id,creator_user_id:stranger.id,visibility:'private'});
 for(const host of Object.values(hosts))expect(await status(host),host).toBe(200);
 // Once it stops following, they do: a stranger's private file is not the page owner's to serve.
 await setArtifact(db,file,{leader_id:null});
 for(const host of Object.values(hosts))expect(await status(host),host).toBe(404);
 await setArtifact(db,file,{visibility:'public'});
 for(const host of Object.values(hosts))expect(await status(host),host).toBe(200);
 await setArtifact(db,file,{deleted_at:{sql:'now()'}});
 for(const host of Object.values(hosts))expect(await status(host),host).toBe(404);
});
