/**
 * <af-embed>: another published page shown inside this one, signed out and read-only.
 * Usage: import '@afbin/embed';  (registers the tag; this .ts is the readable contract)
 * Props: href ("/a/ID", the page to show); title (optional: the card's and the frame's name);
 *   state (read-only: loading|ready|card).
 * Examples:
 *   <af-embed href="/a/Ab3xK9" title="Q3 revenue"></af-embed>
 * Gotchas: GUEST-ONLY. The page is shown as a signed-out visitor sees it, on its own origin:
 *   a public or unlisted page shows; a private page, one shared only with people or groups, or
 *   a missing one shows a card with the title and an "Open page" link instead (signed-in
 *   readers open it there). Inside, its sql reads what its datasets let anonymous readers
 *   read, and nothing writes: no comments, uploads or edits. Its height follows its content
 *   (at most 20000 px) and its colour mode this page's. An embedded page's own af-embed, a
 *   download, a publishing host and more than 20 embeds on one page show the card. Neither page's
 *   scripts can reach the other.
 */
import { registerComponent, type ComponentDescriptor } from './register-component';
import {
  EMBED_LIMIT, EMBED_READY_MS, embedHeight, embedOrigin, embeddedId, embedStyles, ownId,
} from './embed-model';

export type EmbedState = 'loading' | 'ready' | 'card';
/** Embeds this page frames now (the rest draw cards past EMBED_LIMIT). */
const framing = new Set<AfEmbed>();
/** Its own origin, scripts, forms (form-action 'none' sends none), new tabs; no top navigation. */
const SANDBOX = ['allow-scripts', 'allow-same-origin', 'allow-forms', 'allow-popups',
  'allow-popups-to-escape-sandbox'].join(' ');

export class AfEmbed extends HTMLElement {
  static observedAttributes = ['href', 'title'];
  private frame: HTMLIFrameElement | null = null;
  private origin = '';
  private timer: ReturnType<typeof setTimeout> | undefined;
  private modes: MutationObserver | null = null;
  private current: EmbedState = 'card';
  get href(): string | null { return this.getAttribute('href'); }
  set href(value: string | null) {
    if (value === null) this.removeAttribute('href'); else this.setAttribute('href', value);
  }
  get state(): EmbedState { return this.current; }

  connectedCallback(): void { this.render(); }
  disconnectedCallback(): void { this.stop(); }
  attributeChangedCallback(): void { if (this.isConnected) this.render(); }

  private get root(): HTMLElement { return this.ownerDocument.documentElement; }
  private get app(): string {
    return this.root.getAttribute('data-af-embed-app') || this.ownerDocument.location.origin;
  }
  private mode(): 'dark' | 'light' | null {
    const dark = this.root.getAttribute('data-af-dark');
    return dark === 'true' ? 'dark' : dark === 'false' ? 'light' : null;
  }

  private render(): void {
    this.stop();
    const app = this.app, id = embeddedId(this.href, app), where = this.ownerDocument.location;
    if (!id) {
      console.warn('af-embed: href must name a page as "/a/ID"', this.href);
      return this.card(null, 'af-embed needs href="/a/ID".');
    }
    // Only a document on its own origin frames an embed: never inside one, a copy or itself.
    const frames = this.root.getAttribute('data-af-embeds') === 'frame';
    if (!frames || ownId(where) === id || framing.size >= EMBED_LIMIT) {
      return this.card(id, 'Open it to see it.');
    }
    this.origin = embedOrigin(id, where);
    const frame = this.ownerDocument.createElement('iframe');
    const mode = this.mode();
    frame.src = `${this.origin}/${mode ? `?mx-mode=${mode}` : ''}`;
    frame.title = this.getAttribute('title') || 'Embedded page';
    frame.setAttribute('loading', 'lazy');
    frame.referrerPolicy = 'no-referrer';
    frame.setAttribute('sandbox', SANDBOX);
    frame.setAttribute('allow', '');
    frame.dataset.slot = 'embed-frame';
    frame.addEventListener('load', this.onLoad);
    this.card(id, 'Loading…', 'loading');
    this.append(frame);
    this.frame = frame;
    framing.add(this);
    this.ownerDocument.defaultView?.addEventListener('message', this.onMessage);
    this.modes = new MutationObserver(() => this.sendMode());
    this.modes.observe(this.root, { attributes: true, attributeFilter: ['data-af-dark'] });
  }

  /** The card: the title, a note and the page's own address on the app, in a new tab. */
  private card(id: string | null, note: string, state: EmbedState = 'card'): void {
    this.current = state;
    this.dataset.state = state;
    const doc = this.ownerDocument, card = doc.createElement('div');
    card.dataset.slot = 'embed-card';
    const title = doc.createElement('span');
    title.dataset.slot = 'embed-title';
    title.textContent = this.getAttribute('title') || 'Embedded page';
    const text = doc.createElement('span');
    text.dataset.slot = 'embed-note';
    text.textContent = note;
    card.append(title);
    if (id) {
      const open = doc.createElement('a');
      open.dataset.slot = 'embed-open';
      open.href = new URL(`/a/${id}`, this.app).href;
      open.target = '_blank';
      open.rel = 'noopener noreferrer';
      open.textContent = 'Open page';
      card.append(open);
    }
    card.append(text);
    this.replaceChildren(card);
  }

  private onLoad = (): void => {
    clearTimeout(this.timer);
    if (this.current !== 'loading') return;
    this.timer = setTimeout(() => this.unavailable(), EMBED_READY_MS);
  };

  private onMessage = (event: MessageEvent): void => {
    const frame = this.frame;
    if (!frame || event.source !== frame.contentWindow || event.origin !== this.origin) return;
    const data = event.data as { type?: unknown; state?: unknown; height?: unknown } | null;
    if (!data || typeof data !== 'object' || data.type !== 'af-embed') return;
    if (data.state === 'unavailable') return this.unavailable();
    const height = data.state === 'ready' ? embedHeight(data.height) : null;
    if (height === null) return;
    clearTimeout(this.timer);
    frame.style.height = `${height}px`;
    if (this.current !== 'ready') {
      this.current = 'ready';
      this.dataset.state = 'ready';
      this.sendMode();
    }
  };

  private sendMode(): void {
    const mode = this.mode(), target = this.frame?.contentWindow;
    if (!mode || !target || this.current !== 'ready') return;
    target.postMessage({ type: 'af-embed-mode', mode }, this.origin);
  }

  private unavailable(): void {
    const id = embeddedId(this.href, this.app);
    this.stop();
    this.card(id, "This page can't be shown here.");
  }

  private stop(): void {
    clearTimeout(this.timer);
    this.modes?.disconnect();
    this.modes = null;
    this.ownerDocument.defaultView?.removeEventListener('message', this.onMessage);
    this.frame?.removeEventListener('load', this.onLoad);
    this.frame = null;
    framing.delete(this);
  }
}

/** Registration descriptor (tag + stylesheet) applied on import; exported for tests. */
export const embedComponent: ComponentDescriptor = {
  styleKey: 'af-embed-styles', styles: embedStyles,
  elements: { 'af-embed': AfEmbed },
};
registerComponent(embedComponent);
