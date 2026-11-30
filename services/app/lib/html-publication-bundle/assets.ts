import {REWRITTEN_TYPES,pinPublicationAssetUrls,readdressPublicationLinks} from './plan';
import type { AccessActor } from '@/lib/accounts';
import { archivedVersionFor, canReadArtifact, getArtifactById, readPageFile, readableArtifact, type PageFileRead } from '@/lib/artifacts';
import { ownsArtifact, snapshotAccessFacts, writerFor } from '@/lib/artifact-access';
import { getDb } from '@/lib/platform';
import {serveStoredFile} from '@/lib/datasets';
import {bytesHere} from '@/lib/object-store';
import {REVALIDATE,etagOf,matchingTag,notModified} from '@/lib/http';
import type {BundleReceipt} from './execute';
type PageRow=Omit<PageFileRead['page'],'receipts'>;
interface Admission {delegator:AccessActor;version:number;receipts:BundleReceipt[];current:boolean}
const receiptsOf=(meta:unknown):BundleReceipt[]=>{const receipts=(meta as {htmlPublicationDependencies?:unknown}|null)?.htmlPublicationDependencies??meta;return Array.isArray(receipts)?receipts as BundleReceipt[]:[];};
/** `page`: the page row this request read. `actor`: the request's actor, which also decides a version asked. `capture`:
 * the door verified an export key for this page (lib/export read-key), which admits the page and the version the capture
 * shows, on exactly the terms the capture's own page is admitted (document-serving/raw). `facts`: what the read rule asks,
 * read with the row (lib/artifacts readPageFile). `receipts`: the page's current receipts. */
async function admission(request:Request,actor:AccessActor,page:PageRow|null,receipts:BundleReceipt[],capture=false,facts?:Parameters<typeof canReadArtifact>[2]):Promise<Admission|null>{
 if(!page||page.format!=='html'||!(capture||await canReadArtifact(page,actor,facts)))return null;
 // Naming the current version grants no history access beyond the already-readable head.
 const asked=new URL(request.url).searchParams.get('version');
 if(asked===null||asked===String(page.version))return {delegator:writerFor(page),version:page.version,receipts,current:true};
 // An archived version: its own receipts, under the history rule (lib/artifacts archived-version), over the whole row.
 const row=await getArtifactById(page.id);if(!row)return null;
 const version=await archivedVersionFor(request,row,async()=>actor,{capture});
 if(!version||version==='not_found')return null;
 return {delegator:writerFor(page),version:version.version,receipts:receiptsOf(version.meta),current:false};
}
/** The file a receipt names, at its revision, if the page's owner may read it now: the owner's own file without a
 * query, anyone else's by the account rule. `read`: the file and its metadata at that revision, read with the page. */
async function assetVersion(delegator:AccessActor,receipt:BundleReceipt,read?:Pick<PageFileRead,'file'|'archivedMeta'>):Promise<{id:string;meta:Record<string,unknown>}|null>{
 if(!/^\d+$/.test(receipt.revision))return null;
 if(read){
  const {file,archivedMeta}=read;if(!file||file.id!==receipt.id)return null;
  if(!ownsArtifact(file,delegator)&&!await canReadArtifact(file,delegator))return null;
  const meta=String(file.version)===receipt.revision?file.meta:archivedMeta;
  return meta?{id:file.id,meta}:null;
 }
 const asset = (await readableArtifact(delegator, receipt.id, { admission: 'account', formats: ['file', 'image', 'pdf'] }))?.row;
 if (!asset) return null;
 if(String(asset.version)===receipt.revision)return {id:asset.id,meta:asset.meta};
 const archived=(await (await getDb()).query<{meta:Record<string,unknown>;format:string}>('SELECT meta,format FROM artifact_versions WHERE artifact_id=$1 AND version=$2',[receipt.id,Number(receipt.revision)])).rows[0];
 return archived&&['file','image','pdf'].includes(archived.format)?{id:asset.id,meta:archived.meta}:null;
}
/** Fixed bytes the reader's browser keeps: the address names the file revision (and, for an older page's address, its version). */
const IMMUTABLE='private, max-age=31536000, immutable';
/**
 * A page's published file, for a reader who may read the page now. One statement (lib/artifacts readPageFile) reads the
 * page's access columns and receipts, the file at the revision, and the facts the read rule asks of a private page; the
 * rule decides on them (lib/artifacts canReadArtifact), and the page owner must still read the file
 * (`assetVersion`). An archived version asked reads its history under its own rule.
 * `captureKey`: an export key the door already verified for this page (app/a/[id]/assets). The capture holds no session,
 * so pinned text it is served names its own-door addresses with that key, and nothing keyed is cached or revalidated.
 * `readFile`: the statement, when the door adds its own rule on the page to it (a publishing site's, lib/user-pages
 * readSitePageFile); every decision below still runs on what it read.
 */
