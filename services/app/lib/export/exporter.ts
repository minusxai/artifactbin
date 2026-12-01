/** Export policy and adapters. The DB cache owns refresh coordination; the browser
 * owns readiness/capture/upload; the asset route streams immutable stored images.
 * Routes authorize the artifact before calling this module. */
import sharp from 'sharp';
import {renderSocialPreviewImage} from './social-preview-image.server';
import {loadImage} from '../object-store';
import {referencedArtifactForRow} from '../document-data';
import {Readable} from 'node:stream';
import type {NoElement, RenderRequest, RenderResult as BrowserRenderResult} from '@artifactbin/contracts/browser';
import {ELEMENT_CAPTURE} from '@artifactbin/contracts/browser';
import { AUTH_SECRET, getDb, ASSETS_ORIGIN, EXPORT_INTERNAL_ORIGIN, services } from '../platform';
import {createExportCache,type ExportImage} from './cache';
import {exportAssetUrl} from './assets';
import { createHmac, createHash } from 'node:crypto';
import { ArtifactRow, canReadArtifact, getArtifactById, getArtifactHeaderById, getVersionFor, VERSION_PARAM } from '@/lib/artifacts';
import { writerFor } from '@/lib/artifact-access';
import { ANONYMOUS_ACTOR, type AccessActor } from '@/lib/accounts';
import { datasetReadAccess } from '@/lib/dataset-permissions';
import { approvalRenderState } from '@/lib/query-approvals';
import type { HtmlPageLink } from '@artifactbin/contracts/html-page';
import {
  SOCIAL_PREVIEW_OVERVIEW_GENERATION, parseSocialPreviewCrop, socialPreviewCrop, socialPreviewImage,
  type SocialPreviewCrop,
} from '../document';
import { scriptRenderAllowance } from './script-origins';
import { CARD_HEIGHT, CARD_RENDER_GENERATION, CARD_WIDTH } from '@artifactbin/contracts/og-card';
import { exportReaderActor, mintExportKey, type ExportReader } from './read-key';
import { json } from '../http';
import { objectStore } from '../object-store/index';

const EXPORT_MIME = { png: 'image/png', jpg: 'image/jpeg' } as const;
type ExportFormat = keyof typeof EXPORT_MIME;

/**
 * What the shot covers. 'full' = the whole document, however tall — agents
 * curl this to eyeball a page. 'card' = the document's saved 40:21 social
 * frame; 'preview' = its bounded, editor-only framing overview. The output
 * size lives in lib/export-card.ts, importable without this module's graph.
 */
type ExportCapture = 'full' | 'card' | 'preview';

/** Rendered viewport width; height follows the content (full-page capture). */
const EXPORT_WIDTH = 1200;
const EXPORT_VIEWPORT_HEIGHT = 630; // og card ratio; fullPage grows past it as needed
const RENDER_TIMEOUT_MS = 30_000;
const PAGE_SETTLE_MS = 1500; // live /v pages: charts and embeds hydrate after mount
/** How long to wait before the single re-render (see renderArtifactImage). */
const RENDER_RETRY_MS = 1_000;

const RENDER_FAILED_HINT = 'the page did not load and finish drawing (its data reads, charts and diagrams) before the render deadline; check it with node scripts/check.mjs ID';
/** Bump to invalidate images made by an older capture implementation. */
export const EXPORT_RENDER_GENERATION = 11;


/** `format` value → export format; null when absent or unrecognized. */
export function parseExportFormat(value: string | null): ExportFormat | null {
  return value === 'png' || value === 'jpg' ? value : null;
}

/** `mode` value → capture; ABSENT defaults to 'full', garbage is null (400). */
export function parseExportCapture(value: string | null): ExportCapture | null {
  if (value === null) return 'full';
  return value === 'full' || value === 'card' || value === 'preview' ? value : null;
}

/**
 * `slide` value → 1-based slide index; ABSENT is 0 (the whole document) and
 * anything that is not a positive integer is null (400). A deck is reviewed one
 * slide at a time, and an agent with no way to ask for slide N publishes a
 * throwaway document holding that slide instead — measured, three extra
 * requests and a version row per look.
 */
export function parseExportSlide(value: string | null): number | null {
  if (value === null) return 0;
  return /^[1-9][0-9]*$/.test(value) ? Number(value) : null;
}

/**
 * `element` value → the CSS selector of the one element to photograph; ABSENT is '' (the whole capture) and anything
 * else is null (400). One plain spelling: 1 to ELEMENT_CAPTURE.selectorChars characters of what a selector of ids,
 * classes, attributes, pseudo-classes and combinators is written with — no escapes, no `<`, `/`, braces, `;` or `@`, no
 * control or non-ASCII characters, no edge spaces — since it travels in a URL, a cache key's hash and a refusal's body.
 * Untrusted still: the browser matches it with the page's own querySelector, never as code.
 */
