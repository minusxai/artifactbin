import { escapeSourceAttribute } from '@artifactbin/utils/escape';
import { artifactReferenceProblem, parseArtifactReference } from '@artifactbin/utils/artifact-reference';
import {isRuntimeCoreSrc,RUNTIME_CORE_PATH} from './core-script.ts';
// Types only: the skill's scripts run this module's parsers under plain Node, where the contracts index cannot load.
import type {HtmlDatasetLink, HtmlDeclaredQuery, HtmlDefaultConnectionLink, HtmlQueryParam, HtmlQueryParams} from '@artifactbin/contracts/html-page';
import type {HtmlPageDeclarations} from './links-contracts';
import { defaultTreeAdapter, html as htmlSyntax, serialize } from 'parse5';
import { applyEdits, attribute, atHeadStart, insertAttribute, locateSource, parseSource, removeElement, written, type ParsedHtml, type SourceDocument } from './html-source.ts';
import { nativeCspDeclarations } from './native-csp.ts';
import { socialPreviewImageDetails } from '../document/social-preview.ts';
export { nativeCspDeclarations };
import { normalizeDesignSelection } from './design-system.ts';
export { normalizeDesignSelection, htmlAppearance } from './design-system.ts';
export { firstHeadingText, withPageTitle } from './page-title.ts';
import type { CanonicalHtmlOptions, CanonicalHtmlPage,HtmlPageMetadata,HtmlPwaSettings,HtmlAssetLinks } from './contracts';
export type { HtmlIdentityLedger, CanonicalHtmlOptions, CanonicalHtmlPage,HtmlPwaSettings } from './contracts';
const CORE=RUNTIME_CORE_PATH;
const allElements=(document:SourceDocument)=>({...document,all:[...document.elements,...document.templateElements]});
type SourceElement=import('./html-source').Element;
const isCoreScript=(element:SourceElement)=>element.tagName==='script'&&(attribute(element,'data-af')==='core'||isRuntimeCoreSrc(attribute(element,'src')));
/** The one blocking core the server requires: exactly one, first script in <head>, plain src. Shared by publish and autofix. */
export function repairCoreScript(input:string):{html:string;changed:boolean;removed:SourceElement[]}{
 const document=allElements(parseSource(input));
 return repairCore(document,document.all.filter(isCoreScript));
}
function repairCore(parsed:SourceDocument,cores:SourceElement[]){
 let document=parsed,html=document.source;
 const firstScript=document.elements.find(element=>element.tagName==='script');
 const valid=cores.length===1&&cores[0]===firstScript&&cores[0]?.parentNode===document.head&&isRuntimeCoreSrc(attribute(cores[0],'src'))&&attribute(cores[0],'async')===null&&attribute(cores[0],'defer')===null&&attribute(cores[0],'type')===null;
 if(valid)return {html,changed:false,removed:[]};
 const retained=cores[0]&&attribute(cores[0],'data-af-id');
 if(cores.length){
  html=applyEdits(html,cores.map(element=>removeElement(html,element)));
  document=parseSource(html);
 }
 html=applyEdits(html,[atHeadStart(document,[coreTag(retained)])]);
 return {html,changed:true,removed:cores};
}
const coreTag=(id?:string|null)=>`<script src="${CORE}"${id?` data-af-id="${escapeSourceAttribute(id)}"`:''}></script>`;

/** Written only into an exported copy (lib/html-runtime offline-sql): its reader's rows and the engine that reads them. */
const EXPORT_ONLY_BLOCKS=new Set(['offline-data','offline-sql']);
/** The persisted source is the authoring source. Runtime wrappers never enter it. */
export function canonicalizeHtmlPage(input:string, options:CanonicalHtmlOptions={}):CanonicalHtmlPage {
 return canonicalizeHtmlSource(input,options).canonical;
}

/** Canonical bytes and their read-only structure for a direct storage caller. */
export function canonicalizeHtmlSource(input:string,options:CanonicalHtmlOptions) {
 return canonicalSource(input)(options);
}

