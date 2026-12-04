/**
 * A page's text files (CSS, JS) by revision: a current page addresses every file by revision alone, serves text its own
 * publish stored as stored (the receipt's `page`), kept a year; a page that reuses another page's text, or a fork, stores
 * its own copies; text stored for another page's address (published before receipts recorded it) is served pointed at
 * this page, still by revision alone. An archived version and a capture still pin. One statement admits each file.
 */
import {describe,expect,it} from 'vitest';
import {params as routeParams,request,useAppHarness,mintAccountToken} from '@/__tests__/harness';
import {setArtifact} from '@/__tests__/rows';
import {POST} from '@/app/api/artifacts/route';
import {GET as head,PUT} from '@/app/api/artifacts/[id]/route';
import {ANONYMOUS_ACTOR,identityForUser,type AccessActor} from '@/lib/accounts';
import {readdressPublicationLinks,serveBundleAsset} from '@/lib/html-publication-bundle';
import {mintExportKey} from '@/lib/export';
import {getDb,measureQueries} from '@/lib/platform';
const harness=useAppHarness();
const YEAR='private, max-age=31536000, immutable';
const file=(path:string,source:string,contentType:string)=>({path,contentType,base64:Buffer.from(source).toString('base64')});
const HTML='<link rel="stylesheet" href="./main.css"><script type="module" src="./main.js"></script><h1>One</h1>';
const files=(chart='export const draw=()=>1;')=>[file('main.js','import {draw} from "./chart.js";draw();','text/javascript'),file('chart.js',chart,'text/javascript'),file('main.css','body{background:url(./logo.svg)}','text/css'),file('logo.svg','<svg xmlns="http://www.w3.org/2000/svg"/>','image/svg+xml')];
interface Receipt {path:string;id:string;revision:string;page?:string}
interface Saved {id:string;dependencyReceipts:Receipt[]}
const by=(saved:Saved,path:string)=>saved.dependencyReceipts.find(entry=>entry.path===path)!;
const mappingsOf=(saved:Saved)=>Object.fromEntries(saved.dependencyReceipts.map(({path,page:_page,...entry})=>[path,entry]));
let keys=0;const key=()=>`revision_text_key_${String(++keys).padStart(6,'0')}`;
async function publish(token:string,body:Record<string,unknown>={}):Promise<Saved>{
 const response=await POST(request('/api/artifacts',{method:'POST',token,headers:{'Idempotency-Key':key()},json:{visibility:'unlisted',html:HTML,...body,publicationBundle:{entryPath:'index.html',files:files(),...(body.publicationBundle as object??{})}}}));
 const saved=await response.json();expect(response.status,JSON.stringify(saved)).toBe(201);return saved;
}
async function save(token:string,id:string,bundle:Record<string,unknown>,html=HTML):Promise<Saved>{
 const current=await (await head(request('/api/artifacts/'+id,{token}),routeParams(id))).json();
 const response=await PUT(request('/api/artifacts/'+id,{method:'PUT',token,headers:{'Idempotency-Key':key()},json:{html,expectedVersion:current.version,expectedState:current.state,publicationBundle:{entryPath:'index.html',files:files(),...bundle}}}),routeParams(id));
 const saved=await response.json();expect(response.status,JSON.stringify(saved)).toBe(200);return saved;
}
const serve=(actor:AccessActor,page:string,receipt:Receipt,query='',headers:Record<string,string>={})=>serveBundleAsset(new Request(`https://app.test/a/${page}/assets?dependency=${receipt.id}&revision=${receipt.revision}${query}`,{headers}),actor,page,receipt.id);
async function rawHtml(token:string,id:string){const {GET}=await import('@/app/a/[id]/raw/route');return (await GET(request(`/a/${id}/raw`,{token}),routeParams(id))).text();}
const doorLinks=(text:string)=>[...text.matchAll(/\/a\/([A-Za-z0-9]+)\/assets\?([^"'`)\s]*)/g)].map(match=>({page:match[1],query:match[2]!.replaceAll('&amp;','&')}));
async function owner(name:string){const token=await mintAccountToken(name);return {token:token.token,actor:identityForUser(token.userId,token.id)};}

describe('a current page addresses its files by revision alone',()=>{
 it('serves text its own publish stored as stored, kept a year, and names no version anywhere',async()=>{
  const me=await owner('revision_text_own');
  const page=await publish(me.token);
  for(const receipt of page.dependencyReceipts)expect(receipt.page,receipt.path).toBe(page.id);
  const links=doorLinks(await rawHtml(me.token,page.id));
  expect(links.length).toBeGreaterThan(3);
  for(const link of links){expect(link.page).toBe(page.id);expect(link.query).not.toContain('version=');}
  const main=await serve(me.actor,page.id,by(page,'main.js'));
  expect(main?.status).toBe(200);expect(main!.headers.get('cache-control')).toBe(YEAR);
  const text=await main!.text();
  expect(text).toBe(`import {draw} from "/a/${page.id}/assets?dependency=${by(page,'chart.js').id}&revision=1";draw();`);
  // What `page` claims: pointing the stored text at its page changes nothing.
  expect(readdressPublicationLinks(text,page.id,'text/javascript')).toBe(text);
  const held=await serve(me.actor,page.id,by(page,'main.js'),'',{'If-None-Match':main!.headers.get('etag')!});
  expect(held?.status).toBe(304);expect(held!.headers.get('cache-control')).toBe(YEAR);
 });

 it('keeps an unchanged file\'s address across a save, and gives a changed import\'s importers new revisions',async()=>{
  const me=await owner('revision_text_save');
  const page=await publish(me.token);
  const kept=await save(me.token,page.id,{mappings:mappingsOf(page)},HTML.replace('One','Two'));
  expect(kept.dependencyReceipts).toEqual(page.dependencyReceipts);
  const changed=await save(me.token,page.id,{files:files('export const draw=()=>2;'),mappings:mappingsOf(kept)});
  expect(Object.fromEntries(changed.dependencyReceipts.map(entry=>[entry.path,entry.revision]))).toEqual({'main.js':'2','chart.js':'2','main.css':'1','logo.svg':'1'});
  expect(by(changed,'main.js').id).toBe(by(page,'main.js').id);
  expect(doorLinks(await rawHtml(me.token,page.id)).map(link=>link.query)).toContain(`dependency=${by(page,'main.js').id}&revision=2`);
  expect(await (await serve(me.actor,page.id,by(changed,'main.js')))!.text()).toContain(`dependency=${by(page,'chart.js').id}&revision=2"`);
  // The old revision belongs to the archived version: refused at the current page, served pinned to its version.
  expect(await serve(me.actor,page.id,by(page,'main.js'))).toBeNull();
  const archived=await serve(me.actor,page.id,by(page,'main.js'),'&version=1');
  expect(archived?.status).toBe(200);expect(archived!.headers.get('cache-control')).toBe('private, no-cache');
  expect(await archived!.text()).toContain(`dependency=${by(page,'chart.js').id}&revision=1&version=1"`);
 });

 it('pins a capture\'s text to its version and key, and keeps nothing',async()=>{
  const me=await owner('revision_text_capture');
  const page=await publish(me.token,{visibility:'private'});
  const capture=mintExportKey(page.id);
  const response=await serveBundleAsset(new Request(`https://app.test/a/${page.id}/assets?dependency=${by(page,'main.js').id}&revision=1&version=1&key=${encodeURIComponent(capture)}`),ANONYMOUS_ACTOR,page.id,by(page,'main.js').id,capture);
  expect(response?.status).toBe(200);expect(response!.headers.get('cache-control')).toBe('no-store');expect(response!.headers.get('etag')).toBeNull();
  expect(await response!.text()).toContain(`&version=1&key=`);
 });
});

describe('text stored for another page',()=>{
 it('is stored again when a page reuses another page\'s text files, leaving the other page as it was',async()=>{
  const me=await owner('revision_text_reuse');
  const first=await publish(me.token);
  const second=await publish(me.token,{publicationBundle:{mappings:mappingsOf(first)}});
  for(const path of ['main.js','chart.js','main.css']){expect(by(second,path).id,path).not.toBe(by(first,path).id);expect(by(second,path).page).toBe(second.id);}
  // A file whose bytes name no page is stored again too: one stored file serves one page (lib/artifacts follows, rule 6).
  expect(by(second,'logo.svg').id).not.toBe(by(first,'logo.svg').id);expect(by(second,'logo.svg').page).toBe(second.id);
  const text=await (await serve(me.actor,second.id,by(second,'main.js')))!.text();
  expect(doorLinks(text).map(link=>link.page)).toEqual([second.id]);
  // The first page keeps its files and republishes them unchanged.
  const again=await save(me.token,first.id,{mappings:mappingsOf(first)});
  expect(again.dependencyReceipts).toEqual(first.dependencyReceipts);
  expect(doorLinks(await (await serve(me.actor,first.id,by(first,'main.js')))!.text()).map(link=>link.page)).toEqual([first.id]);
 });

 it('is stored again for a fork, whose page and files name only the fork',async()=>{
  const me=await owner('revision_text_fork');
  const source=await publish(me.token);
  const {POST:fork}=await import('@/app/api/artifacts/[id]/fork/route');
  const forked=await fork(request(`/api/artifacts/${source.id}/fork`,{method:'POST',token:me.token,json:{}}),routeParams(source.id));
  const copy=await forked.json() as {id:string};expect(forked.status,JSON.stringify(copy)).toBe(201);
  const links=doorLinks(await rawHtml(me.token,copy.id));
  expect(links.length).toBeGreaterThan(3);expect(new Set(links.map(link=>link.page))).toEqual(new Set([copy.id]));
  const db=await harness.db();
  const receipts=(await db.query<{meta:{htmlPublicationDependencies:Receipt[]}}>('SELECT meta FROM artifacts WHERE id=$1',[copy.id])).rows[0]!.meta.htmlPublicationDependencies;
  const forkFile=(path:string)=>receipts.find(entry=>entry.path===path)!;
  expect(forkFile('main.js').id).not.toBe(by(source,'main.js').id);expect(forkFile('main.js').page).toBe(copy.id);
  // Every file is the fork's own (lib/artifacts follows, rule 6): the image too, a new row naming the same stored bytes.
  expect(forkFile('logo.svg').id).not.toBe(by(source,'logo.svg').id);expect(forkFile('logo.svg').page).toBe(copy.id);
  const objectKey=async(id:string)=>(await db.query<{meta:{objectKey:string}}>('SELECT meta FROM artifacts WHERE id=$1',[id])).rows[0]!.meta.objectKey;
  expect(await objectKey(forkFile('logo.svg').id)).toBe(await objectKey(by(source,'logo.svg').id));
  const main=await serve(me.actor,copy.id,forkFile('main.js'));
  expect(main!.headers.get('cache-control')).toBe(YEAR);
  expect(await main!.text()).toBe(`import {draw} from "/a/${copy.id}/assets?dependency=${forkFile('chart.js').id}&revision=1";draw();`);
  expect((await serve(me.actor,copy.id,forkFile('logo.svg')))?.status).toBe(200);
  expect(doorLinks(await (await serve(me.actor,source.id,by(source,'main.js')))!.text()).map(link=>link.page)).toEqual([source.id]);
 });

 it('is served pointed at this page by revision alone, kept a year under a tag a save does not move',async()=>{
  const me=await owner('revision_text_legacy');
  const other=await publish(me.token),page=await publish(me.token);
  // A page whose receipts record another page's text and no `page`, as publish wrote before receipts recorded it.
  const db=await getDb();
  await setArtifact(db,page.id,{meta:JSON.stringify({htmlPublicationDependencies:other.dependencyReceipts.map(({page:_page,...entry})=>entry)})});
  const legacy={...by(other,'main.js'),page:undefined};
  const first=await serve(me.actor,page.id,legacy);
  expect(first!.headers.get('cache-control')).toBe(YEAR);
  expect(await first!.text()).toBe(`import {draw} from "/a/${page.id}/assets?dependency=${by(other,'chart.js').id}&revision=1";draw();`);
  await setArtifact(db,page.id,{version:{sql:'version + 1'}});
  const held=await serve(me.actor,page.id,legacy,'',{'If-None-Match':first!.headers.get('etag')!});
  expect(held?.status).toBe(304);expect(held!.headers.get('cache-control')).toBe(YEAR);
 });
});

describe('one statement admits a page file',()=>{
 it('reads the page, the file and the reader\'s facts once, for every reader, and refuses as before',async()=>{
  const me=await owner('revision_text_counts');
  const reader=await owner('revision_text_reader'),stranger=await owner('revision_text_stranger');
  const email=(await (await getDb()).query<{email:string}>('SELECT email FROM users WHERE id=$1',[reader.actor.userId])).rows[0]!.email;
  for(const visibility of ['unlisted','private'] as const){
   const page=await publish(me.token,{visibility,shares:[{email,role:'viewer'}]});
   for(const [name,actor,admitted] of [['owner',me.actor,true],['shared',reader.actor,true],['stranger',stranger.actor,visibility==='unlisted'],['anonymous',ANONYMOUS_ACTOR,visibility==='unlisted']] as const){
    const {value,stats}=await measureQueries(()=>serve(actor,page.id,by(page,'main.js')));
    expect(value?.status??404,`${visibility} ${name}`).toBe(admitted?200:404);
    expect(stats.count,`${visibility} ${name}`).toBe(1);
   }
  }
 });
});