export async function serveBundleAsset(request:Request,actor:AccessActor,pageId:string,dependencyId:string,captureKey:string|null=null,readFile:typeof readPageFile=readPageFile):Promise<Response|null>{
 const asked=new URL(request.url).searchParams,askedRevision=asked.get('revision');
 if(askedRevision!==null&&!/^\d+$/.test(askedRevision))return null;
 const read=await readFile(pageId,dependencyId,askedRevision,actor);if(!read)return null;
 const page=read.page;
 const admitted=await admission(request,actor,page,receiptsOf(read.page.receipts),captureKey!==null,snapshotAccessFacts(actor,page.id,read.facts));if(!admitted)return null;
 const receipt=admitted.receipts.find(item=>item.kind==='asset'&&item.id===dependencyId&&(!askedRevision||item.revision===askedRevision));if(!receipt)return null;
 // The statement read the file at the current receipt's revision (or the one asked); an archived version's receipt may name another.
 const asset=await assetVersion(admitted.delegator,receipt,receipt.revision===read.revision?read:undefined);if(!asset)return null;
 // THE CACHE RULE. Access is checked above, against current state, before any byte or 304 leaves. An address that names
 // the file revision names fixed bytes: the reader's own browser keeps them a year without asking again (`private`, never
 // a shared cache). A reader who already holds them keeps them after losing access; nobody new can fetch them.
 //  - A current page's text (CSS, JS) is addressed by revision alone (plan revisionAddressedFiles). Stored by this page
 //    (the receipt's `page`), its bytes are served as stored; stored for another page's address (a file published before
 //    receipts recorded their page), they are served pointed at this page by revision alone (plan
 //    readdressPublicationLinks), a function of those bytes and this page alone, so kept as long.
 //  - An address naming a page `version` (an archived view, or a page older than this rule) has its text pinned to that
 //    version: rewritten against it, revalidated on every use. A capture key's answer is never cached.
 //  - Any other file's bytes are its own, whatever version the address also names.
 // The tag names every input of the bytes: the stored object, the rewrite and what it is rewritten against.
 const text=REWRITTEN_TYPES.includes(asset.meta.contentType as string);
 const pinned=text&&(asked.has('version')||captureKey!==null);
 const readdressed=text&&!pinned&&receipt.page!==page.id;
 const immutable=captureKey===null&&!!askedRevision&&!pinned;
 const etag=etagOf({page:page.id,dependency:dependencyId,revision:receipt.revision,pdfDisposition:1,object:asset.meta.objectKey??null,sha256:asset.meta.sha256??null,
  pin:pinned?{version:admitted.version,receipts:admitted.receipts.filter(item=>item.kind==='asset'),rewrite:PIN_REWRITE}:null,readdress:readdressed?READDRESS:null});
 const held=captureKey===null&&matchingTag(request.headers.get('if-none-match'),etag);
 // A 304 replaces the stored rule, so it carries the one its 200 would: a browser holding these bytes under the
 // revalidating rule stops asking.
 if(held){const answer=notModified(held);answer.headers.set('Access-Control-Allow-Origin','*');if(immutable)answer.headers.set('Cache-Control',IMMUTABLE);return answer;}
 // Opaque /raw runners need CORS for admitted modules and fonts; admission
 // above remains the authority, and no credentialed wildcard is granted.
 // Text this door rewrites is read here; every other file leaves as stored, from the edge's disk when one is in front.
 const rewritten=text&&(pinned||readdressed);
 const response=await serveStoredFile(rewritten?bytesHere(request):request,asset,true,{etag}),contentType=response.headers.get('content-type')??'';
 const headers=new Headers(response.headers);
 if(captureKey!==null){headers.set('Cache-Control','no-store');headers.delete('ETag');}else if(response.ok){headers.set('Cache-Control',immutable&&response.status===200?IMMUTABLE:REVALIDATE);headers.set('ETag',etag);}
 if(response.ok&&request.method!=='HEAD'&&REWRITTEN_TYPES.includes(contentType)&&(pinned||readdressed)){
  const source=await response.text();headers.delete('Content-Length');
  return new Response(pinned?pinPublicationAssetUrls(source,page.id,admitted.version,contentType,admitted.receipts.filter(item=>item.kind==='asset'),captureKey):readdressPublicationLinks(source,page.id,contentType),{status:response.status,headers});
 }
 return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
}
/** The rewrites' own identities: a change to how text is rewritten is a change to its bytes. */
const PIN_REWRITE=etagOf(pinPublicationAssetUrls.toString()),READDRESS=etagOf(readdressPublicationLinks.toString());
async function parallel<T,R>(items:readonly T[],work:(item:T)=>Promise<R>):Promise<R[]>{
 const results:R[]=[];let position=0;await Promise.all(Array.from({length:Math.min(4,items.length)},async()=>{while(position<items.length){const index=position++;results[index]=await work(items[index]!);}}));return results;
}
/** One page admission snapshot and bounded parallel current-ACL checks; no credential URLs. */
export async function loadBundleAssetResources(request:Request,actor:AccessActor,pageId:string):Promise<Array<{url:string;contentType:string;bytes:Uint8Array;name:string}>>{
 const page=await getArtifactById(pageId);
 const admitted=await admission(request,actor,page,receiptsOf(page?.meta));if(!admitted||!page)throw Error('Bundle page unavailable');
 const receipts=[...new Map(admitted.receipts.filter(receipt=>receipt.kind==='asset').map(receipt=>[receipt.id+':'+receipt.revision,receipt])).values()];
 const assets=await parallel(receipts,async receipt=>{const asset=await assetVersion(admitted.delegator,receipt);if(!asset)throw Error('Bundle dependency unavailable');return {receipt,asset};});
 let total=0;for(const {asset}of assets){const size=asset.meta.bytes;if(typeof size!=='number'||!Number.isSafeInteger(size)||size<0||(total+=size)>16_000_000)throw Error('Bundle export limit exceeded');}
 return parallel(assets,async({receipt,asset})=>{
  const response=await serveStoredFile(new Request(request.url,{method:'GET'}),asset);if(!response.ok||!response.body)throw Error('Bundle dependency unavailable');
  const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0;
  try{while(true){const chunk=await reader.read();if(chunk.done)break;size+=chunk.value.byteLength;if(size>(asset.meta.bytes as number)){await reader.cancel();throw Error('Bundle export limit exceeded');}chunks.push(chunk.value);}}finally{reader.releaseLock();}
  let bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
  const contentType=response.headers.get('content-type')??'application/octet-stream';
  // Text stored for another page's address is pointed at this page, as its door serves it.
  if(REWRITTEN_TYPES.includes(contentType)&&receipt.page!==pageId)bytes=new TextEncoder().encode(readdressPublicationLinks(new TextDecoder().decode(bytes),pageId,contentType));
  return {url:`/a/${pageId}/assets?dependency=${receipt.id}&revision=${receipt.revision}`,contentType,bytes,name:receipt.path.split('/').pop()!};
 });
}
