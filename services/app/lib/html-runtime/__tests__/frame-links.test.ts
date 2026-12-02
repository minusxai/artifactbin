// @vitest-environment jsdom
/**
 * THE FRAME'S APP LINKS (lib/islands/frame-links, installed by lib/islands/page in every framed document): a link to an app path inside a document framed on its
 * own origin asks the app page to follow it, and takes the top itself only when nobody answers. The frame's parent is
 * a real jsdom window (another iframe) whose postMessage records what the frame sent; the frame's `top` and `open`
 * are recorders, since jsdom navigates neither.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appLinkPath, followAppLinks } from '@/lib/html-runtime/frame-links';
import { STORY_NAVIGATE_MESSAGE, STORY_NAVIGATING_MESSAGE, type FrameLinks } from '@/lib/html-reader/contract';

const APP = 'https://app.test';
const DOC = window.location.origin;
/** The answer window (40 ms) passes on the faked clock: past it, an unanswered link takes the top. */
const wait = (ms: number) => { vi.advanceTimersByTime(ms); };

/** The window's own value, its methods bound to it (jsdom's timers refuse a proxy as `this`). */
const bound = (target: Window, key: string | symbol) => {
  const value = Reflect.get(target, key, target) as unknown;
  return typeof value === 'function' && typeof key === 'string' && /^[a-z]/.test(key) ? (value as (...args: unknown[]) => unknown).bind(target) : value;
};

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); document.body.replaceChildren(); });

/** A document framed by `parent`, with its links in `story`; jsdom's own navigation is stopped after the runtime has run. */
function framed(markup: string, answerMs = 40, links?: FrameLinks) {
  const parentFrame = document.createElement('iframe');
  document.body.append(parentFrame);
  const parent = parentFrame.contentWindow!;
  const posted: Array<[unknown, string]> = [];
  (parent as { postMessage: unknown }).postMessage = (data: unknown, target: string) => { posted.push([data, target]); };
  const top = { location: { href: '' } };
  const opened: unknown[][] = [];
  const win = new Proxy(window, {
    get: (target, key) => key === 'parent' ? parent : key === 'top' ? top
      : key === 'open' ? (...args: unknown[]) => { opened.push(args); return null; }
      : bound(target, key),
  });
  const story = document.createElement('div');
  story.innerHTML = markup;
  document.body.append(story);
  cleanups.push(followAppLinks(win, APP, answerMs, links));
  const stopJsdom = (event: Event) => event.preventDefault();
  window.addEventListener('click', stopJsdom);
  cleanups.push(() => window.removeEventListener('click', stopJsdom));
  const click = (selector: string, init: MouseEventInit = {}) => {
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, button: 0, ...init });
    story.querySelector(selector)!.dispatchEvent(event);
    return event;
  };
  const answer = (href: string, from: { origin?: string; source?: Window } = {}) => window.dispatchEvent(new MessageEvent('message', {
    data: { type: STORY_NAVIGATING_MESSAGE, href }, origin: from.origin ?? APP, source: from.source ?? parent,
  }));
  const navigations = () => posted.filter(([data]) => (data as { type?: string }).type === STORY_NAVIGATE_MESSAGE);
  return { story, posted, navigations, top, opened, click, answer };
}

describe('appLinkPath', () => {
  const here = `${DOC}/a/doc`;
  it.each([
    ['/a/B', '/a/B'],
    ['/', '/'],
    ['/@ada?tab=all#top', '/@ada?tab=all#top'],
    ['next', '/a/next'],
    [`${DOC}/login`, '/login'],
    [`${APP}/account?x=1`, '/account?x=1'],
  ])('an app path: %s → %s', (href, path) => {
    expect(appLinkPath(new URL(href, here).href, href, here, APP)).toBe(path);
  });
  it.each(['#section', ' #section', `${DOC}/a/doc#section`, 'https://elsewhere.test/a/B', 'mailto:ada@example.test', 'javascript:void 0'])('not the app\'s: %s', (href) => {
    let resolved = href;
    try { resolved = new URL(href, here).href; } catch { /* kept */ }
    expect(appLinkPath(resolved, href, here, APP)).toBeNull();
  });
  it('a link without an href attribute is not followed', () => {
    expect(appLinkPath('', null, here, APP)).toBeNull();
  });
});

