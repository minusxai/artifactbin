import type {ContentObjects} from '@/lib/object-store';
/** Shared JSON content admission for original artifact create/replace routes.
 * Native pages use `html`: complete HTML, canonicalized under the publication
 * transaction. Data and byte tiers retain their original inputs and authority.
 */
import { Reply, reply, thrownMessage } from '../../http';
import type { StoredContent } from '@/lib/document';
import {analyzeHtmlPage,type HtmlPageAnalysis} from '@/lib/html-page';
import type {ParsedHtml} from '@/lib/html-page/html-source';
import {STORY_TEMPLATE_NAMES} from '@/lib/validation';
import { ingestDataset, IngestError } from '@/lib/data-ingest';
import { ingestImageFromUrl } from '@/lib/publish/ingest/image';
import { ingestPdfFromUrl } from '@/lib/publish/ingest/pdf';
import { publishDataset, publishVizRecipe, publishImage, publishPdf, publishFile } from '@/lib/datasets';


import { DATA_CONTENT_FIELDS, TEXT_CONTENT_FIELDS } from '@artifactbin/contracts/artifact-format';
import { MAX_DOCUMENT_BYTES } from '@artifactbin/contracts/document-update';


function tooLarge(value: string): Reply | null {
  if (Buffer.byteLength(value, 'utf8') > MAX_DOCUMENT_BYTES) {
    return reply({ error: 'too_large', maxBytes: MAX_DOCUMENT_BYTES }, 413);
  }
  return null;
}

/** "https://x.com/a/team-logo.png?v=2" → "team-logo" — a serviceable default title. */
const imageTitleFromUrl = (url: string): string | null => {
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop() ?? '';
    const name = decodeURIComponent(last).replace(/\.[a-z0-9]+$/i, '').trim();
    return name || null;
  } catch { return null; }
};

export interface ContentInputCtx {
  objects?: ContentObjects;
  prepareDataset?: (input:unknown,objects?:ContentObjects)=>Promise<StoredContent|Reply>;
  /** The authored parse can already be available from portable and bundle admission. */
  authored?: ParsedHtml;
  /**
   * MAY THIS BODY MAKE A FOLDER — true only where a row is being CREATED.
   *
   * `format: 'folder'` is the one body with no content field, and read on a
   * REPLACE it means "become a folder": measured on main, a plain
   * `PUT {"format":"folder"}` at any document answered 200, emptied its source
   * and filed the row in the folders partition — a document's whole content
   * gone, with no content field in the body to say so. A replace never changes
   * a row's format (lib/artifact-wire holds the other half of the rule, for a
   * folder that must stay one), so the arm is off unless a caller says
   * otherwise, and a replace that names the format then gets the ordinary
   * one-of refusal for a body carrying no content.
   */
  creating?: boolean;
  /** Resolve an artifact reference (`/a/<id>`) against the caller's own artifacts. Absent ⇒ ref checks skipped (preview). */
  loadRef?: import('@/lib/datasets').ServerRefLoader;
  /**
   * "Is the caller already over their stored-byte quota?" — asked BEFORE a
   * tier stores something large, and answered by lib/asset-quota under the
   * caller's identity (account-keyed for a claimed token, token-keyed for an
   * anonymous one). Absent ⇒ nothing is charged (preview: a draft that
   * previews stores nothing, so there is nothing to bill).
   *
   * A closure rather than a token id: this
   * module has no business knowing who is publishing, only whether the door
   * is open. It is a PRE-check and not a reservation — an account a byte under
   * the cap stores its file and is refused the next one, which is the same
   * rule importWebAsset ships.
   *
   * And by its ABSENCE it is what tells the BYTE tiers they are being
   * previewed. Every other member above degrades to "do less"; the PDF and
   * image tiers cannot, because storing the bytes IS publishing one, so they
   * refuse by name instead (`*_not_previewable`, below).
   */
  overByteQuota?: () => Promise<boolean>;
}

