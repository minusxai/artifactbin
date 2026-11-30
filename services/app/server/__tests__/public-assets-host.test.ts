import { mkdirSync, writeFileSync } from 'node:fs';
import { setVisibility } from '@/__tests__/artifact-fixtures';
import path from 'node:path';
import { inProcess, overHttp } from '@artifactbin/utils';
import {it,expect,beforeEach,vi,onTestFinished} from 'vitest';
import {overrideConfig} from '@/lib/platform/config';
import {useAppHarness} from '@/__tests__/harness';
import {exportAssetUrl} from '@/lib/export/assets';
import { getDb } from '@/lib/platform';
import { mintExportKey } from '@/lib/export';
import {objectStore,objectKey} from '@/lib/object-store';
import {createAppServer} from '../app';
import { mintToken } from '@/lib/accounts';
import {createArtifact} from '@/lib/artifacts';
import {storeFileContent} from '@/lib/datasets';
import {internalAssetResponse} from '../../../browser/src/internal-assets';
import {withHttpServer} from '@artifactbin/test-support/net';
import {getRequestListener} from '@hono/node-server';
import {createAuthHost} from '@artifactbin/auth';
import {testAuthOptions} from '../../../auth/__tests__/helpers';
import {tempDirSync} from '@artifactbin/test-support/temp-dir';
import { Reply } from '@/lib/http';
useAppHarness();
beforeEach(()=>overrideConfig({publicBaseUrl:'https://example.test',assetsOrigin:'https://assets.example.test'}));
it('allows the export redirect host in app image policy, including development pages',async()=>{
 const imageOrigin=new URL(exportAssetUrl('00000000-0000-0000-0000-000000000001','https://example.test')).origin;
 for(const devHmrPort of [undefined,3041]){
  const app=createAppServer({indexHtml:async()=>'<head></head>',devHmrPort});
  const response=await app.request('https://example.test/account');
  expect(response.status).toBe(200);
  const directives=response.headers.get('content-security-policy')!.split('; ');
  expect(directives.find(d=>d.startsWith('img-src'))?.split(' ')).toEqual(['img-src',"'self'",'data:','blob:',imageOrigin]);
  for(const directive of ['script-src','connect-src','frame-src','worker-src']){
   expect(directives.find(d=>d.startsWith(directive))?.split(' ')).not.toContain(imageOrigin);
  }
 }
});
it('direct app only serves cached byte GET/HEAD on asset host, ignoring credentials and forwarding spoofing',async()=>{
 const hash='a'.repeat(64),data=Buffer.from('bundle'),key=objectKey('webasset',data);
 await objectStore().put(key,data,'text/javascript');
 await(await getDb()).query('insert into web_assets(url_hash,url,object_key,content_type,bytes)values($1,$2,$3,$4,$5)',[hash,'https://cdn.example.test/x.js',key,'text/javascript',data.length]);
 const app=createAppServer({indexHtml:async()=>'<head></head>'}),host='https://assets.example.test';
 for(const method of ['GET','HEAD']){
  const res=await app.request(host+'/assets/'+hash,{method,headers:{cookie:'session=secret',authorization:'Bearer secret','x-forwarded-host':'i.example.test'}});
  expect(res.status).toBe(200);expect(await res.text()).toBe(method==='GET'?'bundle':'');expect(res.headers.get('set-cookie')).toBeNull();expect(res.headers.get('access-control-allow-origin')).toBe('*');
 }
 for(const [path,method]of[['/login','GET'],['/api/auth/get-session','GET'],['/a/abc123/resolve?ref=ref:abc123','GET'],['/assets/'+hash,'POST'],['/assets/'+hash+'?url=secret','GET']]){
  expect((await app.request(host+path,{method,headers:{'x-forwarded-host':'i.example.test'}})).status).toBe(404);
 }
});