/** Prepare structural edits before assigning IDs, which on replace depend on the locked head. */
function canonicalSource(input:string, authored?:SourceDocument) {
 if(typeof input!=='string'||!input.trim())throw new Error('HTML source is required');
 if(input.length>4_000_000)throw new Error('HTML source is too large');
 let document=authored??parseSource(input);
 // Materialize implied html/head/body so every actual element receives an identity.
 if(document.elements.some(element=>!written(element)))document=parseSource(serialize(document.tree));
 const cores=[...document.elements,...document.templateElements].filter(isCoreScript);
 let structure=allElements(document);
 let recovered=hasRecoveredMarkup(structure);
 const design=cores.length?undefined:normalizeDesignSelection(document.source,document);
 let insertedCore:SourceElement|undefined;
 if(design&&!design.changed&&!recovered&&document.head&&written(document.head)){
  // A plain script at a written head's start preserves the HTML parser's state. Plan its insertion
  // alongside the ID edits so all authored offsets still refer to the original bytes.
  insertedCore=defaultTreeAdapter.createElement('script',htmlSyntax.NS.HTML,[{name:'src',value:CORE}]);
  insertedCore.parentNode=document.head;
  const elements=[...document.elements];
  elements.splice(elements.indexOf(document.head)+1,0,insertedCore);
  structure=allElements({...document,elements});
 }else{
  const core=repairCore(document,cores);
  if(core.changed)document=parseSource(core.html);
  const selection=core.changed||!design?normalizeDesignSelection(document.source,document):design;
  if(selection.changed)document=parseSource(selection.html);
  if(document.source!==structure.source){
   structure=allElements(document);
   recovered=hasRecoveredMarkup(structure);
  }
 }
 // An export's rows and engine are never a page's source, wherever they are written (lib/publish reduces an export).
 const exportOnly=structure.all.map(element=>attribute(element,'data-af')).find(value=>value!==null&&EXPORT_ONLY_BLOCKS.has(value));
 if(exportOnly)throw new Error(`data-af="${exportOnly}" is written only into an exported copy, never into a page's source: publish the original source, or export the page again`);
 const inline=regionInlineElements(structure);
 const inlineIds=[...inline].some(element=>attribute(element,'data-af-id')!==null);
 return (options:CanonicalHtmlOptions={})=>assignIdentities({...structure,insertedCore},inline,inlineIds,recovered,options);
}

/** Changes to IDs on reconstructed formatting elements can affect the browser's recovery. */
const FORMATTING=new Set(['a','b','big','code','em','font','i','nobr','s','small','strike','strong','tt','u']);
function hasRecoveredMarkup(document:Parsed):boolean {
 const starts=new Set<number>();
 return document.hasParseErrors||document.all.some(element=>{
  const location=element.sourceCodeLocation,offset=location?.startTag?.startOffset;
  if(offset===undefined||starts.has(offset)||FORMATTING.has(element.tagName)&&!location?.endTag)return true;
  starts.add(offset);
  return false;
 });
}

