/** Every document on its own origin: the APP__PAGES_HOST setting and the hostname ⇄ id mapping. */
import { describe, expect, it } from 'vitest';
import { parsePagesHost, requirePagesHost } from '@/lib/platform/config';
import { idFromPagesHost, idFromPagesLabel, idFromPagesOrigin, isPagesApexHost, pagesActingKey, pagesAddressOfHost, pagesAddressOfOrigin, pagesAddressOrigin, pagesCookieName, pagesEmbedOriginFor, pagesFrameUrl, pagesLabel, pagesOriginFor, pagesSiteFor, withoutPagesTicket } from '@/lib/http/pages-origin';

const prod = pagesSiteFor('pages.example.com', 'https://app.example.com')!;
const dev = pagesSiteFor('lvh.me', 'http://app.lvh.me:11001')!;

describe('APP__PAGES_HOST', () => {
  it('reads unset or blank as missing (the boot refuses it: requirePagesHost), and a bare lowercase hostname when set', () => {
    expect(parsePagesHost(undefined)).toBeNull();
    expect(parsePagesHost('  ')).toBeNull();
    expect(parsePagesHost(' Pages.Example.COM. ')).toBe('pages.example.com');
    expect(requirePagesHost()).toBe('lvh.me');
  });
  it('refuses a scheme, a port, a path or a wildcard rather than guessing', () => {
    for (const bad of ['https://pages.example.com', 'pages.example.com:443', 'pages.example.com/x', '*.pages.example.com', 'pages_example.com']) {
      expect(() => parsePagesHost(bad), bad).toThrow(/APP__PAGES_HOST/);
    }
  });
});

