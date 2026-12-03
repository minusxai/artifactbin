/**
 * NO APP ANSWER IN ANOTHER ORIGIN'S FRAME (server/framed-navigation): a document's frame sending itself onto the app's
 * origin (`Sec-Fetch-Dest: iframe` from another origin, as Chromium reports it: a pages origin is `same-site`) is refused
 * before any route reads the reader's session, whatever it asks for: the app page, a document's raw bytes, an API answer.
 * The app's own frames, a top-level link, a trusted embedder framing a document address and the local broker are not.
 */
import { describe, expect, it } from 'vitest';
import { attachActor } from '@artifactbin/utils';
import type { Actor } from '@artifactbin/contracts/actor';
import { setServices } from '@/lib/platform';
import { overrideConfig } from '@/lib/platform/config';
import { createArtifactFromBody } from '@/lib/publish';
import { identityForUser } from '@/lib/accounts';
import { pagesOriginFor, pagesSite } from '@/lib/http';
import { mintAccountToken, useAppHarness } from '@/__tests__/harness';
import { createAppServer } from '../app';

const site = pagesSite();
const APP = site.app;
const server = () => createAppServer({ indexHtml: async () => '<!doctype html><html><body><div id="root"></div></body></html>', pagesSite: site });
const harness = useAppHarness();

const world = harness.shared(async () => {
  setServices({ humanSessions: { live: async (ref) => ref.startsWith('framed-') } });
  const owner = await mintAccountToken('framed_owner');
  const created = await createArtifactFromBody({ visibility: 'private', title: 'Board memo', html: '<html><body><p>The merger closes on Friday.</p></body></html>' }, identityForUser(owner.userId, owner.id, owner.email), APP);
  expect(created.status).toBe(201);
  const reader: Actor = { credential: 'session', sessionId: `framed-${owner.userId}`, userId: owner.userId!, email: owner.email ?? '', emailVerified: true };
  return { id: (created.body as { id: string }).id, reader };
});

const FRAMED = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' };
const ask = async (url: string, headers: Record<string, string>, reader: Actor | null = world().reader, init: RequestInit = {}) => {
  const request = new Request(new URL(url, APP), { ...init, headers });
  const response = await server().request(reader ? attachActor(request, reader) : request);
  return { status: response.status, text: await response.text(), csp: response.headers.get('content-security-policy') ?? '' };
};

describe('a frame another origin navigated onto the app', () => {
  it('is refused whatever it asks for, before any of the reader\'s data is read', async () => {
    const { id } = world();
    for (const path of [`/a/${id}`, `/a/${id}/raw`, `/api/artifacts/${id}`, '/', '/settings']) {
      for (const from of ['same-site', 'cross-site']) {
        const answer = await ask(path, { ...FRAMED, 'sec-fetch-site': from });
        expect(answer.status, `${path} from ${from}`).toBe(403);
        expect(answer.text).not.toContain('merger closes');
        expect(answer.csp).toContain("default-src 'none'");
      }
    }
    for (const dest of ['frame', 'embed', 'object', 'fencedframe'])
      expect((await ask(`/a/${id}/raw`, { 'sec-fetch-dest': dest, 'sec-fetch-site': 'same-site' })).status, dest).toBe(403);
    // A form the frame posts to the app, as its own navigation: refused the same.
    expect((await ask(`/api/artifacts/${id}`, { ...FRAMED, 'sec-fetch-site': 'same-site', 'content-type': 'application/json' }, undefined, { method: 'POST', body: '{}' })).status).toBe(403);
  });

  it('leaves the app\'s own frames, a top-level visit, a browser that sends no Fetch Metadata and the pages hosts alone', async () => {
    const { id } = world();
    const raw = (headers: Record<string, string>) => ask(`/a/${id}/raw`, headers);
    for (const headers of [{ ...FRAMED, 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-site': 'same-site' }, {}]) {
      const answer = await raw(headers);
      expect(answer.status, JSON.stringify(headers)).toBe(200);
      expect(answer.text).toContain('merger closes');
    }
    // A pages host is server/pages-host's to decide: its public files still load in its own frames.
    const files = await ask(`${pagesOriginFor(id, site)}/af/url-space.json`, { ...FRAMED, 'sec-fetch-site': 'same-site' }, null);
    expect(files.status).toBe(200);
    // Any other name under the pages host is not one: answered as the app's, so refused here.
    const other = new URL(pagesOriginFor(id, site)); other.hostname = `not-a-document.${site.host}`;
    expect((await ask(`${other.origin}/a/${id}/raw`, { ...FRAMED, 'sec-fetch-site': 'same-site', host: other.host })).status).toBe(403);
    // The local broker is framed by file:// and loopback documents (its own frame-ancestors keep it from any app page).
    expect((await ask('/local/connect', { ...FRAMED, 'sec-fetch-site': 'cross-site' }, null)).status).toBe(200);
  });

  it('lets a trusted embedder frame a document address it may frame, by its Referer, and nothing else', async () => {
    const { id } = world();
    overrideConfig({}, { EMBED__TRUSTED_ORIGINS: 'https://portal.example' });
    const embedded = { ...FRAMED, 'sec-fetch-site': 'cross-site', referer: 'https://portal.example/dashboards/1' };
    expect((await ask(`/a/${id}`, embedded)).status).toBe(200);
    expect((await ask(`/a/${id}?embed=1`, embedded)).status).toBe(200);
    expect((await ask(`/a/${id}/raw`, embedded)).status).toBe(403);
    expect((await ask(`/api/artifacts/${id}`, embedded)).status).toBe(403);
    expect((await ask('/settings', embedded)).status).toBe(403);
    expect((await ask(`/a/${id}`, { ...embedded, referer: 'https://elsewhere.example/' })).status).toBe(403);
    const { referer: _none, ...noReferrer } = embedded;
    expect((await ask(`/a/${id}`, noReferrer)).status).toBe(403);
  });
});
