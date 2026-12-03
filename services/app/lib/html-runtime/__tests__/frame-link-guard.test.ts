/**
 * THE FRAME'S LINK GUARD (lib/html-runtime/frame-link-guard, installed by the core before any author script): what the
 * browser's own menu and a drag read from a link in a framed document, before and after its host attaches, against a
 * page that fights it. Each document is a jsdom window of its own at a pages origin. jsdom runs mutation observers after a
 * scripted dispatch returns, where a browser runs them between listeners; either way the answer is read once they ran.
 */
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { guardFrameLinks, type FrameLinkGuard } from '@/lib/html-runtime/frame-link-guard';

const APP = 'https://app.test';
/** The framed document's own origin: its relative links land here, where no app page lives. */
const DOC = 'https://6b31.pages.test';
const SEARCH = 'group=g1&as=member';
const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

/** A framed document on its own origin (a window of its own) with the guard installed first, as the core does. */
function guarded(markup: string): { guard: FrameLinkGuard; story: HTMLElement; view: Window } {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: `${DOC}/a/doc` });
  const view = dom.window as unknown as Window;
  const guard = guardFrameLinks(view, APP);
  cleanups.push(() => { guard.dispose(); dom.window.close(); });
  const story = view.document.createElement('div');
  story.innerHTML = markup;
  view.document.body.append(story);
  return { guard, story, view };
}
/** A trusted-looking menu (or drag) on `target`: whether it was refused and the link's address once observers ran. */
async function menu(target: Element, type = 'contextmenu', link: Element = target): Promise<[boolean, string | null]> {
  const view = target.ownerDocument.defaultView!;
  const event = new view.MouseEvent(type, { bubbles: true, cancelable: true, composed: true, button: 2 });
  target.dispatchEvent(event);
  await settle();
  return [event.defaultPrevented, link.getAttribute('href')];
}

describe('the frame link guard', () => {
  it('refuses the menu on any app link until the host attaches, and leaves other links and text alone', async () => {
    const { story } = guarded('<a id="doc" href="/a/B">B</a><a id="app" href="https://app.test/a/C">C</a><a id="away" href="https://elsewhere.test/">Away</a><p id="text">Words</p>');
    expect(await menu(story.querySelector('#doc')!)).toEqual([true, '/a/B']);
    expect(await menu(story.querySelector('#app')!, 'dragstart')).toEqual([true, 'https://app.test/a/C']);
    expect(await menu(story.querySelector('#away')!)).toEqual([false, 'https://elsewhere.test/']);
    expect((await menu(story.querySelector('#text')!))[0]).toBe(false);
  });

  it('without a query from its host, the menu is the browser\'s', async () => {
    const { guard, story } = guarded('<a id="doc" href="/a/C">C</a><a id="raw" href="/a/C/raw">Raw</a>');
    guard.attach({ contained: true });
    expect(await menu(story.querySelector('#doc')!)).toEqual([false, '/a/C']);
    expect(await menu(story.querySelector('#raw')!)).toEqual([false, '/a/C/raw']);
  });

  it('with its host\'s query, a document link opens at the app with that query, and any other app link offers nothing', async () => {
    const { guard, story } = guarded('<a id="doc" href="/a/B?x=1&as=admin#h">B</a><a id="pretty" href="/@team/b-report">P</a><a id="raw" href="/a/B/raw">Raw</a><a id="screen" href="/chat">Chat</a><a id="away" href="https://elsewhere.test/">Away</a><a id="hash" href="#part">Part</a>');
    guard.attach({ contained: true, search: SEARCH });
    const at = (id: string) => story.querySelector(`#${id}`)!;
    expect(await menu(at('doc'))).toEqual([false, `${APP}/a/B?x=1&as=member&group=g1#h`]);
    expect(await menu(at('doc')), 'again, the same').toEqual([false, `${APP}/a/B?x=1&as=member&group=g1#h`]);
    expect(await menu(at('pretty'), 'dragstart')).toEqual([false, `${APP}/@team/b-report?group=g1&as=member`]);
    expect(await menu(at('raw'))).toEqual([true, '/a/B/raw']);
    expect(await menu(at('screen'), 'dragstart')).toEqual([true, '/chat']);
    expect(await menu(at('away'))).toEqual([false, 'https://elsewhere.test/']);
    expect(await menu(at('hash'))).toEqual([false, '#part']);
  });

  it('carries editable and SVG links too, and refuses one in a closed shadow root', async () => {
    const { guard, story } = guarded('<a id="edit" contenteditable="true" href="/a/E">E</a><svg><a id="svg" href="/a/S"><text>S</text></a></svg><div id="open"></div><div id="closed"></div>');
    guard.attach({ search: SEARCH });
    expect(await menu(story.querySelector('#edit')!)).toEqual([false, `${APP}/a/E?group=g1&as=member`]);
    expect(await menu(story.querySelector('#svg text')!, 'contextmenu', story.querySelector('#svg')!)).toEqual([false, `${APP}/a/S?group=g1&as=member`]);
    const open = story.querySelector('#open')!.attachShadow({ mode: 'open' });
    open.innerHTML = '<a href="/a/O">O</a>';
    expect(await menu(open.querySelector('a')!)).toEqual([false, `${APP}/a/O?group=g1&as=member`]);
    const closed = story.querySelector('#closed')!.attachShadow({ mode: 'closed' });
    closed.innerHTML = '<a href="/a/H">H</a>';
    expect(await menu(closed.querySelector('a')!), 'the window sees only the host: refused').toEqual([true, '/a/H']);
  });

  it('a page that restores the address, swaps the link or patches the DOM afterwards never gets the bare address', async () => {
    const { guard, story, view } = guarded('<a id="restored" href="https://app.test/a/R">R</a><a id="swapped" href="/a/W">W</a><a id="plain" href="/a/P">P</a>');
    guard.attach({ search: SEARCH });
    // The page's own listeners, registered after the guard (it runs before any author script).
    const restore = (event: Event) => { const link = (event.target as Element).closest('#restored'); if (link) link.setAttribute('href', 'https://app.test/a/R'); };
    const swap = (event: Event) => { const link = (event.target as Element).closest('#swapped'); if (link) link.after(Object.assign(view.document.createElement('a'), { href: '/a/W', textContent: 'W' })); };
    view.addEventListener('contextmenu', restore, true);
    view.document.addEventListener('contextmenu', swap, true);
    expect((await menu(story.querySelector('#restored')!))[0], 'restored: no menu').toBe(true);
    expect((await menu(story.querySelector('#swapped')!))[0], 'swapped: no menu').toBe(true);
    // The page patches the DOM primitives the guard uses: it captured its own before the page ran.
    const realm = view as unknown as typeof globalThis;
    realm.Element.prototype.setAttribute = function noop() {};
    realm.Event.prototype.composedPath = () => [];
    expect(await menu(story.querySelector('#plain')!)).toEqual([false, `${APP}/a/P?group=g1&as=member`]);
  });

  it('guards a same-origin frame the page inserts', async () => {
    const { guard, story } = guarded('');
    guard.attach({ search: SEARCH });
    const frame = story.ownerDocument.createElement('iframe');
    story.append(frame);
    await settle();
    const inner = frame.contentDocument!;
    inner.body.innerHTML = '<a id="doc" href="https://app.test/a/F">F</a><a id="screen" href="https://app.test/chat">C</a>';
    expect(await menu(inner.querySelector('#doc')!)).toEqual([false, `${APP}/a/F?group=g1&as=member`]);
    expect(await menu(inner.querySelector('#screen')!)).toEqual([true, 'https://app.test/chat']);
  });
});