it('reuses public ref bytes anonymously but never exposes a private ref, even with owner credentials',async()=>{
 const token=await mintToken('asset-host-ref'),bytes=Buffer.from([1,2,3]),stored=await storeFileContent(bytes,'model/gltf-binary','scene.glb');
 if(stored instanceof Reply)throw new Error(JSON.stringify(stored.body));
 const publicRow=await createArtifact(token.id,null,{...stored,title:'public',description:null,visibility:'public'}),privateRow=await createArtifact(token.id,null,{...stored,title:'private',description:null,visibility:'private'});
 const publicId=publicRow.id,privateId=privateRow.id,app=createAppServer({indexHtml:async()=>'<head></head>'}),host='https://assets.example.test';
 const first=await app.request(`${host}/assets/ref/${publicId}`,{headers:{authorization:`Bearer ${token.token}`,cookie:'session=secret'}});
 const second=await app.request(`${host}/assets/ref/${publicId}`);
 expect(first.status).toBe(200);expect([...new Uint8Array(await first.arrayBuffer())]).toEqual([...bytes]);
 expect(second.status).toBe(200);expect(second.headers.get('cache-control')).toBe('public, max-age=60, stale-while-revalidate=86400');
 // The host carries the validator across, and only it: a held tag is answered without bytes.
 const held=await app.request(`${host}/assets/ref/${publicId}`,{headers:{'if-none-match':second.headers.get('etag')!}});
 expect([held.status,held.headers.get('cache-control')]).toEqual([304,'public, max-age=60, stale-while-revalidate=86400']);
 await setVisibility(publicId, 'private');
 expect((await app.request(`${host}/assets/ref/${publicId}`)).status).toBe(404);
 expect((await app.request(`${host}/assets/ref/${privateId}`,{headers:{authorization:`Bearer ${token.token}`,cookie:'session=secret'}})).status).toBe(404);
});

it('internal export transport reaches the real public-byte middleware, not the authenticated app routes',async()=>{
 const token=await mintToken('internal-asset-ref'),bytes=Buffer.from([3,2,1]),stored=await storeFileContent(bytes,'model/gltf-binary','scene.glb');
 if(stored instanceof Reply)throw new Error(JSON.stringify(stored.body));
 const publicRow=await createArtifact(token.id,null,{...stored,title:'public',description:null,visibility:'public'}),privateRow=await createArtifact(token.id,null,{...stored,title:'private',description:null,visibility:'private'});
 const hash='b'.repeat(64),key=objectKey('webasset',bytes);
 await objectStore().put(key,bytes,'application/octet-stream');
 await(await getDb()).query('insert into web_assets(url_hash,url,object_key,content_type,bytes)values($1,$2,$3,$4,$5)',[hash,'https://cdn.example.test/model',key,'application/octet-stream',bytes.length]);
 const app=createAppServer({indexHtml:async()=>'<head></head>'});
 const options=await testAuthOptions({upstream:async(request)=>app.fetch(request)});
 options.env={...options.env,APP__PUBLIC_BASE_URL:'https://example.test',APP__ASSETS_ORIGIN:'https://assets.example.test'};
 const proxy=createAuthHost(options);
 for(const fetch of [app.fetch,proxy.fetch]){
 const server=await withHttpServer(getRequestListener(fetch));
 // Each read waits on the server's answer, not on a clock: a signal that never fires (the test timeout is the backstop).
 const read=(path:string)=>internalAssetResponse('https://assets.example.test'+path,'GET','https://assets.example.test',server.base,new AbortController().signal);
 await setVisibility(publicRow.id, 'public');
 try{
  for(const path of ['/assets/'+hash,'/assets/ref/'+publicRow.id]){
   const response=await read(path);expect(response.status).toBe(200);expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([...bytes]);
   expect(response.headers.get('access-control-allow-origin')).toBe('*');expect(response.headers.get('content-security-policy')).toContain('sandbox');
  }
  expect((await read('/assets/ref/'+privateRow.id)).status).toBe(404);
  await setVisibility(publicRow.id, 'private');
  expect((await read('/assets/ref/'+publicRow.id)).status).toBe(404);
 }finally{await server.close();}
 }
});

it('production composition bypasses identity only for manifest-listed files and still denies private documents', async () => {
 const dir = tempDirSync('app-build-admission-',onTestFinished);
 mkdirSync(path.join(dir, '.vite')); mkdirSync(path.join(dir, 'af/app'), { recursive: true });
 writeFileSync(path.join(dir, '.vite/manifest.json'), JSON.stringify({ main: { file: 'af/app/app-test.js' } }));
 writeFileSync(path.join(dir, 'af/app/app-test.js'), 'public build');
 writeFileSync(path.join(dir, 'index.html'), '<html><head></head><body><div id="root"></div></body></html>');
 writeFileSync(path.join(dir, 'solid-app.html'), '<html><head></head><body><div id="root"></div><script src="/solid-entry.tsx"></script></body></html>');
 const token = await mintToken('build-admission-private');
 const row = await createArtifact(token.id, null, { title: 'private', description: null, visibility: 'private', format: 'markup', source: '<p>private content</p>', meta: {} });
 const secret = 'build-admission-transport-secret', app = createAppServer({ webDir: dir, actorSecret: secret });
 const server = await withHttpServer(getRequestListener(app.fetch));
 try {
  for (const upstream of [inProcess(app), overHttp(server.base, secret)]) {
   const session = vi.fn(async () => null);
   const proxy = createAuthHost(await testAuthOptions({ upstream, sessions: { resolve: session } }));
   const res = await proxy.request('https://example.test/af/app/app-test.js', { headers: { cookie: 'secret', 'x-forwarded-host': 'assets.example.test', 'x-mx-actor': 'forged' } });
   expect(res.status).toBe(200); expect(await res.text()).toBe('public build'); expect(session).not.toHaveBeenCalled();
   const denied = await proxy.request('https://example.test/a/' + row.id);
   expect(denied.status).toBe(404); expect(await denied.text()).not.toContain('private content');
   expect(session).toHaveBeenCalledOnce();
  }
 } finally {await server.close();}
});