const ELEMENT_SELECTOR = new RegExp(`^(?! )[A-Za-z0-9_\\-#.:\\[\\]="'^$*|~+>,() ]{1,${ELEMENT_CAPTURE.selectorChars}}(?<! )$`);
export function parseExportElement(value: string | null): string | null {
  if (value === null) return '';
  return ELEMENT_SELECTOR.test(value) ? value : null;
}

/**
 * What this shot IS, as a cache segment: the card carries its stage size (so
 * resizing the card spec orphans old entries instead of serving them), a slice
 * carries its slide number, and the whole-document shot carries the renderer
 * generation.
 */
function exportCaptureKey(capture: ExportCapture, slide: number, selection = '', version: number | null = null, element = ''): string {
  // ONE ELEMENT of the page, by its selector's hash (never its text), ADDITIVE like the version below.
  const part = element ? `-el${createHash('sha256').update(element).digest('hex').slice(0, 12)}` : '';
  // Only canonical document selections split the cache, never arbitrary query parameters.
  const pick = selection ? `-p${createHash('sha256').update(selection).digest('hex').slice(0, 12)}` : '';
  /*
   * WHICH VERSION WAS PHOTOGRAPHED, as an ADDITIVE segment — absent, byte for
   * byte, for the head. A shot of `?version=1` and a shot of the document are
   * two pictures under one artifact id and one revision, so they must never
   * share a key; and the head's key must not MOVE, or a deploy orphans every
   * cached export it already has and re-renders the lot.
   */
  const at = version === null ? '' : `-v${version}`;
  if (slide > 0) return `slide-${slide}-g${EXPORT_RENDER_GENERATION}${part}${pick}${at}`;
  if (capture === 'card') return `card-${CARD_WIDTH}x${CARD_HEIGHT}-r${CARD_RENDER_GENERATION}-g${EXPORT_RENDER_GENERATION}${pick}${at}`;
  if (capture === 'preview') return `preview-v${SOCIAL_PREVIEW_OVERVIEW_GENERATION}-g${EXPORT_RENDER_GENERATION}${at}`;
  return `full-g${EXPORT_RENDER_GENERATION}${part}${pick}${at}`;
}

type ExportIdentity = Pick<ArtifactRow, 'id' | 'version'> & Partial<Pick<ArtifactRow, 'edit_id'>>;

/** Repairs rotate edit_id while preserving history's public version numbers. */
function exportRevision(artifact: ExportIdentity): string {
  const edit = artifact.edit_id
    ? `-e${createHash('sha256').update(artifact.edit_id).digest('hex').slice(0, 16)}`
    : '';
  return `${artifact.version}${edit}`;
}

/**
 * WHOSE PICTURE IT IS, as an ADDITIVE segment — absent, byte for byte, for the anonymous audience, whose render any
 * reader of the page may be served. A requester's render read the page's data with THEIR access, so it is kept under
 * their account (or bare token) AND admitted email claim, keyed-hashed: neither identity nor address appears in a cache key.
 */
function audienceSegment(audience: ExportReader | null): string {
  // A group's sign-in: its render read as that group at that level, kept apart from every person's and the other level's.
  if (audience?.principalGroup) return `-a${createHmac('sha256', AUTH_SECRET).update('export-audience/v1\0').update(JSON.stringify([`g:${audience.principalGroup.id}:${audience.principalGroup.role}`, null])).digest('hex').slice(0, 16)}`;
  if (!audience || (!audience.userId && !audience.tokenId)) return '';
  // A person's render while acting (contracts acting) read with a Member's access: kept apart from their own, absent otherwise.
  const who = JSON.stringify([audience.userId ? `u:${audience.userId}` : `t:${audience.tokenId}`, audience.email ?? null, ...(audience.acting ? [`acting:${audience.acting.groupId}:${audience.acting.role}`] : [])]);
  return `-a${createHmac('sha256', AUTH_SECRET).update('export-audience/v1\0').update(who).digest('hex').slice(0, 16)}`;
}

/** Stable output identity; revision freshness is tracked separately in the DB. */
export function exportCacheKey(
  artifact: ExportIdentity,
  format: ExportFormat,
  capture: ExportCapture,
  slide = 0,
  /** The CANONICAL selection token (lib/dataflow/url-values urlSelection), never raw params. */
  selection = '',
  /** The ARCHIVED version this shot is of (`?version=N`), or null for the head. */
  version: number | null = null,
  /** Who the capture read as (see audienceSegment): null for the shared anonymous render. */
  audience: ExportReader | null = null,
  /** The selector of the one element photographed (parseExportElement), or '' for the whole capture. */
  element = '',
): string {
  return `${artifact.id}:${exportCaptureKey(capture, slide, selection, version, element)}${audienceSegment(audience)}:${format}`;
}

const pageLinksOf = (artifact: Partial<Pick<ArtifactRow, 'meta'>>) =>
  (((artifact.meta as { htmlLinks?: HtmlPageLink[] } | undefined)?.htmlLinks) ?? []);