function assignIdentities(document:Parsed,inline:ReadonlySet<SourceElement>,inlineIds:boolean,recovered:boolean,options:CanonicalHtmlOptions) {
 let html=document.source;
 const previousDocument=options.previousHtml?allElements(parseSource(options.previousHtml)):undefined;
 const previous=new Set(previousDocument?previousDocument.all.map(element=>attribute(element,'data-af-id')).filter((id):id is string=>id!==null):[]);
 const allocated=new Set(options.ledger?.allocatedIds??previous);
 const seen=new Set<string>();
 // Inline elements inside an editable region carry no identity: an id written in the source is removed.
 const unidentified=options.preserveInlineIds&&inlineIds?new Set([...inline].filter(element=>attribute(element,'data-af-id')===null)):inline;
 const edits:import('./html-source').Edit[]=[];
 for(const element of unidentified){
  const at=element.sourceCodeLocation?.attrs?.['data-af-id'];
  if(at)edits.push({start:/\s/.test(html[at.startOffset-1]??'')?at.startOffset-1:at.startOffset,end:at.endOffset,text:''});
 }
 for(const element of document.all){
  if(unidentified.has(element))continue;
  const id=attribute(element,'data-af-id');
  if(id===null)continue;
  if(!/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(id))throw new Error('Invalid data-af-id');
  if(seen.has(id))throw new Error(`Duplicate data-af-id: ${id}`);
  if(allocated.has(id)&&!previous.has(id))throw new Error(`Cannot reuse retired data-af-id: ${id}`);
  seen.add(id);allocated.add(id);
 }
 let next=options.ledger?.nextNodeId??1;
 const missing=document.all.filter(element=>attribute(element,'data-af-id')===null&&!unidentified.has(element));
 // A regenerated file without IDs keeps the previous version's identities for elements it still has (D11).
 const carried=previousDocument&&missing.length?carryForwardIds(previousDocument,document,seen):new Map<SourceElement,string>();
 const assigned=new Map<SourceElement,string>();
 for(const element of missing){
  let id=carried.get(element);
  if(!id){
   do{id=`af-${next++}`;}while(allocated.has(id));
   allocated.add(id);
  }
  seen.add(id);assigned.set(element,id);
  edits.push(element===document.insertedCore?atHeadStart(document,[coreTag(id)]):insertAttribute(html,element,'data-af-id',id));
 }
 html=applyEdits(html,edits);
 const canonical:CanonicalHtmlPage={html,ledger:{allocatedIds:[...allocated],nextNodeId:next},nodeIds:[...seen],...(options.previousHtml&&missing.length?{carry:{carried:carried.size,fresh:missing.length-carried.size}}:{})};
 const shape:HtmlPageShape=recovered&&edits.length?parseSource(html):document;
 declarationsIn(shape);
 // The source index historically inserts in document order. A later write builds its ledger from those rows.
 const indexIds=()=>document.all.flatMap(element=>{
  if(unidentified.has(element))return [];
  const id=assigned.get(element)??attribute(element,'data-af-id');
  return id===null?[]:[id];
 });
 return {canonical,shape,inlineIds,recovered,indexIds};
}

export type HtmlPageShape=Pick<SourceDocument,'elements'|'templateElements'>;
export type HtmlPageAnalysis=ReturnType<typeof analyzeHtmlPage>;

/** Admission reads authored head metadata and references. Canonical validation reads the repaired page. */
export function analyzeHtmlPage(source:string,parsed?:ParsedHtml) {
 const authored=parsed?.source===source?locateSource(parsed):parseSource(source);
 const allocate=canonicalSource(source,authored);
 const admitted=allocate();
 return {
  source,
  canonical:admitted.canonical,
  // Binding refusals belong to the dataset-admission stage, after the other content and metadata checks.
  get declarations(){return declarationsIn(authored);},
  metadata:metadataIn(authored),
  pwa:pwaIn(authored),
  csp:nativeCspDeclarations(authored),
  assets:htmlAssetLinks(authored),
  socialImage:socialPreviewImageDetails(authored.tree),
  forStorage(options:CanonicalHtmlOptions={}) {
   return options.previousHtml||options.ledger||admitted.inlineIds?allocate({...options,preserveInlineIds:true}):admitted;
  },
 };
}