it('serves a scoped exported image through both app and proxy asset-origin boundaries',async()=>{
 const id='11111111-1111-4111-8111-111111111111',key=`exports/objects/${id}.png`,body=Buffer.from('image bytes');
 await objectStore().put(key,body,'image/png');
 await(await getDb()).query('INSERT INTO export_images(id,artifact_id,object_key,mime,bytes,width,height) VALUES($1,$2,$3,$4,$5,1,1)',[id,'abc123',key,'image/png',body.length]);
 const app=createAppServer({indexHtml:async()=>'<head></head>'}),options=await testAuthOptions({upstream:async request=>app.fetch(request)});
 options.env={...options.env,APP__PUBLIC_BASE_URL:'https://example.test',APP__ASSETS_ORIGIN:'https://assets.example.test'};
 const proxy=createAuthHost(options),url=exportAssetUrl(id,'https://example.test');
 for(const fetch of [app.fetch,proxy.fetch]){
  const response=await fetch(new Request(url));expect(response.status).toBe(200);expect(await response.text()).toBe('image bytes');
  expect(response.headers.get('access-control-allow-origin')).toBe('*');
  const etag=response.headers.get('etag')!;
  const cached=await fetch(new Request(url,{headers:{'if-none-match':etag,cookie:'session=secret',authorization:'Bearer secret'}}));
  expect(cached.status).toBe(304);expect(await cached.text()).toBe('');
  expect(cached.headers.get('cache-control')).toMatch(/^private, max-age=\d+, must-revalidate$/);
  const malformed=await fetch(new Request(url.replace(/key=.*/,'key=bad')));
  expect(malformed.status).toBe(404);expect(malformed.headers.get('cache-control')).toBe('no-store');
  const expired=new URL(url);expired.searchParams.set('key',mintExportKey(`export-asset:${id}`,-1));
  const denied=await fetch(new Request(expired,{headers:{'if-none-match':etag}}));
  expect(denied.status).toBe(404);expect(denied.headers.get('cache-control')).toBe('no-store');
  expect((await fetch(new Request(url+'&key=duplicate'))).status).toBe(404);
  expect((await fetch(new Request(url.split('?')[0]!))).status).toBe(404);
 }
});


it('keeps signed exports private and refusals uncacheable on the canonical app origin too',async()=>{
 const id='11111111-1111-4111-8111-111111111111',key=`exports/objects/${id}.jpg`,body=Buffer.from('private export bytes');
 await objectStore().put(key,body,'image/jpeg');
 await(await getDb()).query('INSERT INTO export_images(id,artifact_id,object_key,mime,bytes,width,height) VALUES($1,$2,$3,$4,$5,1,1)',[id,'abc123',key,'image/jpeg',body.length]);
 const app=createAppServer({indexHtml:async()=>'<head></head>'}),url=new URL(exportAssetUrl(id,'https://example.test'));
 url.host='example.test';
 const response=await app.fetch(new Request(url));expect(response.status).toBe(200);expect(await response.text()).toBe('private export bytes');
 expect(response.headers.get('cache-control')).toMatch(/^private, max-age=\d+, must-revalidate$/);
 const cached=await app.fetch(new Request(url,{headers:{'if-none-match':response.headers.get('etag')!}}));
 expect(cached.status).toBe(304);expect(cached.headers.get('cache-control')).toMatch(/^private, max-age=\d+, must-revalidate$/);
 url.searchParams.set('key','bad');
 const refused=await app.fetch(new Request(url));expect(refused.status).toBe(404);expect(refused.headers.get('cache-control')).toBe('no-store');
});