/**
 * WHO THE CAPTURE READS AS: the requester the door admitted, or nobody (the shared render). Nobody asks as nobody;
 * the data tiers render whole under the key whoever asks. A document read by anybody else is rendered with their
 * access, unless it reads no data at all and nobody may read it anyway, whose picture is the same for everyone.
 */
async function exportAudience(artifact: Pick<ArtifactRow, 'id' | 'format'> & Partial<Pick<ArtifactRow, 'meta'>>, reader: AccessActor | undefined): Promise<ExportReader | null> {
  if (artifact.format !== 'html' || !reader || (!reader.userId && !reader.tokenId && !reader.principalGroup)) return null;
  if (!pageLinksOf(artifact).length) {
    const header = await getArtifactHeaderById(artifact.id);
    if (header && await canReadArtifact(header, ANONYMOUS_ACTOR)) return null;
  }
  return exportReaderActor(reader);
}

/**
 * WHAT THE AUDIENCE MAY READ OF THE PAGE'S DATASETS NOW, as a revision segment: each linked dataset's role view
 * through this page (lib/dataset-permissions), hashed. A share revoked, a dataset made private or a rule narrowed
 * moves it, so a stored image is never served after its audience lost what it shows — the page's own revision
 * does not move when a dataset's access does. Empty for a page that links no dataset.
 */
async function datasetAccessRevision(artifact: Pick<ArtifactRow, 'id'> & Partial<Pick<ArtifactRow, 'meta'>>, audience: ExportReader | null): Promise<string> {
  const links = pageLinksOf(artifact).filter((link) => link.kind === 'dataset');
  if (!links.length) return '';
  const actor: AccessActor = audience ? exportReaderActor(audience) : ANONYMOUS_ACTOR;
  const views = await Promise.all(links.map(async (link) => {
    const row = await getArtifactHeaderById(link.datasetId);
    if (!row || row.format !== 'dataset') return [link.datasetId, null];
    const decision = await datasetReadAccess(row, actor, { throughPage: true, pageId: artifact.id });
    return decision.allowed ? [link.datasetId, decision.role, decision.full, decision.tables] : [link.datasetId, false];
  }));
  return `-d${createHash('sha256').update(JSON.stringify(views)).digest('hex').slice(0, 16)}`;
}

export type RenderResult =
  | { ok: true; mime: string; bytes: Buffer }
  | { ok: false; reason: 'unavailable' | 'failed' }
  /** The document has fewer slides than were asked for — a 404 that says how many. */
  | { ok: false; reason: 'no_slide'; slides: number }
  /** The asked-for element was not there to photograph, and why (ELEMENT_CAPTURE). */
  | NoElement;

let cache:Promise<ReturnType<typeof createExportCache>>|undefined;
const sharedCache=()=>cache??=(getDb().then(db=>createExportCache(db)));
class RenderFailure extends Error {
  /** A missing slide or element is the page's answer, not a fault to back off from (./cache): a corrected page re-renders at once. */
  readonly backoff:boolean;
  constructor(readonly result:Exclude<RenderResult,{ok:true}>){super(result.reason);this.backoff=result.reason!=='no_slide'&&result.reason!=='no_element';}
}
/** A browser refusal in the app's vocabulary: a missing slide or element as it is, every other failure unavailable or failed. */
function refusal(result:Exclude<BrowserRenderResult,{ok:true}>):Exclude<RenderResult,{ok:true}>{
  if(result.reason==='no_slide')return {ok:false,reason:'no_slide',slides:result.slides};
  if(result.reason==='no_element')return result.why==='too_large'?{ok:false,reason:'no_element',why:'too_large',width:result.width,height:result.height}:{ok:false,reason:'no_element',why:result.why};
  return {ok:false,reason:result.reason==='unavailable'?'unavailable':'failed'};
}
type ResolvedImage = {ok:true;image:ExportImage} | Exclude<RenderResult,{ok:true}>;

/**
 * WHAT A RENDER WORKS FROM: a live page URL. Every tier renders in the app —
 * a markup document is served as its own page, the data tiers inside the
 * app's measure — so the exporter navigates the real page and shoots an
 * element of it, never the app chrome.
 *
 * The page URL is a THUNK, not a string: it carries a short-lived signed key
 * (lib/export-key.ts), and this render may sit behind a cold browser launch
 * and the serialization queue. Minting at call time let the key die before
 * navigation — and the shot then SUCCEEDED, returning a 200 PNG of a
 * not-found page. Built here, it is always fresh at the moment it is used.
 */
type RenderInput = {
  urlFor: () => string;
  /**
   * What to photograph on that page. A markup document lives in its own frame;
   * the data tiers render as a table, a recipe or an image inside the app's
   * measure. Named by the CALLER, which knows the format — the exporter waiting
   * for a frame that a dataset page never has is a timeout, not a picture.
   */
  target: string;
  /** One element of that surface to photograph alone (parseExportElement); absent, the whole surface. */
  element?: string;
  /**
   * A document with a Helmet script: the module hosts its script loads from (./script-origins), admitted for this
   * render, and its component mounts waited for. Absent or empty: nothing beyond the page's own origin loads.
   */
  scriptOrigins?: string[];
};

