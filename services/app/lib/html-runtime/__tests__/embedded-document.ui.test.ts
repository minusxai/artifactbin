/**
 * A document served as a guest embed (./embedded-document): it reports its height to the page embedding it, takes that
 * page's colour mode from its parent alone, and opens every link in a new tab, an app address on the app.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { startEmbeddedDocument } from '../embedded-document';

const APP = 'https://app.example.test';
function embedded() {
  const doc = document.implementation.createHTMLDocument('embedded');
  const target = new EventTarget();
  const parent = { postMessage: vi.fn() };
  const win = {
    parent, document: doc, location: { href: 'https://416233784b39-embed.pages.example.test/' }, open: vi.fn(),
    addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target),
  };
  const height = (px: number) => Object.defineProperty(doc.body, 'scrollHeight', { value: px, configurable: true });
  const message = (data: unknown, source: unknown) => target.dispatchEvent(Object.defineProperties(new Event('message'), { data: { value: data }, source: { value: source } }));
  const stop = startEmbeddedDocument(win as never, APP);
  doc.dispatchEvent(new Event('DOMContentLoaded'));
  return { doc, target, parent, win, height, message, stop };
}
let stops: Array<() => void> = [];
afterEach(() => { for (const stop of stops) stop(); stops = []; });

it('tells the embedding page its height once per new value, never more than 20000 px', () => {
  const e = embedded(); stops.push(e.stop);
  const sizes = () => e.parent.postMessage.mock.calls.map(([data, origin]) => { expect(origin).toBe('*'); return data; });
  expect(sizes().at(-1)).toEqual({ type: 'af-embed', state: 'ready', height: 0 });
  e.height(640); e.target.dispatchEvent(new Event('load'));
  e.target.dispatchEvent(new Event('load'));
  expect(sizes().filter((data) => (data as { height: number }).height === 640)).toHaveLength(1);
  e.height(50_000); e.target.dispatchEvent(new Event('load'));
  expect(sizes().at(-1)).toEqual({ type: 'af-embed', state: 'ready', height: 20000 });
});

it('never scrolls inside its frame below the cap, so a scrollbar cannot narrow it and change its height', () => {
  const e = embedded(); stops.push(e.stop);
  const root = e.doc.documentElement;
  e.height(640); e.target.dispatchEvent(new Event('load'));
  expect(root.style.overflow).toBe('hidden');
  e.height(50_000); e.target.dispatchEvent(new Event('load'));
  expect(root.style.overflow).toBe('');
  e.height(700); e.target.dispatchEvent(new Event('load'));
  expect(root.style.overflow).toBe('hidden');
});

it('takes the colour mode from its parent alone, and only light or dark', () => {
  const e = embedded(); stops.push(e.stop);
  const root = e.doc.documentElement;
  e.message({ type: 'af-embed-mode', mode: 'dark' }, {});
  expect(root.hasAttribute('data-af-dark')).toBe(false);
  e.message({ type: 'af-embed-mode', mode: 'purple' }, e.parent);
  expect(root.hasAttribute('data-af-dark')).toBe(false);
  e.message({ type: 'af-embed-mode', mode: 'dark' }, e.parent);
  expect(root.getAttribute('data-af-dark')).toBe('true');
  expect(root.style.colorScheme).toBe('dark');
  e.message({ type: 'af-embed-mode', mode: 'light' }, e.parent);
  expect(root.getAttribute('data-af-dark')).toBe('false');
});

it('opens a link in a new tab, an app address on the app; a fragment or a script address stays where it is', () => {
  const e = embedded(); stops.push(e.stop);
  e.doc.body.innerHTML = '<a id="app" href="/a/Abc123">app</a><a id="out" href="https://example.org/x">out</a><a id="hash" href="#top">top</a><a id="js" href="javascript:void 0">js</a>';
  const click = (id: string) => { const event = new MouseEvent('click', { bubbles: true, cancelable: true }); Object.defineProperty(event, 'target', { value: e.doc.getElementById(id) }); e.target.dispatchEvent(event); return event.defaultPrevented; };
  expect(click('app')).toBe(true);
  expect(e.win.open).toHaveBeenLastCalledWith(`${APP}/a/Abc123`, '_blank', 'noopener,noreferrer');
  expect(click('out')).toBe(true);
  expect(e.win.open).toHaveBeenLastCalledWith('https://example.org/x', '_blank', 'noopener,noreferrer');
  expect(click('hash')).toBe(false);
  expect(click('js')).toBe(false);
  expect(e.win.open).toHaveBeenCalledTimes(2);
});

it('leaves a click the page handled itself (a `route` screen change) to the page', () => {
  const e = embedded(); stops.push(e.stop);
  e.doc.body.innerHTML = '<a id="screen" href="https://416233784b39-embed.pages.example.test/?$screen=detail">detail</a>';
  const event = new MouseEvent('click', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'target', { value: e.doc.getElementById('screen') });
  event.preventDefault();
  e.target.dispatchEvent(event);
  expect(e.win.open).not.toHaveBeenCalled();
});
