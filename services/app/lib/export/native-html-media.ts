import {parse,type DefaultTreeAdapterMap} from 'parse5';
import {rewriteHtmlAssetUrls} from '@/lib/html-page';
import {parseArtifactReference} from '@artifactbin/utils/artifact-reference';
/** Original publication admission and the current reader's asset ACL are both
 * required. The loader returns bytes, never a capability or credential URL. */
interface OfflineHtmlImage {bytes:Uint8Array;mime:string}
export interface OfflineHtmlMediaInput {
 html:string;
 admittedIds:readonly string[];
 loadImage:(id:string)=>Promise<OfflineHtmlImage|null>;
 maxBytes:number;
}
export class OfflineHtmlMediaError extends Error {
 constructor(readonly reason:'unavailable'|'too_large'|'unsupported_type'){super(reason)}
}
const MIME=new Set(['image/png','image/jpeg','image/gif','image/webp','image/avif']);
/** Portable raster images only; authored data images and inline SVG stay intact. An image is named by its bytes
 * address, `/a/<id>/raw` (the one parser, @artifactbin/utils/artifact-reference), whatever query it was written with. */
export async function packOfflineHtmlImages(input:OfflineHtmlMediaInput):Promise<string>{
 const byId=new Map<string,string>();const ids=new Set<string>();
 const visit=(node:DefaultTreeAdapterMap['node']):void=>{
  if('tagName' in node){
   const name=node.tagName==='img'||node.tagName==='source'?'src':node.tagName==='video'?'poster':null;
   const value=name&&node.attrs.find(attr=>attr.name===name)?.value;
   const id=value?parseArtifactReference(value,'bytes')?.id:undefined;
   if(id)ids.add(id);
  }
  if('childNodes' in node)for(const child of node.childNodes)visit(child);
 };visit(parse(input.html));
 for(const id of ids){
  if(!input.admittedIds.includes(id))throw new OfflineHtmlMediaError('unavailable');
  const image=await input.loadImage(id);if(!image)throw new OfflineHtmlMediaError('unavailable');
  const mime=image.mime.toLowerCase();if(!MIME.has(mime))throw new OfflineHtmlMediaError('unsupported_type');
  if(image.bytes.byteLength*4/3>input.maxBytes)throw new OfflineHtmlMediaError('too_large');
  byId.set(id,`data:${mime};base64,${Buffer.from(image.bytes).toString('base64')}`);
 }
 const packed=byId.size?rewriteHtmlAssetUrls(input.html,value=>{const id=parseArtifactReference(value,'bytes')?.id;return id?byId.get(id):undefined;}):input.html;
 if(Buffer.byteLength(packed)>input.maxBytes)throw new OfflineHtmlMediaError('too_large');
 return packed;
}