/**
 * THE ONE RENDER REQUEST. Everything the browser needs to take this picture
 * and nothing about this product: a URL (carrying its own key), what to shoot
 * on it, and which capture mode. The service answers bytes or a
 * VERDICT — it never throws — and this is the only place those verdicts are
 * turned into the app's own smaller vocabulary.
 *
 * It answers in the SERVICE's four-verdict vocabulary, not the app's three:
 * `navigation` and `failed` both end as a 500, but only ONE of them may be
 * retried, so collapsing them here would quietly re-render every unreachable
 * page. The narrowing happens after that decision, in renderArtifactImage.
 *
 *   ok           → the bytes                → 200
 *   unavailable  → no browser in this image → 503 render_unavailable
 *   navigation   → the page was not reached → 500 render_failed, NOT retried
 *   failed       → it tried and failed      → 500 render_failed, retried once
 *   no_slide     → fewer slides than asked  → 404 slide_not_found + the count
 */
type Shot =
  | { ok: true; mime: string; bytes: Buffer }
  // One member PER reason, so `reason === 'navigation'` narrows: a single
  // member holding a union of reasons does not, and the compiler cannot then
  // see that the retry branch has ruled navigation out.
  | { ok: false; reason: 'unavailable' }
  | { ok: false; reason: 'navigation' }
  | { ok: false; reason: 'failed' }
  | { ok: false; reason: 'no_slide'; slides: number }
  | NoElement;

function renderRequest(
  input: RenderInput,
  format: ExportFormat,
  capture: ExportCapture,
  slide = 0,
  crop?: SocialPreviewCrop,
  timeoutMs = RENDER_TIMEOUT_MS,
): RenderRequest {
  return {
    // The key is minted HERE, at the moment the request goes out — see
    // RenderInput. A key minted earlier can expire while the request waits, and
    // the shot then SUCCEEDS against a 404 page: a 200 PNG of it.
    url: input.urlFor(),
    format,
    ...(format === 'jpg' ? { quality: 85 } : {}),
    viewport: capture === 'card' || capture === 'preview'
      ? { width: CARD_WIDTH, height: CARD_HEIGHT }
      : { width: EXPORT_WIDTH, height: EXPORT_VIEWPORT_HEIGHT },
    // BY NAME, not by position: the page also carries the document's static
    // body (for crawlers), which may itself contain an author's <iframe> —
    // `first()` then measured that frame and cropped every card to its width.
    selector: input.target,
    capture: input.element
      ? { element: input.element, ...(slide > 0 ? { slide } : {}) }
      : slide > 0
      ? { slide }
      : (capture === 'card' || capture === 'preview') && crop
        ? { card: crop }
        : capture,
    // Same-origin requests are the app itself; anything cross-origin is a
    // stray — abort it, which doubles as the CSP discipline for the surface.
    sameOriginOnly: true,
    ...(ASSETS_ORIGIN ? { assetOrigin: ASSETS_ORIGIN } : {}),
    // A script document runs its script for the shot: its module hosts load, and its components get to mount.
    ...scriptRenderAllowance(input.scriptOrigins ?? []),
    settleMs: PAGE_SETTLE_MS,
    timeoutMs,
  };
}

async function renderOnce(input:RenderInput,format:ExportFormat,capture:ExportCapture,slide=0,crop?:SocialPreviewCrop,timeoutMs=RENDER_TIMEOUT_MS):Promise<Shot>{
  const rendered=await services().browser.render({...renderRequest(input,format,capture,slide,crop),timeoutMs});
  if (rendered.ok) {
    // A service that predates element capture photographs the whole surface: never taken, nor stored, for the element.
    if (input.element && !rendered.element) { console.error('[export] render element_unsupported'); return { ok: false, reason: 'unavailable' }; }
    return { ok: true, mime: rendered.mime, bytes: Buffer.from(rendered.bytes) };
  }
  if (rendered.reason === 'no_slide' || rendered.reason === 'no_element') return refusal(rendered) as Shot;
  // Report the verdict without logging signed navigation URLs from service details.
  if (rendered.reason !== 'unavailable') console.error(`[export] render ${rendered.reason}`);
  return { ok: false, reason: rendered.reason };
}

