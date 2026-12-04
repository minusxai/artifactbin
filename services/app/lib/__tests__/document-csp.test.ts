/**
 * The policy a document carries on its OWN origin (lib/page-styles/document-csp): what a framed
 * document may load, call and be framed by. Its origin is unique, so it needs no `sandbox`; the app
 * page goes back to its strict policy (lib/__tests__/app-page-csp).
 */
import { describe, expect, it } from 'vitest';
import { buildDocumentCsp } from '@/lib/page-styles';
import { FRAME_HOSTS } from '@/lib/html-reader/document-sources';

const SELF = 'https://416233784b39.pages.example.com';
const APP = 'https://app.example.com';
const directive = (csp: string, name: string) => csp.split('; ').find((d) => d.startsWith(`${name} `));

describe('buildDocumentCsp', () => {
  const csp = buildDocumentCsp({ self: SELF, app: APP, id: 'Ab3xK9' });

  it('denies by default and admits the module CDNs, blob modules and WebAssembly, never inline script or eval', () => {
    expect(directive(csp, 'default-src')).toBe("default-src 'none'");
    expect(directive(csp, 'script-src')).toBe("script-src 'self' blob: 'wasm-unsafe-eval' https://esm.sh https://cdn.jsdelivr.net https://unpkg.com");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(directive(csp, 'script-src')).not.toContain("'unsafe-inline'");
  });

  it('connects to its own origin, this document\'s app-origin doors path-exact, and the module CDNs only', () => {
    const connect = directive(csp, 'connect-src')!.split(' ');
    expect(connect.slice(0, 2)).toEqual(['connect-src', "'self'"]);
    for (const door of ['events', 'fetch']) expect(connect).toContain(`${APP}/a/Ab3xK9/${door}`);
    for (const door of ['query', 'mutate']) expect(connect).not.toContain(`${APP}/a/Ab3xK9/${door}`);
    for (const cdn of ['https://esm.sh', 'https://cdn.jsdelivr.net', 'https://unpkg.com']) expect(connect).toContain(cdn);
    // Never the app's other routes, and never any https host.
    expect(connect).not.toContain(APP);
    expect(connect).not.toContain('https:');
  });

  it('pins styles, fonts, images, media, frames and the behaviour directives', () => {
    // Platform font faces use the current /af/fonts/ address.
    expect(directive(csp, 'style-src')).toBe("style-src 'self' 'unsafe-inline' https://fonts.googleapis.com");
    expect(directive(csp, 'font-src')).toBe("font-src 'self' data: https://app.example.com/af/fonts/ https://fonts.gstatic.com");
    expect(directive(csp, 'img-src')).toBe("img-src 'self' https: data: blob: https://app.example.com/api/users/");
    expect(directive(csp, 'media-src')).toBe("media-src 'self' https: blob:");
    // Every document's guest embeds (`af-embed`, on the pages host), then popular providers' embed origins; any other
    // host is a `csp-frame` meta.
    expect(directive(csp, 'frame-src')).toBe(`frame-src https://*.pages.example.com ${FRAME_HOSTS.join(' ')}`);
    expect(directive(csp, 'form-action')).toBe("form-action 'none'");
    expect(directive(csp, 'base-uri')).toBe("base-uri 'none'");
  });

  it('allows public avatar images from the app in HTTP development without granting app API connections', () => {
    const app = 'http://app.lvh.me:3030';
    const policy = buildDocumentCsp({ self: 'http://416233784b39.lvh.me:3030', app, id: 'Ab3xK9' });
    expect(directive(policy, 'img-src')!.split(' ')).toContain(`${app}/api/users/`);
    expect(directive(policy, 'connect-src')!.split(' ')).not.toContain(app);
    expect(directive(policy, 'connect-src')).not.toContain('/api/users/');
  });

  it('frames popular embed origins by default, never a form tool, Google or a whole https: scheme', () => {
    const frames = directive(csp, 'frame-src')!.split(' ').slice(2);
    for (const host of ['https://www.youtube-nocookie.com', 'https://platform.twitter.com', 'https://www.instagram.com', 'https://www.tiktok.com', 'https://open.spotify.com', 'https://embed.figma.com', 'https://codepen.io', 'https://observablehq.com']) {
      expect(frames).toContain(host);
    }
    for (const host of ['https://www.google.com', 'https://docs.google.com', 'https://form.typeform.com', 'https://calendly.com', 'https:']) {
      expect(frames).not.toContain(host);
    }
    expect(frames.every((host) => /^https:\/\/[a-z0-9.-]+$/.test(host))).toBe(true);
  });

  it('is framed by the app alone, and needs no sandbox: its origin is its own', () => {
    expect(directive(csp, 'frame-ancestors')).toBe(`frame-ancestors ${APP}`);
    expect(csp).not.toMatch(/(^|; )sandbox/);
  });

  it('appends https origins a document declares, per directive — never a connection, which goes through its /fetch door — and refuses anything else', () => {
    const extended = buildDocumentCsp({ self: SELF, app: APP, id: 'Ab3xK9', extensions: { connect: ['https://api.example.org'], script: ['https://cdn.example.org'], style: ['https://css.example.org'], img: ['https://img.example.org'], frame: ['https://embed.example.org'], media: ['https://media.example.org'] } });
    expect(directive(extended, 'font-src')!.split(' ').at(-1)).toBe('https://css.example.org');
    expect(directive(extended, 'frame-src')).toBe(`frame-src https://*.pages.example.com ${FRAME_HOSTS.join(' ')} https://embed.example.org`);
    expect(directive(extended, 'media-src')!.split(' ').at(-1)).toBe('https://media.example.org');
    expect(directive(extended, 'connect-src')).toBe(directive(csp, 'connect-src'));
    expect(extended).not.toContain('https://api.example.org');
    expect(directive(extended, 'script-src')!.split(' ').at(-1)).toBe('https://cdn.example.org');
    expect(directive(extended, 'style-src')!.split(' ').at(-1)).toBe('https://css.example.org');
    expect(directive(extended, 'img-src')!.split(' ').at(-1)).toBe('https://img.example.org');
    // A wildcard the publish grammar admits (a whole leading label) is a CSP host-source as written.
    const wild = buildDocumentCsp({ self: SELF, app: APP, id: 'Ab3xK9', extensions: { connect: [], script: [], style: [], img: ['https://*.example.org'], frame: [], media: [] } });
    expect(directive(wild, 'img-src')!.split(' ').at(-1)).toBe('https://*.example.org');
    for (const bad of ['http://api.example.org', 'https://api.example.org/path', "'unsafe-inline'", 'https:', '*', 'https://*', 'https://*.org', 'https://API.example.org', 'https://a.example.org; script-src *']) {
      expect(() => buildDocumentCsp({ self: SELF, app: APP, id: 'Ab3xK9', extensions: { connect: [bad], script: [], style: [], img: [], frame: [], media: [] } }), bad).toThrow(/https origin/);
    }
  });

  it('starts workers only from blob: URLs and MapLibre\'s own worker, so no author script can register a service worker', () => {
    expect(directive(csp, 'worker-src')).toBe(`worker-src blob: ${SELF}/basemap/worker.mjs`);
  });

  it('frames guest embeds on the pages host in development too, at its port', () => {
    const policy = buildDocumentCsp({ self: 'http://416233784b39.lvh.me:3030', app: 'http://app.lvh.me:3030', id: 'Ab3xK9' });
    expect(directive(policy, 'frame-src')!.split(' ')[1]).toBe('http://*.lvh.me:3030');
  });
});

