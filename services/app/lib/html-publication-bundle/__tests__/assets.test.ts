/** Bundle asset delivery: a page's admitted files, served and exported under the page's current read access. */
import {describe,expect,it} from 'vitest';
import {mintAccountToken,useAppHarness} from '@/__tests__/harness';
import {ANONYMOUS_ACTOR,identityForUser} from '@/lib/accounts';
import {createArtifactFromBody} from '@/lib/publish';
import {getArtifactById} from '@/lib/artifacts';
import {loadBundleAssetResources,serveBundleAsset as serveForRow} from '../index';

useAppHarness();
const BASE='http://localhost:3030';
const file=(path:string,text:string,contentType:string)=>({path,contentType,base64:Buffer.from(text).toString('base64')});
interface Receipt {path:string;id:string;revision:string}

async function bundledPage(visibility:'private'|'public'='private'){
 const token=await mintAccountToken('bundle_assets_owner');
 const owner=identityForUser(token.userId,token.id);
 const response=await createArtifactFromBody({visibility,html:'<link rel="stylesheet" href="./main.css"><img src="./logo.svg">',publicationBundle:{entryPath:'index.html',files:[file('main.css','body{background:url(./logo.svg)}','text/css'),file('logo.svg','<svg>☕</svg>','image/svg+xml')]}},owner,BASE,new Request(`${BASE}/api/artifacts`,{method:'POST',headers:{'Idempotency-Key':'bundle_assets_test_0001'}}));
 const saved=response.body as {id:string;dependencyReceipts:Receipt[]};
 expect(response.status,JSON.stringify(saved)).toBe(201);
 const receipt=(path:string)=>saved.dependencyReceipts.find(entry=>entry.path===path)!;
 return {owner,id:saved.id,logo:receipt('logo.svg'),css:receipt('main.css')};
}
/** The door reads the page row once and hands it down; a page that names nothing never reaches the server. */
const serveBundleAsset=async(request:Request,actor:Parameters<typeof serveForRow>[1],page:string,dependency:string)=>{const row=await getArtifactById(page);return row?serveForRow(request,actor,row,dependency):null;};
const asset=(page:string,dependency:string,query='&revision=1')=>new Request(`${BASE}/a/${page}/assets?dependency=${dependency}${query}`);

