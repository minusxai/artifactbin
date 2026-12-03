/**
 * <af-markdown>: renders GitHub-flavoured Markdown with code highlighting, copy buttons and
 *   images; raw HTML and a refused link or image show as typed (refusals: one console.warn).
 * Usage: import '@afbin/markdown';  (registers the tags; this .ts is the readable contract)
 * Props: source (property wins over the source attribute, then the initial text);
 *   copy-controls="false" drops the copy buttons; images="off" shows image syntax as typed;
 *   imageAddress (property) picks each image's src: a string, null to draw none (its alt
 *   text), or a Promise of either (a host fetching at another access). Emits no events.
 * Examples:
 *   <af-markdown>## Notes\n- one\n- two</af-markdown>
 * Rules: a newline is a line break; links: http(s), mailto, tel, relative (bare: a scheme or
 *   www.); images: https, relative. Headings 1-3 get id `<id or scope>-heading-<n>`.
 * Styles: Markdown and docs share one stylesheet (markdown-styles.ts); the design system sets
 *   fonts and colours; for one page add a small <style> override such as
 *   `article { line-height: 1.4 }`.
 * Gotchas: the initial text is read once as the source; later edits go through source.
 */
import { registerComponent } from './register-component';
/** Generated output is an `af-markdown-body` root styled by the one Markdown stylesheet
 * (./markdown-styles), the same sheet docs use; copy controls overlay code without changing
 * its layout.
 * Property source takes precedence over the source attribute, then initial literal text. */
export interface MarkdownContract { source: string; copyControls: boolean; images: boolean;
  imageAddress: ImageAddress | null }
/** An image's src as the host decides it: null, a rejection or a throw draw no image. */
export type ImageAddress = (src: string) => string | null | Promise<string | null>;
import { parse, renderHtml, renderHtmlAsync, type Refusal } from '../markdown/display';
import { MARKDOWN_CSS, MARKDOWN_ROOT } from './markdown-styles';
let nextHeadingScope = 0;
/** Only generated output is replaced; the host remains the authored identity. */
export class AfMarkdown extends HTMLElement implements MarkdownContract {
 static observedAttributes = ['source','copy-controls','images'];
 private value: string | undefined;
 private address: ImageAddress | null = null;
 private renders = 0;
 private literalSource = "";
 private output: HTMLDivElement | undefined;
 private scope = `af-markdown-${++nextHeadingScope}`;
 get source(): string { return this.value ?? this.getAttribute('source') ?? this.literalSource; }
 set source(value: string) { this.value=String(value); this.render(); }
 get copyControls(): boolean { return this.getAttribute('copy-controls') !== 'false'; }
set copyControls(value: boolean) { if(value)this.removeAttribute('copy-controls');
   else this.setAttribute('copy-controls','false'); }
 get images(): boolean { return this.getAttribute('images') !== 'off'; }
 set images(value: boolean) { if(value)this.removeAttribute('images');
   else this.setAttribute('images','off'); }
 get imageAddress(): ImageAddress | null { return this.address; }
 set imageAddress(value: ImageAddress | null) {
   this.address=typeof value==='function'?value:null; this.render(); }
 connectedCallback(): void {
for(const key of ['source','copyControls','images','imageAddress'] as const)if(
    Object.prototype.hasOwnProperty.call(this,
    key)){const value=this[key];delete (this as unknown as Record<string,unknown>)[key];
    Object.assign(this,{[key]:value});}
if(!this.output) { this.literalSource=[...this.childNodes].filter(node=>node.nodeType===3).map(
    node=>node.textContent ?? '').join(''); for(const node of [...this.childNodes]) if(
    node.nodeType===3) node.remove(); this.output=this.ownerDocument.createElement('div');
    this.output.className=`mx-markdown ${MARKDOWN_ROOT.slice(1)}`;
    this.append(this.output); }
  this.render();
 }
 attributeChangedCallback(): void { this.render(); }
 private render(): void {
  if(!this.output) return;
  const refused: Refusal[]=[], images=this.images, address=this.address, at=++this.renders;
  const doc=parse(this.source,{images,onRefused:refusal=>{
    if(images||refusal.kind!=='image')refused.push(refusal);}});
  if(refused.length) console.warn(`af-markdown shows as typed: ${refused.map(refusal=>
    refusal.source).join(', ')}`);
  // With the host's rule, the text first (no image yet), then each image as the rule answers.
  this.show(renderHtml(doc,address?{imageAddress:()=>null}:{}));
  if(address)void renderHtmlAsync(doc,{imageAddress:address}).then(html=>{
    if(at===this.renders)this.show(html);});
 }
 private show(html: string): void {
  if(!this.output) return;
  this.output.innerHTML=html;
this.output.querySelectorAll<HTMLElement>('[data-mx-markdown-heading]').forEach(heading=>{
    heading.id=`${this.id || this.scope}-heading-${heading.dataset.mxMarkdownHeading}`;});
if(this.copyControls)this.output.querySelectorAll('pre').forEach(pre=>{const code=pre.querySelector(
    'code'); if(!code) return; const button=this.ownerDocument.createElement('button'); button.type=
    'button'; button.textContent='Copy code'; button.addEventListener('click',()=>{const clipboard=
    this.ownerDocument.defaultView?.navigator.clipboard; if(!clipboard?.writeText){
    button.textContent='Copy unavailable';return;} try {void clipboard.writeText(code.textContent ??
    '').then(()=>{button.textContent='Copied';},()=>{button.textContent='Copy unavailable';});
    } catch {button.textContent='Copy unavailable';}}); pre.append(button);});
 }
}
// The shared Markdown sheet, then this element's own chrome: block display and the copy button.
const markdownStyles=`${MARKDOWN_CSS}
af-markdown{display:block}
af-markdown pre{position:relative}
af-markdown pre button{position:absolute;top:.5rem;right:.5rem;opacity:0;padding:.25rem .5rem;` +
  `color:var(--foreground,CanvasText);background:var(--background,Canvas);` +
  `border:1px solid var(--border,#8888);border-radius:var(--radius-sm,calc(var(--radius,` +
  `.625rem) - .25rem));font:inherit;cursor:pointer}
af-markdown pre:hover button,af-markdown pre:focus-within button{opacity:1}
af-markdown pre button:hover{background:var(--muted,Canvas)}
af-markdown pre button:focus-visible{outline:2px solid var(--ring,Highlight);outline-offset:2px}
`;
registerComponent({
  styleKey: 'af-markdown-styles',
  styles: markdownStyles,
  elements: { 'af-markdown': AfMarkdown },
});