describe('buildDocumentCsp for a guest embed (`embedded`, the document\'s `-embed` origin)', () => {
  const EMBED = 'https://416233784b39-embed.pages.example.com';
  const plain = buildDocumentCsp({ self: SELF, app: APP, id: 'Ab3xK9', framers: ['https://shell.example.org'] });
  const embed = buildDocumentCsp({ self: EMBED, app: APP, id: 'Ab3xK9', embedded: true, framers: ['https://shell.example.org'] });

  it('may be framed by any document on the pages host, beside the app and the trusted embedders; an ordinary response never', () => {
    expect(directive(embed, 'frame-ancestors')).toBe(`frame-ancestors ${APP} https://*.pages.example.com https://shell.example.org`);
    expect(directive(plain, 'frame-ancestors')).toBe(`frame-ancestors ${APP} https://shell.example.org`);
  });

  it('frames no other document (depth 1): only the default players and declared hosts', () => {
    expect(directive(embed, 'frame-src')).toBe(`frame-src ${FRAME_HOSTS.join(' ')}`);
  });

  it('connects to its own origin and the module CDNs, never a door on the app', () => {
    const connect = directive(embed, 'connect-src')!.split(' ');
    expect(connect).toContain("'self'");
    expect(connect.some((source) => source.startsWith(APP))).toBe(false);
  });

  it('keeps every other directive, workers from blob: alone', () => {
    for (const name of ['default-src', 'script-src', 'style-src', 'font-src', 'img-src', 'media-src', 'form-action', 'base-uri'])
      expect(directive(embed, name), name).toBe(directive(plain, name));
    expect(directive(embed, 'worker-src')).toBe(`worker-src blob: ${EMBED}/basemap/worker.mjs`);
  });
});
