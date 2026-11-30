import {pinPublicationAssetUrls,revisionAddressedFiles,type PublicationRecord} from '@/lib/html-publication-bundle';
import {canonicalDatasetLinks,htmlAssetLinks,rewriteHtmlAssetUrls} from '@/lib/html-page';
import {attribute,parseSource} from '@/lib/html-page/html-source';
import {parseArtifactReference} from '@artifactbin/utils/artifact-reference';
import {getArtifactHeadersByIds,type ArtifactRow} from '@/lib/artifacts';
import {lookupWebAssets} from '@/lib/publish';
import {editableRegions} from '@/lib/live-regions';
/** The external images and uploads (`/a/<id>/raw`) a document's text (its rich-native-v1 regions) names, as written;
 * read only when the page has such a region. */
const documentImages=(source:string):string[]=>source.includes('rich-native-v1')
 ?editableRegions(source).filter(region=>region.kind==='rich-native-v1').flatMap(region=>[...parseSource(region.inner).elements].flatMap(element=>{
   const value=element.tagName==='img'?attribute(element,'src'):null;
   return value&&(/^https:\/\//.test(value)||parseArtifactReference(value,'bytes'))?[value]:[];
  })):[];
/** An admitted artifact's bytes as served: its current version stamped (`?v=`, replacing any written `v`, which is
 * never trusted), the rest of the written query (`w=`) and hash kept. */
const stampedBytes=(id:string,version:number,search:string,hash:string):string=>{
 const params=new URLSearchParams(search);params.delete('v');
 return `/a/${id}/raw?v=${version}${params.size?'&'+params.toString():''}${hash}`;
};
/** Dataset links are served at their canonical address (lib/html-page canonicalDatasetLinks).
 * Published references carry admission only; each eventual byte request still enforces its current read ACL.
 * `captureKey`: an export capture's verified key, carried on the page's own-door addresses (./native-html.server).
 * An external image in a document's text that no cached copy serves yet goes through the page's first-view door
 * (`/a/<id>/assets?u=`, app/a/[id]/assets: the reader's access, the network guard, image bytes only, the page's hourly
 * allowance), so the reader's browser never fetches what an agent wrote there from its own host. So does an upload the
 * text names that publish did not admit (one a person or an agent wrote into the live text since): the door resolves it
 * with the reader's own access (app/a/[id]/assets, lib/artifact-wire resolveImageReference), never the publisher's.
 * `current`: the row is the page's head, so every published file is addressed by its revision alone
 * (lib/html-publication-bundle revisionAddressedFiles) and keeps its address across saves; an archived version
 * keeps every address pinned to itself, as does an export capture's keyed render. */
export async function nativeHtmlAssets(row:Pick<ArtifactRow,'id'|'version'|'source'|'meta'>,{captureKey=null,current=false}:{captureKey?:string|null;current?:boolean}={}):Promise<string>{
 const source=row.source??'',assets=htmlAssetLinks(source);
 const admitted=new Set(((row.meta as {refs?:Array<{id:string}>}).refs??[]).map(ref=>ref.id));
 // One header read for every admitted reference: the format and version are all a raw address needs.
 const [headers, images] = await Promise.all([
  getArtifactHeadersByIds([...assets.refs,...assets.linkRefs].filter(id=>admitted.has(id))),
  lookupWebAssets(assets.imageUrls),
 ]);
 const versions=new Map(headers.filter(asset=>['image','file','pdf'].includes(asset.format)).map(asset=>[asset.id,asset.version]));
 const firstView=new Map<string,string>();
 if(assets.imageUrls.some(url=>url.startsWith('https://')&&!images.has(url))||assets.refs.some(id=>!versions.has(id)))for(const value of documentImages(source)){
  const reference=parseArtifactReference(value,'bytes');
  if(reference?versions.has(reference.id):images.has(value))continue;
  firstView.set(value,`/a/${row.id}/assets?u=${encodeURIComponent(value)}${captureKey?`&key=${encodeURIComponent(captureKey)}`:''}`);
 }
 const served=(value:string):string|undefined=>{
  const reference=parseArtifactReference(value,'bytes'),version=reference?versions.get(reference.id):undefined;
  if(reference&&version!==undefined)return stampedBytes(reference.id,version,reference.search,reference.hash);
  const image=images.get(value);
  return image?`/assets/${image.url_hash}`:firstView.get(value);
 };
 const byRevision=current&&!captureKey?revisionAddressedFiles((row.meta as PublicationRecord).htmlPublicationDependencies):undefined;
 return pinPublicationAssetUrls(canonicalDatasetLinks(rewriteHtmlAssetUrls(source,served)),row.id,row.version,'text/html',[],captureKey,byRevision);
}
