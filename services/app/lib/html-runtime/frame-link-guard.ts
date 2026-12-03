/**
 * THE FRAME'S LINK GUARD — what the browser's own menu on a link (Open in new tab, Copy link) and a drag of one read, in a
 * framed document whose host gave its links a query (contract FrameLinks `search`: a mount shown at a lower access, whose
 * links must never open the app at the reader's own).
 *
 * Installed by the runtime's core entry beside the frame door (./frame-door), BEFORE the author's script exists: its
 * capture listeners on the window are the first a `contextmenu` or `dragstart` reaches, so no listener of the page's can
 * stop one before it, and every primitive it uses is captured now, so a page that later patches `setAttribute`,
 * `composedPath`, `URL` or `MutationObserver` changes nothing here.
 *
 *  · Until the host attaches, its query is unknown: the menu and a drag on any app link are refused.
 *  · Attached without a query: nothing; the browser's menu is the browser's.
 *  · With one: on a link to one of the app's documents (its address, its pretty alias or a profile; an HTML, area or SVG
 *    link, editable or not) the link's address becomes the app's with each of the query's parameters set, and a drag
 *    carries that address; on any other app link the menu and the drag are refused. So is a link the guard cannot read: in
 *    a closed shadow root (each one the page attaches is noted, through `attachShadow` as captured here).
 *  · While the menu opens, the page's own listeners run after the guard's: if the page changes a link meanwhile (the
 *    link's address set back, any link's address changed, a link put in or taken out), the menu or drag is refused. The
 *    page never has the last word: at worst there is no menu.
 *  · A same-origin frame the page inserts gets the same listeners, on its window as it is inserted and again on its load.
 *
 * An app link is what ./frame-links follows: http(s), on the document's own origin (where no app page lives) or the app's,
 * not a `#hash` within this document. What it cannot reach: a frame the page sandboxes onto an opaque origin (its events
 * never reach this window), and a page writing an address to the clipboard or a drag of an element that is not a link
 * (`setData`), which hold whatever the page wrote.
 *
 * Framework-free and value-free: it is part of the core (lib/html-runtime/build.server).
 */
import type { FrameLinks } from '@/lib/html-reader/contract';

