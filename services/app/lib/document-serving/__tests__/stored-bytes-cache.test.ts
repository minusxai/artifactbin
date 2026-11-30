/**
 * The raw door's cache rules for stored bytes and the pages that embed them: a file, image or PDF at `?v=<its version>`
 * is kept a year and any other `v` only briefly; a page's validator and its shared render move when a file it embeds
 * is replaced under the same id.
 */
import {describe,expect,it} from 'vitest';
import {useAppHarness,request,mintAccountToken,testPagesSite,params as routeParams} from '@/__tests__/harness';
import {POST} from '@/app/api/artifacts/route';
import {GET as head,PUT} from '@/app/api/artifacts/[id]/route';
import {pagesOriginFor} from '@/lib/http';
import {createAppServer} from '@/server/app';
useAppHarness();
const APP='https://app.example.test',site=testPagesSite('pages.example.test',APP)!;
const app=createAppServer({indexHtml:async()=>'<html><head></head><body><div id="root"></div></body></html>',pagesSite:site});
const PNG=(blue:number)=>{const zlib=require('node:zlib') as typeof import('node:zlib');const crc=(buffer:Buffer)=>{let c=~0;for(const byte of buffer){c^=byte;for(let k=0;k<8;k++)c=c&1?(c>>>1)^0xedb88320:c>>>1;}return ~c>>>0;};
 const chunk=(type:string,data:Buffer)=>{const head=Buffer.alloc(4);head.writeUInt32BE(data.length);const body=Buffer.concat([Buffer.from(type),data]);const tail=Buffer.alloc(4);tail.writeUInt32BE(crc(body));return Buffer.concat([head,body,tail]);};
 const ihdr=Buffer.from([0,0,0,1,0,0,0,1,8,2,0,0,0]);
 return 'data:image/png;base64,'+Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',zlib.deflateSync(Buffer.from([0,0,0,blue]))),chunk('IEND',Buffer.alloc(0))]).toString('base64');};
async function create(token:string,json:Record<string,unknown>){const response=await POST(request('/api/artifacts',{method:'POST',token,json:{visibility:'public',...json}}));const body=await response.json();expect(response.status,JSON.stringify(body)).toBe(201);return body as {id:string;version:number};}
async function replace(token:string,id:string,json:Record<string,unknown>){
 const current=await (await head(request('/api/artifacts/'+id,{token}),routeParams(id))).json();
 const response=await PUT(request('/api/artifacts/'+id,{method:'PUT',token,json:{...json,expectedVersion:current.version,expectedState:current.state}}),routeParams(id));
 expect(response.status,await response.clone().text()).toBe(200);
}
const raw=(id:string,query='')=>app.request(`${APP}/a/${id}/raw${query}`);
const cacheOf=async(id:string,query:string)=>(await raw(id,query)).headers.get('cache-control');

describe('stored bytes at /raw',()=>{
 it('keeps an image a year only at its own version',async()=>{
  const owner=await mintAccountToken('raw_cache_image');
  const image=await create(owner.token,{image:PNG(0)});
  expect(await cacheOf(image.id,'?v=1')).toBe('public, max-age=31536000, immutable');
  for(const query of ['','?v=2','?v=999','?v=junk'])expect(await cacheOf(image.id,query),query).toBe('public, max-age=300');
  await replace(owner.token,image.id,{image:PNG(255)});
  expect(await cacheOf(image.id,'?v=1')).toBe('public, max-age=300');
  expect(await cacheOf(image.id,'?v=2')).toBe('public, max-age=31536000, immutable');
 });

 it('keeps a file as it keeps an image, privately when it is not public',async()=>{
  const owner=await mintAccountToken('raw_cache_file');
  const file=await create(owner.token,{visibility:'unlisted',file:{filename:'notes.txt',contentType:'text/plain',base64:Buffer.from('v1').toString('base64')}});
  const versioned=await raw(file.id,'?v=1');
  expect(versioned.status).toBe(200);expect(await versioned.text()).toBe('v1');
  expect(versioned.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
  expect(await cacheOf(file.id,'')).toBe('private, max-age=300');
  expect(await cacheOf(file.id,'?v=7')).toBe('private, max-age=300');
 });
});

describe('a page embedding a file',()=>{
 it('moves its validator and its shared render when the file is replaced',async()=>{
  const owner=await mintAccountToken('raw_cache_embeds');
  const image=await create(owner.token,{image:PNG(0)});
  const page=await create(owner.token,{html:`<h1>Embeds</h1><img src="ref:${image.id}" alt="dot">`});
  const read=(headers:Record<string,string>={})=>app.request(`${pagesOriginFor(page.id,site)}/`,{headers:{accept:'text/html',...headers}});
  const first=await read();expect(first.status).toBe(200);
  expect(await first.text()).toContain(`/a/${image.id}/raw?v=1`);
  const tag=first.headers.get('etag')!;
  expect((await read({'if-none-match':tag})).status).toBe(304);
  expect(await (await read()).text()).toContain(`/a/${image.id}/raw?v=1`);
  await replace(owner.token,image.id,{image:PNG(255)});
  const stale=await read({'if-none-match':tag});
  expect(stale.status).toBe(200);expect(stale.headers.get('etag')).not.toBe(tag);
  expect(await stale.text()).toContain(`/a/${image.id}/raw?v=2`);
  expect(await (await read()).text()).toContain(`/a/${image.id}/raw?v=2`);
 });
});