describe('followAppLinks', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });
  it('asks the app page to follow a link to an app path, and stands down when it answers', async () => {
    const frame = framed('<a id="next" href="/a/B">Next</a>');
    const event = frame.click('#next');
    expect(event.defaultPrevented).toBe(true);
    expect(frame.navigations()).toEqual([[{ type: STORY_NAVIGATE_MESSAGE, href: '/a/B' }, APP]]);
    frame.answer('/a/B');
    wait(80);
    expect(frame.top.location.href, 'the app page took it: the frame does not').toBe('');
  });

  it('takes the top to the app\'s address itself when no app page answers', async () => {
    const frame = framed('<a id="home" href="/">Home</a>');
    frame.click('#home');
    wait(80);
    expect(frame.top.location.href).toBe(`${APP}/`);
  });

  it('an answer from anyone but the parent on the app origin, or for another link, does not stand it down', async () => {
    const frame = framed('<a id="next" href="/a/B?x=1#h">Next</a>');
    frame.click('#next');
    frame.answer('/a/B?x=1#h', { origin: 'https://evil.test' });
    frame.answer('/a/B?x=1#h', { source: window });
    frame.answer('/a/C');
    wait(80);
    expect(frame.top.location.href).toBe(`${APP}/a/B?x=1#h`);
  });

  it('leaves a hash in the document, another host, a download from the document\'s own origin, an editable region and a link the author handled', async () => {
    const frame = framed([
      '<a id="hash" href="#part">Part</a>',
      '<a id="away" href="https://elsewhere.test/a/B">Away</a>',
      '<a id="file" href="/a/B/assets/x.pdf" download>File</a>',
      '<div contenteditable="true"><a id="editing" href="/a/B">Editing</a></div>',
      '<a id="author" href="/a/B">Author</a>',
    ].join(''));
    frame.story.querySelector('#author')!.addEventListener('click', (event) => event.preventDefault());
    for (const id of ['#hash', '#away', '#file', '#editing', '#author']) frame.click(id);
    wait(80);
    expect(frame.navigations()).toEqual([]);
    expect(frame.top.location.href).toBe('');
    expect(frame.opened).toEqual([]);
  });

  it('asks the app page for a download that names the app\'s own origin, or the app\'s download or export address, which the browser would otherwise load itself', () => {
    const frame = framed(`<a id="save" href="${APP}/a/B/download" download>Save</a><a id="tab" href="${APP}/a/B/export" download target="_blank">Tab</a><a id="root" href="/a/C/download" download>Root</a>`);
    frame.click('#save');
    frame.answer('/a/B/download');
    frame.click('#tab');
    frame.answer('/a/B/export');
    // Written root-relative, it resolves on the document's origin, which serves no other document's download.
    frame.click('#root');
    frame.answer('/a/C/download');
    wait(80);
    expect(frame.navigations()).toEqual([
      [{ type: STORY_NAVIGATE_MESSAGE, href: '/a/B/download' }, APP],
      [{ type: STORY_NAVIGATE_MESSAGE, href: '/a/B/export', newTab: true }, APP],
      [{ type: STORY_NAVIGATE_MESSAGE, href: '/a/C/download' }, APP],
    ]);
    expect(frame.top.location.href).toBe('');
    expect(frame.opened).toEqual([]);
  });

  it('keeps a hash link inside its framed document even with the compiled top navigation base', () => {
    const before = window.location.href;
    cleanups.push(() => window.history.replaceState(null, '', before));
    const base = document.createElement('base');
    base.target = '_top';
    document.head.append(base);
    cleanups.push(() => base.remove());
    const frame = framed('<a id="jump" href="#audit-part">Jump</a><h2 id="audit-part">Part</h2>');
    frame.click('#jump');
    expect(window.location.hash).toBe('#audit-part');
    expect(frame.navigations()).toEqual([]);
    expect(frame.top.location.href).toBe('');
  });

  it('a modified click, a middle click or a link to another tab asks the app page for a new tab, and opens none itself once answered', () => {
    const frame = framed('<a id="plain" href="/a/B">B</a><a id="blank" href="/a/C/download" target="_blank">C</a>');
    frame.click('#plain', { metaKey: true });
    frame.answer('/a/B');
    frame.click('#blank');
    frame.answer('/a/C/download');
    frame.story.querySelector('#plain')!.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
    frame.answer('/a/B');
    wait(80);
    expect(frame.navigations()).toEqual([
      [{ type: STORY_NAVIGATE_MESSAGE, href: '/a/B', newTab: true }, APP],
      [{ type: STORY_NAVIGATE_MESSAGE, href: '/a/C/download', newTab: true }, APP],
      [{ type: STORY_NAVIGATE_MESSAGE, href: '/a/B', newTab: true }, APP],
    ]);
    expect(frame.opened, 'the app page took each tab').toEqual([]);
    expect(frame.top.location.href, 'a new tab never moves this one').toBe('');
  });

  it('opens the APP\'s address in a new tab itself only when the app page does not answer', () => {
    const frame = framed('<a id="plain" href="/a/B">B</a>');
    frame.click('#plain', { ctrlKey: true });
    expect(frame.opened, 'nothing before the answer window passes').toEqual([]);
    wait(80);
    expect(frame.opened).toEqual([[`${APP}/a/B`, '_blank', 'noopener']]);
    expect(frame.top.location.href).toBe('');
  });

  it('follows a link an island drew inside a shadow root', () => {
    const frame = framed('<div id="island"></div>');
    const shadow = frame.story.querySelector('#island')!.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<a href="/@ada"><span>Ada</span></a>';
    shadow.querySelector('span')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, button: 0 }));
    expect(frame.navigations()).toEqual([[{ type: STORY_NAVIGATE_MESSAGE, href: '/@ada' }, APP]]);
  });

  it('contained (its host keeps it from leaving by itself), asks the app page about a link to another site and opens nothing itself', () => {
    const frame = framed('<a id="away" href="https://elsewhere.test/x?y=1">Away</a><a id="tab" href="https://elsewhere.test/t" target="_blank">Tab</a><a id="file" href="https://elsewhere.test/f.pdf" download>File</a><a id="mail" href="mailto:ada@example.test">Mail</a><a id="app" href="/a/B">B</a>', 40, { contained: true });
    expect(frame.click('#away').defaultPrevented).toBe(true);
    frame.click('#tab');
    frame.click('#file', { ctrlKey: true });
    frame.click('#mail');
    frame.click('#app');
    frame.answer('/a/B');
    wait(80);
    expect(frame.navigations()).toEqual([
      [{ type: STORY_NAVIGATE_MESSAGE, href: 'https://elsewhere.test/x?y=1', outside: true }, APP],
      [{ type: STORY_NAVIGATE_MESSAGE, href: 'https://elsewhere.test/t', outside: true, newTab: true }, APP],
      [{ type: STORY_NAVIGATE_MESSAGE, href: 'https://elsewhere.test/f.pdf', outside: true, newTab: true }, APP],
      [{ type: STORY_NAVIGATE_MESSAGE, href: '/a/B' }, APP],
    ]);
    expect([frame.opened, frame.top.location.href], 'unanswered, a contained frame still opens no other site itself').toEqual([[], '']);
  });

  it('with its host\'s query (`search`), the browser\'s own menu or a drag on a link to a document opens it at the app with that query, and on any other app link offers nothing', () => {
    const frame = framed('<a id="doc" href="/a/B?x=1&as=admin#h">B</a><a id="pretty" href="/@team/b-report">P</a><a id="raw" href="/a/B/raw">Raw</a><a id="screen" href="/chat">Chat</a><a id="away" href="https://elsewhere.test/">Away</a><a id="hash" href="#part">Part</a>', 40, { contained: true, search: 'group=g1&as=member' });
    const menu = (selector: string, type = 'contextmenu') => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, button: 2 });
      frame.story.querySelector(selector)!.dispatchEvent(event);
      return [event.defaultPrevented, frame.story.querySelector<HTMLAnchorElement>(selector)!.getAttribute('href')];
    };
    expect(menu('#doc')).toEqual([false, `${APP}/a/B?x=1&as=member&group=g1#h`]);
    expect(menu('#doc'), 'again, the same').toEqual([false, `${APP}/a/B?x=1&as=member&group=g1#h`]);
    expect(menu('#pretty', 'dragstart')).toEqual([false, `${APP}/@team/b-report?group=g1&as=member`]);
    expect(menu('#raw')).toEqual([true, '/a/B/raw']);
    expect(menu('#screen', 'dragstart')).toEqual([true, '/chat']);
    expect(menu('#away')).toEqual([false, 'https://elsewhere.test/']);
    expect(menu('#hash')).toEqual([false, '#part']);
    // Followed by a click afterwards, it asks for the same address.
    frame.click('#doc');
    expect(frame.navigations()).toEqual([[{ type: STORY_NAVIGATE_MESSAGE, href: '/a/B?x=1&as=member&group=g1#h' }, APP]]);
  });

  it('without a query from its host, the browser\'s own menu on a link is the browser\'s', () => {
    const plain = framed('<a id="doc2" href="/a/C">C</a><a id="raw2" href="/a/C/raw">Raw</a>', 40, { contained: true });
    for (const [id, href] of [['#doc2', '/a/C'], ['#raw2', '/a/C/raw']]) {
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
      plain.story.querySelector(id)!.dispatchEvent(event);
      expect([event.defaultPrevented, plain.story.querySelector(id)!.getAttribute('href')]).toEqual([false, href]);
    }
  });

  it('installs nothing for an app origin that is not an http(s) origin', () => {
    const stop = followAppLinks(window, 'null');
    const link = document.createElement('a');
    link.href = '/a/B';
    document.body.append(link);
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    const stopJsdom = (e: Event) => { expect(e.defaultPrevented).toBe(false); e.preventDefault(); };
    window.addEventListener('click', stopJsdom);
    link.dispatchEvent(event);
    window.removeEventListener('click', stopJsdom);
    stop();
  });
});