export async function parseContentInput(body: Record<string, unknown>, ctx: ContentInputCtx = {}): Promise<(StoredContent & {htmlPage?:HtmlPageAnalysis}) | Reply> {
  if(['markup','jsx','markdown','document_update'].some(key=>Object.hasOwn(body,key)))return reply({error:'native_html_required',hint:'Publish a complete HTML document in the html field.'},400);

  const textPresent = TEXT_CONTENT_FIELDS.filter(
    (k) => typeof body[k] === 'string' && (body[k] as string).length > 0,
  );
  // Data tiers carry structured payloads, not strings.
  const dataPresent = DATA_CONTENT_FIELDS.filter((k) => body[k] !== undefined && body[k] !== null);
  const present = [...textPresent, ...dataPresent];
  /*
   * A FOLDER IS THE ONE BODY WITH NO CONTENT, and it stays that way: its page
   * is a listing computed from the row, so there is nothing to store and
   * nothing to serve. A body that names the format AND sends content is still
   * the one-of refusal — it is asking for two things.
   */
  if (ctx.creating && body.format === 'folder' && present.length === 0) {
    return { format: 'folder', source: '', meta: {}, derivedTitle: null };
  }
  if (body.program !== undefined || body.format === 'program') return reply({error:'unsupported_format'},400);
  if (present.length !== 1) return reply({ error: 'one_of_html_dataset_viz_image_pdf_file' }, 400);
  const kind = present[0];
  if(kind==='html'){
    const source=String(body.html);
    const size=tooLarge(source);if(size)return size;
    try{
      const htmlPage=analyzeHtmlPage(source,ctx.authored);
      const {csp,metadata,pwa,assets,socialImage}=htmlPage;
      if(!csp.ok)return reply({error:'invalid_csp',details:csp.errors.map(error=>error.message)},400);
      const imageId=socialImage.id;
      if(socialImage.value!==null&&!imageId)return reply({error:'invalid_social_preview_image'},400);
      const refs:Array<{id:string;kind:string}>=[];
      if(imageId){
        const image=await ctx.loadRef?.(imageId);
        if(ctx.loadRef&&image?.format!=='image')return reply({error:'invalid_social_preview_image'},400);
        refs.push({id:imageId,kind:'image'});
      }
      if(pwa.icon&&ctx.loadRef){const icon=await ctx.loadRef(pwa.icon);if(icon?.format!=='image')return reply({error:'invalid_refs'},400);if(!refs.some(ref=>ref.id===pwa.icon))refs.push({id:pwa.icon,kind:'image'});}
      if(assets.misaddressed.length)return reply({error:'invalid_refs',details:assets.misaddressed},400);
      if(assets.refs.length+assets.linkRefs.length>128)return reply({error:'invalid_refs'},400);
      for(const id of assets.refs){if(refs.some(ref=>ref.id===id))continue;const asset=await ctx.loadRef?.(id);if(ctx.loadRef&&(!asset||!['image','file','pdf'].includes(asset.format)))return reply({error:'invalid_refs'},400);if(asset)refs.push({id,kind:asset.format});}
      // A hyperlink to bytes is admitted when the publisher may read them; any other target stays a plain link.
      for(const id of assets.linkRefs){if(refs.some(ref=>ref.id===id))continue;const asset=await ctx.loadRef?.(id);if(asset&&['image','file','pdf'].includes(asset.format))refs.push({id,kind:asset.format});}
      // The page's starter kind (`doc`: a page that is one editable region, opened for its editors on load). A replace
      // carries the stored one unless the body names another (lib/publish requests), so an agent's write keeps a doc a doc.
      const template=(STORY_TEMPLATE_NAMES as readonly unknown[]).includes(body.template)?{template:body.template as string}:{};
      return {format:'html',source,htmlPage,meta:{refs,htmlCsp:csp.extensions,...template},derivedTitle:metadata.title,derivedDescription:metadata.description};
    }
    catch(error){return reply({error:'invalid_html',details:[thrownMessage(error,'Invalid HTML')]},400);}
  }

  if (kind === 'file') {
    if (!ctx.overByteQuota) return reply({ error: 'file_not_previewable', details: ['Upload the file with POST /api/artifacts.'] }, 400);
    if (await ctx.overByteQuota()) return reply({ error: 'quota_exceeded' }, 403);
    return publishFile(body.file, ctx.objects);
  }
  // `dataset` accepts a JSON array (what an agent hand-writes) OR raw CSV text
  // (what a file or a sheet actually contains); `sheetUrl` fetches a public
  // Google Sheet. All three converge on the same rows — see lib/data-ingest.
  // A definition (lib/datasets CatalogInput) is an object or its JSON text. Text
  // in the retired `<Dataset>` markup goes there too, to be refused by name
  // rather than ingested as a one-column CSV.
  const definitionText=typeof body.dataset==='string'&&/^\s*(?:\{|<Dataset\b)/.test(body.dataset);
  const datasetDefinition=body.dataset&&typeof body.dataset==='object'&&!Array.isArray(body.dataset)||definitionText;
  if (kind === 'dataset' && datasetDefinition) {
    return ctx.prepareDataset ? ctx.prepareDataset(body.dataset, ctx.objects) : reply({error:'dataset_not_previewable',details:['Use the dataset preview endpoint']},400);
  }
  if (kind === 'dataset' || kind === 'sheetUrl' || kind === 'csvUrl') {
    const source =
      kind === 'sheetUrl' ? { kind: 'sheetUrl' as const, url: String(body.sheetUrl) }
      : kind === 'csvUrl' ? { kind: 'csvUrl' as const, url: String(body.csvUrl) }
      : typeof body.dataset === 'string' ? { kind: 'csv' as const, text: body.dataset }
      : null;
    if (!source) return await publishDataset(body, body.dataset, ctx.objects); // already-typed JSON rows
    try {
      // Declared columns win over the sniffer — see lib/data-ingest/coerce.ts.
      const declared = Array.isArray(body.columns) ? (body.columns as { name: string; type: string }[]) : [];
      const ingested = await ingestDataset(source, declared);
      return await publishDataset({ ...body, __totalRows: ingested.totalRows, __truncated: ingested.truncated }, ingested.rows, ctx.objects);
    } catch (error) {
      if (error instanceof IngestError) return reply({ error: 'invalid_dataset', code: error.code, details: [error.message] }, 400);
      throw error;
    }
  }
  /*
   * THE IMAGE TIER, BOTH SHAPES — the upload and the URL import — behind one
   * gate, because the cost is the same object either way.
   *
   * NO HOOK, NO TIER. `/api/preview` promises that a draft persists nothing,
   * and this is the tier that cannot keep it: storing the bytes IS publishing
   * an image, and the object would then exist with no artifact row naming it —
   * THE DB IS THE ONLY INDEX, so nothing could ever find it again, bill it, or
   * delete it. Any credential could have filled the disk a few megabytes at a
   * time. So a caller with no quota to charge is refused BY NAME rather than
   * quietly given the tier for free. It costs the product nothing: the only
   * caller of /api/preview here is the editor's draft-CSS compile, which sends
   * `markup` (its data re-run goes to /api/query), and the docs never teach the
   * route. The PDF tier answers `pdf_not_previewable` to the same question.
   *
   * Asked BEFORE the fetch, so a caller over their cap cannot spend our
   * bandwidth either — and so a preview is not an image-fetch primitive.
   */
  if (kind === 'image' || kind === 'imageUrl') {
    if (!ctx.overByteQuota) {
      return reply({
        error: 'image_not_previewable',
        details: ['an image cannot be previewed — previewing stores nothing, and storing the bytes IS publishing it. POST it to /api/artifacts instead.'],
      }, 400);
    }
    if (await ctx.overByteQuota()) {
      return reply({ error: 'quota_exceeded', details: ['this account is over its stored-byte quota — delete assets you no longer need'] }, 403);
    }
    if (kind === 'imageUrl') {
      const ingested = await ingestImageFromUrl(String(body.imageUrl), ctx.objects);
      if (ingested instanceof Reply) return ingested;
      return { ...ingested, derivedTitle: typeof body.title === 'string' ? null : imageTitleFromUrl(String(body.imageUrl)) };
    }
    return await publishImage(body, body.image as string, ctx.objects);
  }
  /*
   * THE ONE PLACE THE BYTE QUOTA IS CHARGED at this door, and it guards both
   * PDF shapes at once — the upload and the import — because the cost is the
   * same upload cap either way. Asked BEFORE the fetch, so a caller over their cap
   * cannot spend our bandwidth either.
   *
   * NO HOOK, NO TIER, for the reason written out over the image tier above —
   * with the same per-upload default. The two tiers refuse identically
   * because they are the same failure: an object stored with no artifact row
   * naming it, in an app where THE DB IS THE ONLY INDEX.
   */
  if (kind === 'pdf' || kind === 'pdfUrl') {
    if (!ctx.overByteQuota) {
      return reply({
        error: 'pdf_not_previewable',
        details: ['a pdf cannot be previewed — previewing stores nothing, and storing the file IS publishing it. POST it to /api/artifacts instead.'],
      }, 400);
    }
    if (await ctx.overByteQuota()) {
      return reply({ error: 'quota_exceeded', details: ['this account is over its stored-byte quota — delete assets you no longer need'] }, 403);
    }
    if (kind === 'pdfUrl') {
      const ingested = await ingestPdfFromUrl(String(body.pdfUrl), ctx.objects);
      if (ingested instanceof Reply) return ingested;
      return { ...ingested, derivedTitle: typeof body.title === 'string' ? null : imageTitleFromUrl(String(body.pdfUrl)) };
    }
    return await publishPdf(body, body.pdf as string, ctx.objects);
  }
  if (kind === 'viz') return publishVizRecipe(body, body.viz);
  return reply({error:'unsupported_content'},400);
}