type Parsed=ReturnType<typeof allElements>&{insertedCore?:SourceElement};
/** Inline tags that never carry `data-af-id` inside an editable region (lib/live-regions keeps identities on blocks only). */
const REGION_INLINE=new Set(['a','strong','b','em','i','code']);
/** The inline elements whose nearest `data-af-editable` ancestor is a `rich` or `text` region. */
function regionInlineElements(document:Parsed):Set<SourceElement>{
 const owners=new Map<unknown,SourceElement>();
 for(const element of document.all)if(element.tagName==='template'&&'content' in element)owners.set((element as unknown as {content:unknown}).content,element);
 const parentOf=(element:SourceElement):SourceElement|null=>{const parent=element.parentNode as unknown;if(owners.has(parent))return owners.get(parent)!;return parent&&typeof parent==='object'&&'tagName' in parent?parent as SourceElement:null;};
 const found=new Set<SourceElement>();
 for(const element of document.all){
  if(!REGION_INLINE.has(element.tagName))continue;
  for(let at=parentOf(element);at;at=parentOf(at)){
   const kind=attribute(at,'data-af-editable');
   if(kind===null)continue;
   if(kind==='rich'||kind==='text')found.add(element);
   break;
  }
 }
 return found;
}
interface Counterpart {id:string;tag:string;parent:string;index:number;path:string;text:string;attrs:string;grams?:Map<string,number>;attrGrams?:Map<string,number>}
const SIGNATURE_ATTRIBUTES=['class','src','href','name','type','rel','content','alt','charset','property','data-af','role','aria-label','for','value'];
const textOf=(node:import('./html-source').Element|ParentLike):string=>{let out='';const walk=(n:any)=>{if(out.length>600)return;if(n.nodeName==='#text')out+=n.value;else if(n.childNodes)for(const c of n.childNodes)walk(c);if(n.content)walk(n.content);};walk(node);return out.replace(/\s+/g,' ').trim().slice(0,400);};
type ParentLike={childNodes:unknown[]};
const bigrams=(value:string)=>{const grams=new Map<string,number>();for(let i=0;i<value.length-1;i++){const gram=value.slice(i,i+2);grams.set(gram,(grams.get(gram)??0)+1);}return grams;};
function dice(a:string,b:string,ga:Map<string,number>,gb:Map<string,number>):number{
 if(a===b)return 1;if(a.length<2||b.length<2)return 0;
 let shared=0;for(const [gram,count] of ga)shared+=Math.min(count,gb.get(gram)??0);
 return 2*shared/(a.length-1+b.length-1);
}
/** Structural facts about each element: nearest identified ancestor, index among same-tag siblings, tag path. */
function describe(document:Parsed,idOf:(element:SourceElement)=>string|undefined){
 const owners=new Map<unknown,SourceElement>();
 for(const element of document.all)if(element.tagName==='template'&&'content' in element)owners.set((element as unknown as {content:unknown}).content,element);
 const parentOf=(element:SourceElement):SourceElement|null=>{const parent=element.parentNode as unknown;if(!parent)return null;if(owners.has(parent))return owners.get(parent)!;return parent&&typeof parent==='object'&&'tagName' in parent?parent as SourceElement:null;};
 const indexOf=(element:SourceElement)=>{
  if(element===document.insertedCore)return 0;
  const parent=element.parentNode as unknown as {childNodes?:SourceElement[]}|null;
  let index=document.insertedCore&&parent===document.head&&element.tagName==='script'?1:0;
  for(const sibling of parent?.childNodes??[]){if(sibling===element)return index;if(sibling.tagName===element.tagName)index++;}
  return index;
 };
 const pathOf=(element:SourceElement)=>{const tags=[];for(let at:SourceElement|null=element;at;at=parentOf(at))tags.push(at.tagName);return tags.reverse().join('>');};
 const parentId=(element:SourceElement)=>{for(let at=parentOf(element);at;at=parentOf(at)){const id=idOf(at);if(id!==undefined)return id;if(attribute(at,'data-af-id')===null)return '';}return '';};
 const attrs=(element:SourceElement)=>SIGNATURE_ATTRIBUTES.map(name=>attribute(element,name)??'').join('|').replace(/\|+$/,'');
 return {parentOf,indexOf,pathOf,parentId,attrs};
}
/**
 * Match each element without an ID to its counterpart in the previous version: same tag under the same identified
 * parent with the same or very similar text (or the same position), then a unique exact text, then a similar text at the
 * same tag path. Only previous IDs not already written are reused, each once; unmatched elements get fresh IDs.
 */