interface ImageOptions {
 pageUrl:()=>string;target:string;scriptOrigins?:string[];capture?:ExportCapture;slide?:number;selection?:string;
 /** One element of the page to photograph alone (parseExportElement). */
 element?:string;
 crop?:SocialPreviewCrop;volatile?:boolean;refresh?:boolean;
 /** Answer with an image of this revision only, never a stored one of another (a reader's refresh). */
 current?:boolean;
 /** The ARCHIVED version being photographed (`?version=N`), absent for the head. */
 version?:number|null;
 /** Who the capture reads as (exportAudience): absent for the shared anonymous render. */
 audience?:ExportReader|null;
 /** What that audience may read of the page's data now (datasetAccessRevision), appended to the revision. */
 access?:string;
 /** An absolute time (ms) the whole answer must be ready by: the render, its retry and a wait on another's render. */
 deadline?:number;
}
/** What is left of the render budget: the default per render, or less when the caller holds a deadline. */
const renderBudget=(deadline?:number)=>deadline===undefined?RENDER_TIMEOUT_MS:Math.max(1,Math.min(RENDER_TIMEOUT_MS,deadline-Date.now()));
async function renderWithRetry(input:RenderInput,format:ExportFormat,capture:ExportCapture,slide=0,crop?:SocialPreviewCrop,deadline?:number):Promise<Shot>{
 const started=Date.now(),budget=renderBudget(deadline);let result=await renderOnce(input,format,capture,slide,crop,budget);
 if(!result.ok&&result.reason==='failed'&&Date.now()-started<=budget/2){
  await new Promise(r=>setTimeout(r,RENDER_RETRY_MS));
  result=await renderOnce(input,format,capture,slide,crop,Math.max(1,budget-(Date.now()-started)));
 }
 return result;
}
async function storeBytes(id:string,bytes:Buffer,format:ExportFormat):Promise<Omit<ExportImage,'id'|'artifact_id'>>{
 const meta=await sharp(bytes).metadata();
 if(!meta.width||!meta.height)throw new Error('Image dimensions missing');
 const object_key=`exports/objects/${id}.${format}`,mime=EXPORT_MIME[format];
 await objectStore().put(object_key,bytes,mime);
 return {object_key,mime,bytes:bytes.length,width:meta.width,height:meta.height};
}
async function resolveArtifactImage(artifact:ExportIdentity,format:ExportFormat,opts:ImageOptions):Promise<ResolvedImage>{
 const capture=opts.capture??'full',slide=opts.slide??0;
 try {
  const image=await (await sharedCache()).read({
   cacheKey:exportCacheKey(artifact,format,capture,slide,opts.selection,opts.version??null,opts.audience??null,opts.element??''),
   artifactId:artifact.id,revision:`${exportRevision(artifact)}${opts.access??''}`,refresh:opts.refresh,current:capture!=='card'||opts.current===true,stable:capture==='card',
   ...(opts.deadline===undefined?{}:{waitMs:renderBudget(opts.deadline)}),
  },async id=>{
   const input={urlFor:opts.pageUrl,target:opts.target,scriptOrigins:opts.scriptOrigins,...(opts.element?{element:opts.element}:{})},store=objectStore(),browser=services().browser;
   if(store.signedUpload&&browser.renderAndUpload){
    const object_key=`exports/objects/${id}.${format}`;
    const upload=await store.signedUpload(object_key,EXPORT_MIME[format]);
    const result=await browser.renderAndUpload({render:renderRequest(input,format,capture,slide,opts.crop,renderBudget(opts.deadline)),upload});
    // An older service's whole-surface upload for an element is never recorded: the object stays unreferenced.
    if(result.ok&&input.element&&!result.element)throw new RenderFailure({ok:false,reason:'unavailable'});
    if(result.ok)return {object_key,mime:result.mime,bytes:result.bytes,width:result.width,height:result.height};
    if(result.reason!=='upload_unavailable')throw new RenderFailure(refusal(result));
    // A mixed-version or unconfigured browser retains the original byte
    // transport. Upload failures themselves never silently switch transports.
   }
   const result=await renderWithRetry(input,format,capture,slide,opts.crop,opts.deadline);
   if(!result.ok)throw new RenderFailure(result.reason==='navigation'?{ok:false,reason:'failed'}:result);
   return storeBytes(id,result.bytes,format);
  });
  return {ok:true,image};
 }catch(error){return error instanceof RenderFailure?error.result:{ok:false,reason:'failed'};}
}
/** Binary adapter used by operations; completed exports are never retained in RAM. */
export async function renderArtifactImage(artifact:ExportIdentity,format:ExportFormat,opts:ImageOptions):Promise<RenderResult>{
 if(opts.volatile){
  const result=await renderWithRetry({urlFor:opts.pageUrl,target:opts.target,scriptOrigins:opts.scriptOrigins,...(opts.element?{element:opts.element}:{})},format,opts.capture??'full',opts.slide,opts.crop,opts.deadline);
  return !result.ok&&result.reason==='navigation'?{ok:false,reason:'failed'}:result;
 }
 const resolved=await resolveArtifactImage(artifact,format,opts);
 if(!resolved.ok)return resolved;
 try {
  const stream=await objectStore().getStream(resolved.image.object_key),chunks:Buffer[]=[];
  for await(const chunk of stream)chunks.push(Buffer.from(chunk));
  return {ok:true,mime:resolved.image.mime,bytes:Buffer.concat(chunks)};
 }catch{return {ok:false,reason:'failed'};}
}
// Each width follows the existing card's cache slot and is replaced when that slot produces a new image.
async function thumbnailResponse(
 card:ExportImage,cacheKey:string,width:number,base:string,delivery:'bytes'|'redirect',
):Promise<Response>{
 try {
  const thumbnail=await (await sharedCache()).read({
   cacheKey:`${cacheKey}:thumbnail-v1-${width}`,
   artifactId:card.artifact_id,revision:card.id,current:true,stable:true,
  },async id=>{
   const source=await objectStore().get(card.object_key);
   const bytes=await sharp(source).resize({width}).jpeg({quality:80}).toBuffer();
   return storeBytes(id,bytes,'jpg');
  });
  return await imageResponse(thumbnail,base,delivery);
 }catch{
  return json({error:'render_unavailable'},503);
 }
}