describe('the hostname ⇄ id mapping', () => {
  it('rides a case-sensitive id as lowercase hex, so two ids that differ only in case get two origins', () => {
    expect(pagesLabel('Ab3xK9')).toBe('416233784b39');
    expect(pagesOriginFor('Ab3xK9', prod)).toBe('https://416233784b39.pages.example.com');
    expect(pagesOriginFor('ab3xk9', prod)).not.toBe(pagesOriginFor('Ab3xK9', prod));
    expect(idFromPagesHost('416233784b39.pages.example.com', prod)).toBe('Ab3xK9');
  });
  it('takes the public URL\'s scheme and port, so development appends its port', () => {
    expect(pagesOriginFor('Ab3xK9', dev)).toBe('http://416233784b39.lvh.me:11001');
  });
  it('names the host-only cookie with the __Host- prefix on https only (the prefix needs Secure)', () => {
    expect(pagesCookieName(prod)).toBe('__Host-afbin_pages');
    expect(pagesCookieName(dev)).toBe('afbin_pages');
  });
  it('builds the frame\'s first URL on the document\'s own origin, the reader\'s selection kept and a reader-supplied ticket dropped', () => {
    const origin = pagesOriginFor('Ab3xK9', prod);
    expect(pagesFrameUrl(origin, '', 'T-1_x')).toBe(`${origin}/?_pt=T-1_x`);
    expect(pagesFrameUrl(origin, '?$region=west&$zoom=5', null)).toBe(`${origin}/?$region=west&$zoom=5&_pt=-`);
    expect(pagesFrameUrl(origin, '?_pt=stolen&$a=1&_pt=again', 'real')).toBe(`${origin}/?$a=1&_pt=real`);
    expect(withoutPagesTicket('?$a=1&_pt=x&b=%20c')).toBe('?$a=1&b=%20c');
    expect(withoutPagesTicket('?_pt=x')).toBe('');
    expect(withoutPagesTicket('')).toBe('');
  });
  it('serves each acting access at an origin of its own, keyed by a hash of the group and role, and reads it back', () => {
    const member = { groupId: 'grp_squad', role: 'member' }, admin = { groupId: 'grp_squad', role: 'admin' };
    const own = pagesOriginFor('Ab3xK9', prod), asMember = pagesOriginFor('Ab3xK9', prod, member);
    expect(asMember).toBe(`https://416233784b39-${pagesActingKey(member)}.pages.example.com`);
    expect(new Set([own, asMember, pagesOriginFor('Ab3xK9', prod, admin), pagesOriginFor('Ab3xK9', prod, { groupId: 'grp_other', role: 'member' })]).size).toBe(4);
    expect(asMember).not.toContain('grp_squad');
    expect(pagesAddressOfOrigin(asMember, prod)).toEqual({ id: 'Ab3xK9', key: pagesActingKey(member) });
    expect(pagesAddressOfOrigin(own, prod)).toEqual({ id: 'Ab3xK9', key: null });
    expect(idFromPagesOrigin(asMember, prod)).toBe('Ab3xK9');
    // Anything else under the pages host names no document: a short or foreign key, or a draft's label.
    for (const host of ['416233784b39-abc.pages.example.com', '416233784b39-zzzzzzzzzzzzzzzz.pages.example.com', '416233784b39--0123456789abcdef.pages.example.com', 'draft-abcdefghijklmnopqrstuvwxyz.pages.example.com'])
      expect(pagesAddressOfHost(host, prod), host).toBeNull();
  });
  it('serves each document\'s guest embed at an origin of its own, `<hex>-embed`, which no acting key or other label reaches', () => {
    const embed = pagesEmbedOriginFor('Ab3xK9', prod);
    expect(embed).toBe('https://416233784b39-embed.pages.example.com');
    expect(pagesEmbedOriginFor('Ab3xK9', dev)).toBe('http://416233784b39-embed.lvh.me:11001');
    expect(pagesAddressOfOrigin(embed, prod)).toEqual({ id: 'Ab3xK9', key: null, embed: true });
    expect(pagesAddressOfHost('416233784B39-EMBED.pages.example.com', prod)).toEqual({ id: 'Ab3xK9', key: null, embed: true });
    expect(pagesAddressOrigin({ id: 'Ab3xK9', key: null, embed: true }, prod)).toBe(embed);
    expect(embed).not.toBe(pagesOriginFor('Ab3xK9', prod));
    for (const host of ['416233784b39-embed-0123456789abcdef.pages.example.com', '416233784b39-embeds.pages.example.com', '416233784b39-Xembed.pages.example.com'])
      expect(pagesAddressOfHost(host, prod), host).toBeNull();
  });
  it('round-trips every id shape and survives the browser lowercasing the host', () => {
    for (const id of ['Ab3xK9', 'zzzzzz', 'A1B2C3D4E5F6']) {
      const host = new URL(pagesOriginFor(id, prod)).host;
      expect(idFromPagesHost(host.toUpperCase(), prod), id).toBe(id);
    }
  });
  it('matches by hostname, whatever port the process saw', () => {
    expect(idFromPagesHost('416233784b39.lvh.me:11001', dev)).toBe('Ab3xK9');
    expect(idFromPagesHost('416233784b39.lvh.me:80', dev)).toBe('Ab3xK9');
  });
  it('names no document for the apex, the app, a nested label, a stranger or a non-id label', () => {
    for (const host of ['pages.example.com', 'app.example.com', 'x.416233784b39.pages.example.com', '416233784b39.pages.example.com.evil.test', 'evil416233784b39.pages.example.com', '41623.pages.example.com', '2f2f2f2f2f2f.pages.example.com']) {
      expect(idFromPagesHost(host, prod), host).toBeNull();
    }
    expect(idFromPagesLabel('app')).toBeNull();
    expect(idFromPagesHost('416233784b39.pages.example.com', null)).toBeNull();
    expect(isPagesApexHost('pages.example.com', prod)).toBe(true);
    expect(isPagesApexHost('lvh.me:11001', dev)).toBe(true);
    expect(isPagesApexHost('416233784b39.pages.example.com', prod)).toBe(false);
  });
  it('reads an Origin only at the pages scheme, and never `null` or garbage', () => {
    expect(idFromPagesOrigin('https://416233784b39.pages.example.com', prod)).toBe('Ab3xK9');
    expect(idFromPagesOrigin('http://416233784b39.pages.example.com', prod)).toBeNull();
    expect(idFromPagesOrigin('null', prod)).toBeNull();
    expect(idFromPagesOrigin('https://app.example.com', prod)).toBeNull();
    expect(idFromPagesOrigin(undefined, prod)).toBeNull();
  });
});