function carryForwardIds(previous:Parsed,next:Parsed,taken:ReadonlySet<string>):Map<SourceElement,string>{
 const before=describe(previous,element=>attribute(element,'data-af-id')??undefined);
 const candidates:Counterpart[]=[];
 for(const element of previous.all){const id=attribute(element,'data-af-id');if(id===null)continue;candidates.push({id,tag:element.tagName,parent:before.parentId(element),index:before.indexOf(element),path:before.pathOf(element),text:textOf(element),attrs:before.attrs(element)});}
 const byParent=new Map<string,Counterpart[]>(),byText=new Map<string,Counterpart[]>(),byTag=new Map<string,Counterpart[]>();
 const add=(map:Map<string,Counterpart[]>,key:string,value:Counterpart)=>{const list=map.get(key);if(list)list.push(value);else map.set(key,[value]);};
 for(const candidate of candidates){add(byParent,candidate.parent+'\0'+candidate.tag,candidate);if(candidate.text)add(byText,candidate.tag+'\0'+candidate.text,candidate);add(byTag,candidate.tag,candidate);}
 const used=new Set(taken),carried=new Map<SourceElement,string>(),ids=new Map<SourceElement,string>();
 const after=describe(next,element=>ids.get(element)??attribute(element,'data-af-id')??undefined);
 const similarity=(candidate:Counterpart,text:string,attrs:string,grams:Map<string,number>,attrGrams:Map<string,number>)=>{
  if(candidate.text||text)return dice(candidate.text,text,candidate.grams??=bigrams(candidate.text),grams);
  return attrs===candidate.attrs?1:dice(candidate.attrs,attrs,candidate.attrGrams??=bigrams(candidate.attrs),attrGrams);
 };
 for(const element of next.all){
  const written=attribute(element,'data-af-id');if(written!==null){ids.set(element,written);continue;}
  const tag=element.tagName;let match:Counterpart|undefined;
  if(['html','head','body'].includes(tag))match=byTag.get(tag)?.find(candidate=>!used.has(candidate.id));
  else{
   const text=textOf(element),attrs=after.attrs(element),grams=bigrams(text),attrGrams=bigrams(attrs),index=after.indexOf(element);
   let best=-1;
   for(const candidate of byParent.get(after.parentId(element)+'\0'+tag)??[]){
    if(used.has(candidate.id))continue;const score=similarity(candidate,text,attrs,grams,attrGrams);
    if((score>=0.5||candidate.index===index&&score>=0.25)&&score+(candidate.index===index?0.3:0)>best){best=score+(candidate.index===index?0.3:0);match=candidate;}
   }
   if(!match&&text){const exact=(byText.get(tag+'\0'+text)??[]).filter(candidate=>!used.has(candidate.id));if(exact.length===1)match=exact[0];}
   if(!match){
    const path=after.pathOf(element);let checked=0;
    for(const candidate of byTag.get(tag)??[]){
     if(used.has(candidate.id)||candidate.path!==path)continue;if(++checked>400)break;
     const score=similarity(candidate,text,attrs,grams,attrGrams);if(score>=0.75&&score>best){best=score;match=candidate;}
    }
   }
  }
  if(match){used.add(match.id);ids.set(element,match.id);carried.set(element,match.id);}
 }
 return carried;
}
/** A declared query's name and the link it names; how many a page may declare. */
const DECLARED_NAME=/^[_A-Za-z][_0-9A-Za-z]{0,63}$/,DECLARED_QUERIES_MAX=50;
/** What may follow `default:`: empty, or the database the session opens, as written (`warehouse/finance`); never SQL text. */
const DEFAULT_NAMESPACE=/^(?:[A-Za-z0-9_][A-Za-z0-9_$.:\/-]{0,127})?$/;
const PARAM_TYPES=['text','number','boolean','date'] as const,PARAMS_MAX=20,PARAM_VALUES_MAX=100;
/**
 * A declared query's `data-af-params`: a JSON object naming each parameter a reader may vary, with the type any value
 * of which it takes (`"text"`, `"number"`, `"boolean"`, `"date"`) or the list of values it takes (contracts
 * `HtmlQueryParams`). The server's reader values (`viewer_*`) are never a reader's to vary, nor is a name every object
 * carries (`constructor`, `__proto__`); the map has no prototype, so a name is only ever its own entry.
 */