async function imageResponse(image:ExportImage,base:string,delivery:'bytes'|'redirect'):Promise<Response>{
 if(delivery==='redirect'){
  const asset=new URL(exportAssetUrl(image.id,base));
  // The CLI deliberately refuses cross-origin HTTP grants. Local hosts with
  // an isolated asset hostname deliver bytes through the authorized origin.
  if(asset.protocol==='https:'||asset.origin===new URL(base).origin)
   return new Response(null,{status:302,headers:{location:asset.toString(),'cache-control':'no-store'}});
 }
 const stream=await objectStore().getStream(image.object_key);
 return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>,{headers:{'content-type':image.mime,'cache-control':'no-store','x-content-type-options':'nosniff'}});
}

/**
 * The whole export answer for an ALREADY-AUTHORIZED artifact: parse the
 * caller's format/mode/slide, render, and build the image (or refusal)
 * Response. ONE implementation behind both doors — the `/a/<id>/export` route
 * and the `export_artifact` operation — so caps, error names and cache
 * rules cannot fork. Authorization stays with the CALLER: only a door that
 * has run the read ACL may call this.
 */
export async function exportImageResponse(
  // `source` is here so the SELECTION can be read the way the document itself
  // reads it — through its own declarations. See `selection` below.
  artifact: ExportIdentity & Pick<ArtifactRow, 'format' | 'source'> & Partial<Pick<ArtifactRow, 'meta'>>,
  q: { format?: string | null; mode?: string | null; slide?: string | null; width?: string | null;
    /** One element of the page to photograph alone, by CSS selector (parseExportElement). */
    element?: string | null; crop?: string | null; image?: string | null; search?: string | null; refresh?: string | null;
    /** The caller's reader may EDIT the artifact (the door decided): only then does `refresh` re-render. */
    editor?: boolean;
    /**
     * The ARCHIVED version to photograph (`?version=N`), already AUTHORIZED by
     * the calling door under the served document's own rule
     * (lib/archived-version). Absent — every ordinary export — shoots the head.
     * It splits the cache key and travels on the photographed URL. The signed
     * key is scoped to the ARTIFACT and not to a version, which is why the door
     * and never this module decides who may ask for one.
     */
    version?: number | null;
    /**
     * The requester the calling door ADMITTED (it ran the read ACL). A document's capture reads its data as them —
     * what they may read is what their export shows — and their render is stored as theirs (exportAudience).
     * Absent: nobody, the shared anonymous render.
     */
    reader?: AccessActor;
    /** An absolute time (ms) the answer must be ready by (a bounded delegated call); absent, the render's own deadline and one retry. */
    deadline?: number },
  base: string,
  delivery:'bytes'|'redirect'='bytes',
): Promise<Response> {
  // Default png; anything unrecognized is a client error rather than a
  // surprise format, since this path exists only to produce an image.
  if(q.refresh!=null&&q.refresh!=='1')return json({error:'unknown_refresh'},400);
  // A forced re-render is the editor's to ask for. Anyone else's `refresh=1` asks only for an image of the current
  // revision: the stored one when it is that revision's, never a re-render of an unchanged one.
  const refresh=q.refresh==='1'&&q.editor===true;
  const current=q.refresh==='1'&&!refresh;
  const format = parseExportFormat(q.format ?? 'png');
  if (!format) return json({ error: 'unknown_format', allowed: ['png', 'jpg'] }, 400);
  // Default full page (agents ask for this to see the whole document); 'card'
  // is the saved 1600×840 framing that og:image uses; 'preview' is the private
  // overview used only by editing chrome.
  const capture = parseExportCapture(q.mode ?? null);
  if (!capture) return json({ error: 'unknown_mode', allowed: ['full', 'card', 'preview'] }, 400);
  // One slide of a deck, 1-based. Absent is 0 — the whole document.
  const slide = parseExportSlide(q.slide ?? null);
  if (slide === null) return json({ error: 'unknown_slide', hint: 'slide must be a 1-based slide number, for example ?format=png&slide=2' }, 400);
  if (q.width != null && (format !== 'jpg' || capture !== 'card' || slide > 0 || (q.width !== '480' && q.width !== '960'))) {
    return json({ error: 'unknown_width', hint: 'width must be 480 or 960 on a whole-document card JPEG' }, 400);
  }
  const width = q.width == null ? null : Number(q.width);
  // One chart, tile or section of the page, alone (or within slide N): the full capture's framing, never a card's.
  const element = parseExportElement(q.element ?? null);
  if (element === null || (element && capture !== 'full')) {
    return json({ error: 'unknown_element', hint: element === null
      ? `element must be a CSS selector of at most ${ELEMENT_CAPTURE.selectorChars} characters naming one element of the page by id, class or attribute, for example ?format=png&element=%23orders-chart`
      : 'element captures one element of the whole page; drop mode' }, 400);
  }
  const draftCrop = capture === 'preview' && q.crop ? parseSocialPreviewCrop(q.crop) : null;
  if (capture === 'preview' && q.crop && !draftCrop) {
    return json({ error: 'unknown_crop', hint: 'crop must be x=<px>;y=<px>;width=<px>' }, 400);
  }

  // Full captures honor canonical reader selections; social cards use saved defaults.
  const isDocument = artifact.format === 'html';
  const audience = await exportAudience(artifact, q.reader);
  // Whether the audience reads a query as the page's group (lib/query-approvals) is part of the picture too: an approval
  // granted, ended or no longer holding moves the revision, and no image of another revision answers for such a page.
  const approvalState = () => approvalRenderState(artifact.id, audience ? exportReaderActor(audience) : null);
  const approvals = isDocument ? await approvalState() : { revision: '', current: false, scopeDenied: false };
  if (approvals.scopeDenied) return json({error:'permission_denied'},403);
  const imageOverview = capture === 'preview' && q.image === '1';
  const imageId = isDocument && (capture === 'card' || imageOverview) ? socialPreviewImage(artifact.source ?? '') : null;
  if (imageId) {
    // The caller has authorized the document; resolve its admitted reference
    // in the owner's scope, never by an unrestricted image-id lookup.
    const storedPage = await getArtifactById(artifact.id);
    const archived = storedPage && q.version != null
      ? await getVersionFor(writerFor(storedPage), artifact.id, q.version)
      : null;
    // The renderer accepts a small pixel identity; reference authorization
    // needs the stored owner and the selected publication's admitted refs.
    const page = storedPage && (q.version == null || archived)
      ? { ...storedPage, ...(archived ? {meta: archived.meta} : {}) }
      : null;
    const image = page ? await referencedArtifactForRow(page, imageId) : null;
    if (image?.format === 'image') {
      try {
        const produceCover=async()=>{
          const stored = await loadImage(image);
          if(!stored)throw new Error('Cover unavailable');
          return renderSocialPreviewImage(stored.body,artifact.source??'',format,imageOverview);
        };
        if(imageOverview)return new Response(new Uint8Array(await produceCover()),{headers:{'content-type':EXPORT_MIME[format],'cache-control':'private, no-store','x-content-type-options':'nosniff'}});
        const cacheKey=`${artifact.id}:cover-g${EXPORT_RENDER_GENERATION}:${format}`;
        const cover=await (await sharedCache()).read({
          cacheKey,
          artifactId:artifact.id,revision:`${exportRevision(artifact)}:${image.id}:${exportRevision(image)}`,refresh,current,stable:true,
        },async id=>storeBytes(id,await produceCover(),format));
        const coverDelivery=approvals.current?'bytes':delivery;
        if (width === null) return imageResponse(cover,base,coverDelivery);
        const response=await thumbnailResponse(cover,cacheKey,width,base,coverDelivery);
        if ((await approvalState()).revision !== approvals.revision) {
          await response.body?.cancel();
          return json({error:'render_unavailable'},503);
        }
        return response;
      } catch {
        // A removed or unreadable asset falls back to the saved document crop.
      }
    }
  }
  if (imageOverview) return json({ error: 'image_unavailable' }, 404);

  const version = q.version ?? null;
  const access = (isDocument ? await datasetAccessRevision(artifact, audience) : '') + approvals.revision;
  const options:ImageOptions = {
    ...(q.deadline === undefined ? {} : { deadline: q.deadline }),
    ...(audience ? { audience } : {}),
    ...(access ? { access } : {}),
    refresh,
    ...(current || approvals.current ? { current: true } : {}),
    capture,
    ...(version === null ? {} : { version }),
    ...(draftCrop
      ? { crop: draftCrop, volatile: true }

      : capture === 'card' && isDocument
        ? { crop: socialPreviewCrop(artifact.source ?? '') }
      : {}),
    // The headless browser has no session, so a private page would 404 on
    // itself. Mint a signed, seconds-long key scoped to this artifact —
    // minted only AFTER the caller's ACL admitted the requester, and never a
    // value any reader has seen. It names the audience the capture reads its
    // data as (lib/page-doors): the requester, or nobody for a shared render. Minted lazily (see RenderInput): a key that
    // expires while the request waits produces a 200 PNG of a 404 page.
    // A markup document is photographed from its OWN page (`raw?chrome=0` —
    // the document with none of the reading chrome); the data tiers have no
    // document of their own and render inside the app's <main>.
    pageUrl: () => new URL(
      isDocument
        // `version` rides on the SAME address the document validates it on: the
        // raw route resolves it under the exporter's verified key, so the shot
        // is of that version or it is the uniform 404 — never of the head
        // wearing an archived version's number.
        ? `/a/${artifact.id}/raw?chrome=0&key=${mintExportKey(artifact.id, undefined, undefined, audience ?? undefined)}${version === null ? '' : `&${VERSION_PARAM}=${version}`}`
        : `/a/${artifact.id}?key=${mintExportKey(artifact.id)}`,
      EXPORT_INTERNAL_ORIGIN ?? base,
    ).toString(),
    // BY NAME, not by position: a served document is the page itself.
    target: isDocument ? 'body' : 'main',
    ...(slide > 0 ? { slide } : {}),
    ...(element ? { element } : {}),
  };
  const rendered=options.volatile||capture==='preview'
    ? await renderArtifactImage(artifact,format,{...options,volatile:true})
    : await resolveArtifactImage(artifact,format,options);
  if (!rendered.ok) {
    // A document with fewer slides than asked for is a missing RESOURCE, and
    // the count is the one thing the caller needs to correct itself in one step.
    // None at all is a document whose script drew no slide (it threw, say): named, so it is not mistaken for a render fault.
    if (rendered.reason === 'no_element') return elementRefusal(element, rendered);
    if (rendered.reason === 'no_slide') return json({ error: 'slide_not_found', slides: rendered.slides, ...(rendered.slides === 0 ? { hint: 'the page drew no data-af-slide element by capture time; check its script for errors (node scripts/check.mjs ID)' } : {}) }, 404);
    const unavailable = rendered.reason === 'unavailable';
    // A failed render is a page that did not load, or never finished drawing (a data read, chart or diagram still
    // pending at the deadline): never an image without its data. The caller is told where to look.
    if (unavailable) return json({ error: 'render_unavailable' }, 503);
    return json({ error: 'render_failed', hint: RENDER_FAILED_HINT }, 500);
  }
  // A render or cache lookup can outlast the reader's eligibility. Approved pages deliver under this
  // request's authorization rather than issuing an asset grant that would survive a binding change.
  const imageDelivery=approvals.current?'bytes':delivery;
  const response = 'image' in rendered
    ? width === null
      ? await imageResponse(rendered.image,base,imageDelivery)
      : await thumbnailResponse(rendered.image,exportCacheKey(artifact,format,capture,slide,'',version,audience),width,base,imageDelivery)
    : new Response(new Uint8Array(rendered.bytes), {
      headers: {
        'Content-Type': rendered.mime,
        'X-Content-Type-Options': 'nosniff',
        // Editor overviews are versioned by their caller. Approval renders and draft crops are ephemeral.
        'Cache-Control': draftCrop || approvals.current ? 'private, no-store' : 'private, max-age=86400',
      },
    });
  if (isDocument && (await approvalState()).revision !== approvals.revision) {
    await response.body?.cancel();
    return json({error:'render_unavailable'},503);
  }
  return response;
}

