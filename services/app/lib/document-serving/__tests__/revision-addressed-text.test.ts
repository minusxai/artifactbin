/**
 * De-risk probe: a page's JS/CSS file served by revision alone (no `version`) as its STORED bytes must still name only
 * that page's own asset door. These cases record when stored text names another page today.
 */
import {describe,expect,it} from 'vitest';
import {params as routeParams,request,useAppHarness,mintAccountToken} from '@/__tests__/harness';
import {POST} from '@/app/api/artifacts/route';
useAppHarness();
const file=(path:string,source:string,contentType:string)=>({path,contentType,base64:Buffer.from(source).toString('base64')});
const files=[file('main.js','import "./nested.js";','text/javascript'),file('nested.js','export const ready=true;','text/javascript')];
type Receipt={path:string;id:string;revision:string};
async function publish(token:string,key:string,mappings?:Record<string,unknown>){
 const response=await POST(request('/api/artifacts',{method:'POST',token,headers:{'Idempotency-Key':key},json:{visibility:'unlisted',html:'<script type="module" src="./main.js"></script>',publicationBundle:{entryPath:'index.html',files,...(mappings?{mappings}:{})}}}));
 expect(response.status).toBe(201);return await response.json() as {id:string;dependencyReceipts:Receipt[]};
}
async function revisionAddressed(token:string,page:string,receipt:Receipt){
 const {GET}=await import('@/app/a/[id]/assets/route');
 const served=await GET(request(`/a/${page}/assets?dependency=${receipt.id}&revision=${receipt.revision}`,{token}),routeParams(page));
 expect(served.status).toBe(200);return served.text();
}
describe('stored JS bytes served by revision alone',()=>{
 it('name the serving page when the page published them',async()=>{
  const actor=await mintAccountToken('revision-text-own');
  const page=await publish(actor.token,'revision_text_own_0001');
  const text=await revisionAddressed(actor.token,page.id,page.dependencyReceipts.find(entry=>entry.path==='main.js')!);
  expect(text).toContain(`/a/${page.id}/assets?dependency=`);
 });
 it('name ANOTHER page when a second page reuses the first page\'s files (mappings)',async()=>{
  const actor=await mintAccountToken('revision-text-reuse');
  const first=await publish(actor.token,'revision_text_reuse_0001');
  const second=await publish(actor.token,'revision_text_reuse_0002',Object.fromEntries(first.dependencyReceipts.map(({path,...entry})=>[path,entry])));
  const text=await revisionAddressed(actor.token,second.id,second.dependencyReceipts.find(entry=>entry.path==='main.js')!);
  expect(text).not.toContain(`/a/${first.id}/assets`);
 });
 it('name ANOTHER page in a fork',async()=>{
  const actor=await mintAccountToken('revision-text-fork');
  const source=await publish(actor.token,'revision_text_fork_0001');
  const {POST:fork}=await import('@/app/api/artifacts/[id]/fork/route');
  const forked=await fork(request(`/api/artifacts/${source.id}/fork`,{method:'POST',token:actor.token,json:{}}),routeParams(source.id));
  const copy=await forked.json() as {id:string};expect(forked.status,JSON.stringify(copy)).toBe(201);
  const text=await revisionAddressed(actor.token,copy.id,source.dependencyReceipts.find(entry=>entry.path==='main.js')!);
  expect(text).not.toContain(`/a/${source.id}/assets`);
 });
});