function declaredParams(query:string,text:string):HtmlQueryParams{
 let raw:unknown;
 try{raw=JSON.parse(text);}catch{throw new Error(`Declared query ${query}: data-af-params is a JSON object`);}
 if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new Error(`Declared query ${query}: data-af-params is a JSON object`);
 const entries=Object.entries(raw);
 if(entries.length>PARAMS_MAX)throw new Error(`Declared query ${query} allows at most ${PARAMS_MAX} parameters`);
 const out:Record<string,HtmlQueryParam>=Object.create(null);
 for(const [name,value] of entries){
  if(!DECLARED_NAME.test(name)||name.startsWith('viewer_')||name in Object.prototype)throw new Error(`Declared query ${query}: parameter ${JSON.stringify(name)} is not one a reader may vary`);
  if(typeof value==='string'&&(PARAM_TYPES as readonly string[]).includes(value)){out[name]={type:value as (typeof PARAM_TYPES)[number]};continue;}
  if(Array.isArray(value)&&value.length&&value.length<=PARAM_VALUES_MAX&&value.every(v=>typeof v==='string'||typeof v==='boolean'||(typeof v==='number'&&Number.isFinite(v)))){out[name]={values:[...value] as (string|number|boolean)[]};continue;}
  throw new Error(`Declared query ${query}: parameter ${name} takes ${PARAM_TYPES.map(type=>`"${type}"`).join(', ')} or a list of at most ${PARAM_VALUES_MAX} values`);
 }
 return out;
}
/** Namespaces are declarations, never inferred from arbitrary network URLs. */
export function htmlPageDeclarations(html:string):HtmlPageDeclarations{
 return declarationsIn(parseSource(html));
}
function declarationsIn(document:HtmlPageShape):HtmlPageDeclarations{
 const datasets:HtmlDatasetLink[]=[];const connections:HtmlDefaultConnectionLink[]=[];const queries:HtmlDeclaredQuery[]=[];const names=new Set<string>();
 for(const element of [...document.elements,...document.templateElements]){
  // A declared query (a live dataset's or the default connection's, checked at publish): its name, the link it runs on,
  // its SQL text and, on the default connection, what a reader may vary in it.
  if(element.tagName==='script'&&(attribute(element,'type')??'').trim().toLowerCase()==='application/sql'&&attribute(element,'data-af-query')!==null){
   const name=attribute(element,'data-af-query')!,link=attribute(element,'data-af-dataset');
   if(!DECLARED_NAME.test(name))throw new Error('A declared query is named data-af-query="NAME" (letters, digits and _)');
   if(!link||!DECLARED_NAME.test(link))throw new Error(`Declared query ${name} names the dataset link it runs on, data-af-dataset="NAME"`);
   if(queries.some(query=>query.name===name))throw new Error(`Two declared queries are named ${name}`);
   if(attribute(element,'src')!==null)throw new Error(`Declared query ${name} is written inline, never loaded from src`);
   const sql=element.childNodes.map(node=>'value' in node?String(node.value):'').join('').trim();
   // Its size is judged at publish with the SQL limits (lib/live-datasets), where the contracts load.
   if(!sql)throw new Error(`Declared query ${name} is one SQL statement`);
   const allowed=attribute(element,'data-af-params');
   queries.push({name,link,sql,...(allowed===null?{}:{params:declaredParams(name,allowed)})});
   if(queries.length>DECLARED_QUERIES_MAX)throw new Error(`A page declares at most ${DECLARED_QUERIES_MAX} queries`);
   continue;
  }
  if(element.tagName!=='link')continue;
  const rel=(attribute(element,'rel')??'').split(/\s+/);
  // A dataset link names one dataset, once.
  if(!rel.includes('af-dataset'))continue;
  const name=attribute(element,'data-af-name');
  if(!name||!/^[_A-Za-z][_0-9A-Za-z]*$/.test(name)||name.startsWith('__'))throw new Error('Invalid namespace');
  if(names.has(name))throw new Error('Duplicate namespace');names.add(name);
  if(names.size>20)throw new Error('Too many namespaces');
  // The install's default connection: `default:` and the namespace (schema, database, dataset) it reads, never pinned.
  const fallback=/^default:(.*)$/s.exec(attribute(element,'href')??'');
  if(fallback){
   if(!DEFAULT_NAMESPACE.test(fallback[1]!))throw new Error('A default-connection href is default: and a database name (letters, digits and _ $ . : / -)');
   if(attribute(element,'data-af-mode')!==null||attribute(element,'data-af-revision')!==null)throw new Error('The default connection is always live: it has no mode or revision');
   connections.push({kind:'default-connection',name,namespace:fallback[1]!});continue;
  }
  const href=attribute(element,'href')??'',datasetId=parseArtifactReference(href,'dataset')?.id;
  if(!datasetId)throw new Error(artifactReferenceProblem(href,'dataset')??'Dataset href must name a dataset by its address, /a/<id>, or the default connection as default:');
  const mode=attribute(element,'data-af-mode')??'live';
  const revision=attribute(element,'data-af-revision');
  if(mode==='live'&&revision===null)datasets.push({kind:'dataset',name,datasetId,mode:'live'});
  else if(mode==='pinned'&&revision&&/^[1-9]\d*$/.test(revision)&&Number.isSafeInteger(Number(revision)))datasets.push({kind:'dataset',name,datasetId,mode:'pinned',revision});
  else throw new Error('Dataset link requires live mode or pinned mode with a valid revision');
 }
 return {datasets,connections,queries};
}
/** The native head supplies listing and share metadata; body content is never executed. */
export function htmlPageMetadata(html:string):HtmlPageMetadata{
 return metadataIn(parseSource(html));
}
function metadataIn(document:SourceDocument):HtmlPageMetadata{
 let title:string|null=null,description:string|null=null;
 for(const element of document.elements){
  let inHead=false;for(let parent=element.parentNode;parent;parent='parentNode' in parent?parent.parentNode:null)if(parent===document.head){inHead=true;break;}
  if(!inHead)continue;
  if(element.tagName==='title'&&title===null){
   const text=element.childNodes.filter(node=>node.nodeName==='#text').map(node=>'value' in node?node.value:'').join('').replace(/\s+/g,' ').trim();title=text||null;
  }
  if(element.tagName==='meta'&&(attribute(element,'name')??'').toLowerCase()==='description'&&description===null)description=attribute(element,'content')?.trim()||null;
 }
 return {title,description};
}