/**
 * WHY THE ELEMENT WAS NOT PHOTOGRAPHED, naming the selector asked for: never a blank image, never a failed render. No
 * match and a match with no size or not visible are missing resources (404); not CSS is the caller's spelling (400); a
 * match past the capture's size is unprocessable as asked (422), with its size and the cap.
 */
function elementRefusal(element: string, refused: NoElement): Response {
  if (refused.why === 'invalid') return json({ error: 'unknown_element', element, hint: `${element} is not a CSS selector the page can match; name the element as its stylesheet would, for example #orders-chart or [data-chart="orders"]` }, 400);
  if (refused.why === 'too_large') return json({ error: 'element_too_large', element, width: refused.width, height: refused.height, max: ELEMENT_CAPTURE.maxCssPx, hint: `${element} is ${refused.width}x${refused.height} CSS px, past the ${ELEMENT_CAPTURE.maxCssPx} px an element capture draws on a side; choose a smaller part of the page, or export the whole page` }, 422);
  return json({ error: 'element_not_found', element, found: refused.why, hint: refused.why === 'none'
    ? `no element of the page matches ${element} once it has drawn; check the selector against the page source (node scripts/read.mjs ID)`
    : `${element} matches an element with no size or that is not visible once the page has drawn; one inside an inactive slide draws with slide=N` }, 404);
}

/**
 * Test hook — drop the render cache and release the browser. The browser is
 * the REGISTERED service's, so this closes whatever is registered (a local
 * Playwright one has a `close`; an HTTP client has nothing to release and does
 * not declare one) rather than a singleton this module owns.
 */
export async function resetExportRenderer(): Promise<void> {
  if(cache)await (await cache).drain();
  cache=undefined;
  await services().browser.close?.();
}
