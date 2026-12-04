// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://416233784b39.pages.example.test/"}
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AfEmbed } from './embed';
import { embedHeight, embedOrigin, embeddedId, ownId } from './embed-model';
await import('./embed');

const APP = 'https://app.example.test';
const EMBED = 'https://4f70656e3132-embed.pages.example.test';
const root = document.documentElement;
afterEach(() => { document.body.replaceChildren(); for (const name of ['data-af-embeds', 'data-af-embed-app', 'data-af-dark']) root.removeAttribute(name); vi.useRealTimers(); });

function embed(attrs: string, context: 'frame' | 'link' | null = 'frame'): AfEmbed {
  if (context) root.setAttribute('data-af-embeds', context);
  root.setAttribute('data-af-embed-app', APP);
  const host = document.createElement('div');
  host.innerHTML = `<af-embed ${attrs}></af-embed>`;
  document.body.append(host);
  return host.firstElementChild as AfEmbed;
}
const frameOf = (el: AfEmbed) => el.querySelector('iframe');
const say = (el: AfEmbed, data: unknown, { source = frameOf(el)!.contentWindow, origin = EMBED } = {}) =>
  window.dispatchEvent(new MessageEvent('message', { data, origin, source }));
const card = (el: AfEmbed) => ({
  title: el.querySelector('[data-slot=embed-title]')?.textContent,
  open: el.querySelector<HTMLAnchorElement>('[data-slot=embed-open]'),
  note: el.querySelector('[data-slot=embed-note]')?.textContent,
});

describe('the page it names', () => {
  it('reads /a/ID (or that address on the app) and nothing else', () => {
    expect(embeddedId('/a/Open12', APP)).toBe('Open12');
    expect(embeddedId(`${APP}/a/Open12/`, APP)).toBe('Open12');
    for (const bad of [null, '', '/a/x', '/a/Open12/raw', '/a/Open12?v=2', 'https://evil.example/a/Open12', 'javascript:alert(1)', '/b/Open12'])
      expect(embeddedId(bad, APP), String(bad)).toBeNull();
  });
  it('shows it on its guest embed origin beside this document, and reads this document\'s own id', () => {
    expect(embedOrigin('Open12', { protocol: 'https:', hostname: '416233784b39.pages.example.test', port: '' })).toBe(EMBED);
    expect(embedOrigin('Ab3xK9', { protocol: 'http:', hostname: 'draft-abc.lvh.me', port: '3030' })).toBe('http://416233784b39-embed.lvh.me:3030');
    expect(ownId({ hostname: '416233784b39.pages.example.test' })).toBe('Ab3xK9');
    expect(ownId({ hostname: '416233784b39-0123456789abcdef.pages.example.test' })).toBe('Ab3xK9');
    expect(ownId({ hostname: 'draft-abc.lvh.me' })).toBeNull();
  });
  it('bounds a reported height', () => {
    expect(embedHeight(480.4)).toBe(480);
    expect(embedHeight(1e9)).toBe(20000);
    expect(embedHeight(-5)).toBe(24);
    for (const bad of [NaN, Infinity, '480', null]) expect(embedHeight(bad)).toBeNull();
  });
});

describe('<af-embed>', () => {
  it('frames the page lazily, signed out and sandboxed, on its guest origin in this page\'s colour mode', () => {
    root.setAttribute('data-af-dark', 'true');
    const el = embed('href="/a/Open12" title="Revenue"');
    const frame = frameOf(el)!;
    expect(frame.src).toBe(`${EMBED}/?mx-mode=dark`);
    expect(frame.getAttribute('loading')).toBe('lazy');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox');
    expect(frame.referrerPolicy).toBe('no-referrer');
    expect(frame.title).toBe('Revenue');
    expect(el.state).toBe('loading');
    expect(card(el).title).toBe('Revenue');
  });

  it('fits the frame to the height the page reports, from its own frame and origin alone', () => {
    const el = embed('href="/a/Open12"');
    say(el, { type: 'af-embed', state: 'ready', height: 480 }, { origin: 'https://evil.example' });
    say(el, { type: 'af-embed', state: 'ready', height: 480 }, { source: window });
    expect(el.state).toBe('loading');
    say(el, { type: 'af-embed', state: 'ready', height: 480 });
    expect(el.state).toBe('ready');
    expect(frameOf(el)!.style.height).toBe('480px');
    say(el, { type: 'af-embed', state: 'ready', height: 99999 });
    expect(frameOf(el)!.style.height).toBe('20000px');
    say(el, { type: 'af-embed', state: 'ready', height: 'tall' });
    expect(frameOf(el)!.style.height).toBe('20000px');
  });

  it('draws a card with the title and an Open page link when the page is not readable signed out', () => {
    const el = embed('href="/a/Open12" title="Private plan"');
    say(el, { type: 'af-embed', state: 'unavailable' });
    expect(el.state).toBe('card');
    expect(frameOf(el)).toBeNull();
    expect(card(el)).toMatchObject({ title: 'Private plan', note: "This page can't be shown here." });
    expect(card(el).open!.href).toBe(`${APP}/a/Open12`);
    expect(card(el).open!.target).toBe('_blank');
    expect(card(el).open!.rel).toBe('noopener noreferrer');
  });

  it('draws the card when a loaded frame never says it is ready', () => {
    vi.useFakeTimers();
    const el = embed('href="/a/Open12"');
    frameOf(el)!.dispatchEvent(new Event('load'));
    vi.advanceTimersByTime(3000);
    expect(el.state).toBe('card');
    expect(card(el).title).toBe('Embedded page');
  });

  it('only links inside an embed, a copy, itself or past 20 embeds on a page', () => {
    expect(frameOf(embed('href="/a/Open12"', 'link'))).toBeNull();
    expect(frameOf(embed('href="/a/Open12"', null))).toBeNull();
    const self = embed('href="/a/Ab3xK9"');
    expect(frameOf(self)).toBeNull();
    expect(card(self).open!.href).toBe(`${APP}/a/Ab3xK9`);
    document.body.replaceChildren();
    const many = Array.from({ length: 21 }, () => embed('href="/a/Open12"'));
    expect(many.filter((el) => frameOf(el)).length).toBe(20);
    expect(many[20]!.state).toBe('card');
  });

  it('refuses an href that names no page, with no link', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const el = embed('href="https://evil.example/a/Open12"');
    expect(frameOf(el)).toBeNull();
    expect(card(el).open).toBeNull();
    expect(card(el).note).toContain('href="/a/ID"');
    warn.mockRestore();
  });

  it('passes this page\'s colour mode on once the page is shown', async () => {
    root.setAttribute('data-af-dark', 'false');
    const el = embed('href="/a/Open12"');
    say(el, { type: 'af-embed', state: 'ready', height: 300 });
    const post = vi.spyOn(frameOf(el)!.contentWindow!, 'postMessage');
    root.setAttribute('data-af-dark', 'true');
    await Promise.resolve();
    expect(post).toHaveBeenCalledWith({ type: 'af-embed-mode', mode: 'dark' }, EMBED);
  });
});