/** Read static head metadata only; scripts and template content never declare install policy. */
export function htmlPwaSettings(html:string):HtmlPwaSettings {
 return pwaIn(parseSource(html));
}
function pwaIn({head,elements}:SourceDocument):HtmlPwaSettings {
 const settings:HtmlPwaSettings={};
 const fields={enabled:'enabled',name:'name','short-name':'shortName',icon:'icon','theme-color':'themeColor','background-color':'backgroundColor'} as const;
 for(const element of elements){
  if(element.tagName!=='meta'||element.parentNode!==head)continue;
  const name=attribute(element,'name'),value=attribute(element,'content');if(!name?.startsWith('artifactbin:pwa-')||value===null)continue;
  const field=fields[name.slice('artifactbin:pwa-'.length) as keyof typeof fields];if(!field)continue;
  if(field==='enabled'){if(value==='true'||value==='false')settings.enabled=value==='true';}
  else if(field==='icon'){const icon=parseArtifactReference(value,'bytes');if(icon)settings.icon=icon.id;}
  else if(field==='themeColor'||field==='backgroundColor'){if(/^#[0-9a-fA-F]{6}$/.test(value))settings[field]=value;}
  else if(value.trim()&&value.length<=(field==='shortName'?30:100))settings[field]=value;
 }
 return settings;
}

const assetAttributes=(element:import('./html-source').Element):string[]=>element.tagName==='img'||element.tagName==='source'?['src']:element.tagName==='video'?['poster']:element.tagName==='a'?['href']:[];
/**
 * Only byte-bearing HTML attributes are asset references; script text is excluded. An artifact's bytes are named
 * `/a/<id>/raw` (the one parser, @artifactbin/utils/artifact-reference). Where a page LOADS them (`img`/`source` src,
 * `video` poster) they are `refs`, admitted at publish or refused. A hyperlink to them is `linkRefs`: admitted when
 * it names bytes the publisher may read, else left a plain link. `<a href="/a/<id>">` is navigation, never either.
 * `misaddressed` says how to fix a loaded value that names an artifact the wrong way (its page address).
 */
export function htmlAssetLinks(html:string|Pick<SourceDocument,'elements'>):HtmlAssetLinks {
 const refs=new Set<string>(),linkRefs=new Set<string>(),imageUrls=new Set<string>(),misaddressed=new Set<string>();
 const document=typeof html==='string'?parseSource(html):html;
 for(const element of document.elements)for(const name of assetAttributes(element)){
  const value=attribute(element,name);if(!value)continue;
  const reference=parseArtifactReference(value,'bytes'),hyperlink=element.tagName==='a';
  if(reference)(hyperlink?linkRefs:refs).add(reference.id);
  else if(hyperlink)continue;
  else if(/^https?:\/\//.test(value))imageUrls.add(value);
  else{const problem=artifactReferenceProblem(value,'bytes');if(problem)misaddressed.add(problem);}
 }
 for(const id of refs)linkRefs.delete(id);
 return {refs:[...refs],linkRefs:[...linkRefs],imageUrls:[...imageUrls],misaddressed:[...misaddressed]};
}
/** A served page's dataset links at their canonical address, `/a/<id>`, however they were written (a slug, a handle,
 * the deprecated alias): presentation only, so whatever reads the served page sees one form. */
export function canonicalDatasetLinks(html:string):string {
 if(!html.includes('af-dataset'))return html;
 const edits:import('./html-source').Edit[]=[];
 for(const element of parseSource(html).elements){
  if(element.tagName!=='link'||!(attribute(element,'rel')??'').split(/\s+/).includes('af-dataset'))continue;
  const href=attribute(element,'href'),id=href?parseArtifactReference(href,'dataset')?.id:undefined,location=element.sourceCodeLocation?.attrs?.href;
  if(id&&location&&href!==`/a/${id}`)edits.push({start:location.startOffset,end:location.endOffset,text:`href="/a/${id}"`});
 }
 return applyEdits(html,edits);
}
/** Presentation-only URL changes leave saved source, identities and downloaded files untouched. `replacement` gives an
 * asset attribute's served value from its written one, or undefined to keep it. */
export function rewriteHtmlAssetUrls(html:string,replacement:ReadonlyMap<string,string>|((value:string)=>string|undefined)):string {
 const next=typeof replacement==='function'?replacement:(value:string)=>replacement.get(value);
 if(typeof replacement!=='function'&&!replacement.size)return html;
 const edits:import('./html-source').Edit[]=[];
 for(const element of parseSource(html).elements)for(const name of assetAttributes(element)){
  const value=attribute(element,name),served=value?next(value):undefined,location=element.sourceCodeLocation?.attrs?.[name];
  if(served!==undefined&&served!==value&&location)edits.push({start:location.startOffset,end:location.endOffset,text:`${name}="${escapeSourceAttribute(served)}"`});
 }
 return applyEdits(html,edits);
}
export { isRuntimeCoreSrc } from './core-script.ts';
export { identifySourceElements } from './source-identities.ts';