/** One of the app's documents: its address, its pretty alias or a profile (the paths a host's `search` can be carried on). */
export const APP_DOCUMENT_PATH = /^\/(?:a\/[A-Za-z0-9_-]{1,64}(?:\/edit)?|@[a-z0-9_]+(?:\/[^/?#]+)?)\/?$/;

export interface FrameLinkGuard {
  /** The host attached, saying this of its links (FrameBridgeAttach `links`). */
  attach(links: FrameLinks | undefined): void;
  dispose(): void;
}

type State = { kind: 'pending' } | { kind: 'open' } | { kind: 'search'; pairs: [string, string][] };

export function guardFrameLinks(win: Window, appOrigin: string): FrameLinkGuard {
  const apply = Reflect.apply;
  const W = win as unknown as typeof globalThis;
  /** An accessor's getter, from the nearest prototype that defines it. */
  const get = (proto: object | null, name: string): () => unknown => Object.getOwnPropertyDescriptor(proto!, name)?.get ?? get(Object.getPrototypeOf(proto), name);
  const EventProto = W.Event.prototype, ElementProto = W.Element.prototype, NodeProto = W.Node.prototype, UrlProto = W.URL.prototype;
  const preventDefault = EventProto.preventDefault, composedPath = EventProto.composedPath;
  const getAttribute = ElementProto.getAttribute, setAttribute = ElementProto.setAttribute, hasAttribute = ElementProto.hasAttribute;
  const querySelectorAll = ElementProto.querySelectorAll, attachShadow = ElementProto.attachShadow;
  const localNameOf = get(ElementProto, 'localName'), baseOf = get(NodeProto, 'baseURI'), rootOf = NodeProto.getRootNode;
  const listen = W.EventTarget.prototype.addEventListener, unlisten = W.EventTarget.prototype.removeEventListener;
  const Url = W.URL, Params = W.URLSearchParams, exec = W.RegExp.prototype.exec;
  const protocolOf = get(UrlProto, 'protocol'), originOf = get(UrlProto, 'origin'), pathOf = get(UrlProto, 'pathname');
  const searchOf = get(UrlProto, 'search'), hashOf = get(UrlProto, 'hash'), hrefOf = get(UrlProto, 'href'), paramsOf = get(UrlProto, 'searchParams');
  const setParam = Params.prototype.set, eachParam = Params.prototype.forEach;
  const Observer = W.MutationObserver, observe = Observer.prototype.observe, disconnect = Observer.prototype.disconnect;
  const setTimer = W.setTimeout;
  const modeOf = get(W.ShadowRoot.prototype, 'mode'), frameWindowOf = get(W.HTMLIFrameElement.prototype, 'contentWindow');
  const dataOf = W.DragEvent ? get(W.DragEvent.prototype, 'dataTransfer') : null, setData = W.DataTransfer?.prototype.setData;
  const Seen = W.WeakSet, add = Seen.prototype.add, has = Seen.prototype.has;
  const closed = new Seen<object>(), guarded = new Seen<object>();
  const matches = (re: RegExp, text: string) => apply(exec, re, [text]) !== null;

  let state: State = { kind: 'pending' };

  // Every closed shadow root the page attaches: a link in one is out of reach, so a menu over it is refused.
  const noted = function attachShadowNoted(this: Element, init: ShadowRootInit): ShadowRoot {
    const root = apply(attachShadow, this, [init]) as ShadowRoot;
    if (apply(modeOf, root, []) === 'closed') apply(add, closed, [this]);
    return root;
  };
  ElementProto.attachShadow = noted;

  /** The link an event landed in (HTML, area or SVG), `hidden` when it landed in a closed shadow root, or null. */
  const linkOf = (event: Event): Element | 'hidden' | null => {
    const path = apply(composedPath, event, []) as EventTarget[];
    for (let i = 0; i < path.length; i++) {
      let name: string;
      try { name = apply(localNameOf, path[i], []) as string; } catch { continue; }
      if ((name === 'a' || name === 'area') && (apply(hasAttribute, path[i], ['href']) || apply(hasAttribute, path[i], ['xlink:href']))) return path[i] as Element;
      if (i === 0 && apply(has, closed, [path[i]])) return 'hidden';
    }
    return null;
  };
  /** The app path (pathname, query, hash) a link leads to, or null when it is not the app's (see the header). */
  const appPathOf = (link: Element): string | null => {
    const raw = (apply(getAttribute, link, ['href']) ?? apply(getAttribute, link, ['xlink:href'])) as string | null;
    if (raw === null || matches(/^\s*#/, raw)) return null;
    let url: URL, here: URL;
    try { url = new Url(raw, apply(baseOf, link, []) as string); here = new Url(win.location.href); } catch { return null; }
    const protocol = apply(protocolOf, url, []), origin = apply(originOf, url, []), own = apply(originOf, here, []);
    if ((protocol !== 'http:' && protocol !== 'https:') || (origin !== appOrigin && origin !== own)) return null;
    const path = apply(pathOf, url, []) as string, search = apply(searchOf, url, []) as string, hash = apply(hashOf, url, []) as string;
    if (origin === own && path === apply(pathOf, here, []) && search === apply(searchOf, here, []) && hash) return null;
    return path + search + hash;
  };
  /** The app's address of a document path with the host's query set, or null for any other app path. */
  const carriedHref = (path: string, pairs: [string, string][]): string | null => {
    const url = new Url(path, appOrigin);
    if (!matches(APP_DOCUMENT_PATH, apply(pathOf, url, []) as string)) return null;
    const params = apply(paramsOf, url, []);
    for (let i = 0; i < pairs.length; i++) apply(setParam, params, pairs[i]!);
    return apply(hrefOf, url, []) as string;
  };

  // While a menu opens on a carried link: any change the page makes to the document puts the address back and refuses it.
  let armed: { link: Element; href: string; event: Event } | null = null;
  /** A node that is, or holds, a link: one the page put in or took out while the menu opens. */
  const holdsLink = (node: Node): boolean => {
    let name: string;
    try { name = apply(localNameOf, node, []) as string; } catch { return false; }
    return name === 'a' || name === 'area' || (apply(querySelectorAll, node, ['a,area']) as NodeList).length > 0;
  };
  const watcher = new Observer((records: MutationRecord[]) => {
    if (!armed) return;
    let changed = false;
    for (let r = 0; r < records.length && !changed; r++) {
      const record = records[r]!;
      if (record.type === 'attributes') { changed = true; break; }
      const added = record.addedNodes, removed = record.removedNodes;
      for (let n = 0; n < added.length; n++) if (holdsLink(added[n]!)) changed = true;
      for (let n = 0; n < removed.length; n++) if (holdsLink(removed[n]!)) changed = true;
    }
    if (!changed) return;
    // A refused menu or drag reads no address, so the guard need not fight the page for it (and never loops with it).
    apply(preventDefault, armed.event, []);
    disarm();
  });
  const disarm = () => { armed = null; apply(disconnect, watcher, []); };

  const guard = (drag: boolean) => (event: Event) => {
    if (state.kind === 'open') return;
    const link = linkOf(event);
    if (link === null) return;
    const path = link === 'hidden' ? '' : appPathOf(link);
    if (path === null) return;
    const href = link !== 'hidden' && state.kind === 'search' ? carriedHref(path, state.pairs) : null;
    if (href === null || link === 'hidden') { apply(preventDefault, event, []); return; }
    disarm();
    apply(setAttribute, link, ['href', href]);
    if (drag && dataOf && setData) {
      const data = apply(dataOf, event, []);
      if (data) { apply(setData, data, ['text/uri-list', href]); apply(setData, data, ['text/plain', href]); }
    }
    armed = { link, href, event };
    // Any link's address changed, or a link put in or taken out: the page's own UI changing otherwise is not watched.
    const watched = { attributes: true, attributeFilter: ['href'], childList: true, subtree: true };
    apply(observe, watcher, [win.document, watched]);
    const root = apply(rootOf, link, []);
    if (root !== win.document) apply(observe, watcher, [root, watched]);
    apply(setTimer, win, [disarm, 0]);
  };
  const onMenu = guard(false), onDrag = guard(true);

  /** The listeners, on this window and each same-origin frame the page inserts (their realms share these primitives). */
  const install = (target: unknown) => {
    if (!target || apply(has, guarded, [target])) return;
    try {
      apply(listen, target, ['contextmenu', onMenu, true]);
      apply(listen, target, ['dragstart', onDrag, true]);
      apply(add, guarded, [target]);
    } catch { /* another origin's frame: out of reach */ }
  };
  const frameOf = (frame: Element) => {
    install((() => { try { return apply(frameWindowOf, frame, []); } catch { return null; } })());
    apply(listen, frame, ['load', () => { try { install(apply(frameWindowOf, frame, [])); } catch { /* gone */ } }]);
  };
  const frames = new Observer((records: MutationRecord[]) => {
    for (let r = 0; r < records.length; r++) {
      const added = records[r]!.addedNodes;
      for (let n = 0; n < added.length; n++) {
        let name: string;
        try { name = apply(localNameOf, added[n], []) as string; } catch { continue; }
        if (name === 'iframe') frameOf(added[n] as Element);
        else { const inner = apply(querySelectorAll, added[n], ['iframe']) as NodeListOf<Element>; for (let i = 0; i < inner.length; i++) frameOf(inner[i]!); }
      }
    }
  });
  install(win);
  apply(observe, frames, [win.document, { childList: true, subtree: true }]);

  return {
    attach(links) {
      const search = typeof links?.search === 'string' ? links.search : '';
      if (!search) { state = { kind: 'open' }; apply(disconnect, frames, []); return; }
      const pairs: [string, string][] = [];
      apply(eachParam, new Params(search), [(value: string, name: string) => { pairs[pairs.length] = [name, value]; }]);
      state = { kind: 'search', pairs };
    },
    dispose() {
      disarm();
      apply(disconnect, frames, []);
      apply(unlisten, win, ['contextmenu', onMenu, true]);
      apply(unlisten, win, ['dragstart', onDrag, true]);
      if (ElementProto.attachShadow === noted) ElementProto.attachShadow = attachShadow;
    },
  };
}