describe('serveBundleAsset',()=>{
 it('serves an admitted file to a reader, and pins nested URLs to the page version when asked',async()=>{
  const {owner,id,logo,css}=await bundledPage();
  const svg=await serveBundleAsset(asset(id,logo.id),owner,id,logo.id);
  expect(svg?.status).toBe(200);
  expect(await svg!.text()).toBe('<svg>☕</svg>');
  const pinned=await serveBundleAsset(asset(id,css.id,'&revision=1&version=1'),owner,id,css.id);
  expect(await pinned!.text()).toContain(`/a/${id}/assets?dependency=${logo.id}&revision=1&version=1`);
  const head=await serveBundleAsset(new Request(`${BASE}/a/${id}/assets?dependency=${css.id}&revision=1&version=1`,{method:'HEAD'}),owner,id,css.id);
  expect(head?.status).toBe(200);
  expect(await head!.text()).toBe('');
 });

 it('answers nothing to a reader who cannot read the page, for another revision, an unknown file or a non-page',async()=>{
  const {owner,id,logo}=await bundledPage();
  const stranger=await mintAccountToken('bundle_assets_stranger');
  expect(await serveBundleAsset(asset(id,logo.id),identityForUser(stranger.userId,stranger.id),id,logo.id)).toBeNull();
  expect(await serveBundleAsset(asset(id,logo.id),ANONYMOUS_ACTOR,id,logo.id)).toBeNull();
  expect(await serveBundleAsset(asset(id,logo.id,'&revision=9'),owner,id,logo.id)).toBeNull();
  expect(await serveBundleAsset(asset(id,'Unknown123'),owner,id,'Unknown123')).toBeNull();
  expect(await serveBundleAsset(asset(logo.id,logo.id),owner,logo.id,logo.id)).toBeNull();
  expect(await serveBundleAsset(asset('Missing123',logo.id),owner,'Missing123',logo.id)).toBeNull();
 });

 it('keeps a file revision privately for a year under one tag, the same at any page version; a held tag gets 304 only after access is checked again',async()=>{
  const {owner,id,logo,css}=await bundledPage();
  const first=await serveBundleAsset(asset(id,logo.id),owner,id,logo.id);
  expect(first?.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
  const etag=first!.headers.get('etag')!;
  // An address an older page still names (`version=`) is the same immutable bytes.
  const versioned=await serveBundleAsset(asset(id,logo.id,'&revision=1&version=1'),owner,id,logo.id);
  expect(versioned?.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
  // Without a revision the address names no fixed bytes: revalidated.
  expect((await serveBundleAsset(asset(id,logo.id,''),owner,id,logo.id))?.headers.get('cache-control')).toBe('private, no-cache');
  expect(etag).toMatch(/^"[\w-]+"$/);
  const held=(page:string,dependency:string,query='&revision=1',tag=etag)=>new Request(`${BASE}/a/${page}/assets?dependency=${dependency}${query}`,{headers:{'If-None-Match':tag}});
  const repeat=await serveBundleAsset(held(id,logo.id),owner,id,logo.id);
  expect(repeat?.status).toBe(304);
  expect(repeat!.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
  expect(repeat!.headers.get('access-control-allow-origin')).toBe('*');
  // nginx's gzip weakens the tag; it still names the same bytes.
  expect((await serveBundleAsset(held(id,logo.id,'&revision=1',`W/${etag}`),owner,id,logo.id))?.status).toBe(304);
  const stranger=await mintAccountToken('bundle_assets_cache_stranger');
  expect(await serveBundleAsset(held(id,logo.id),identityForUser(stranger.userId,stranger.id),id,logo.id)).toBeNull();
  expect(await serveBundleAsset(held(id,logo.id),ANONYMOUS_ACTOR,id,logo.id)).toBeNull();
  // Pinned text is rewritten against the page version, so it is a different representation with its own tag.
  const plain=await serveBundleAsset(asset(id,css.id),owner,id,css.id);
  const pinned=await serveBundleAsset(asset(id,css.id,'&revision=1&version=1'),owner,id,css.id);
  // Rewritten text is revalidated with or without the page version.
  expect([plain!.headers.get('cache-control'),pinned!.headers.get('cache-control')]).toEqual(['private, no-cache','private, no-cache']);
  expect(pinned!.headers.get('etag')).not.toBe(plain!.headers.get('etag'));
  expect((await serveBundleAsset(held(id,css.id,'&revision=1&version=1',plain!.headers.get('etag')!),owner,id,css.id))?.status).toBe(200);
 });

 it('serves a public page file to anyone',async()=>{
  const {id,logo}=await bundledPage('public');
  expect((await serveBundleAsset(asset(id,logo.id),ANONYMOUS_ACTOR,id,logo.id))?.status).toBe(200);
 });
});

describe('loadBundleAssetResources',()=>{
 it('loads every admitted file once, by its page-scoped address, for an authorized export',async()=>{
  const {owner,id,logo,css}=await bundledPage();
  const resources=await loadBundleAssetResources(new Request(`${BASE}/a/${id}/download`),owner,id);
  expect(resources.map(resource=>resource.url).sort()).toEqual([css,logo].map(receipt=>`/a/${id}/assets?dependency=${receipt.id}&revision=${receipt.revision}`).sort());
  const svg=resources.find(resource=>resource.url.includes(logo.id))!;
  expect(svg.contentType).toBe('image/svg+xml');
  expect(new TextDecoder().decode(svg.bytes)).toBe('<svg>☕</svg>');
 });
 it('refuses a page the reader cannot read',async()=>{
  const {id}=await bundledPage();
  await expect(loadBundleAssetResources(new Request(`${BASE}/a/${id}/download`),ANONYMOUS_ACTOR,id)).rejects.toThrow('Bundle page unavailable');
 });
});
