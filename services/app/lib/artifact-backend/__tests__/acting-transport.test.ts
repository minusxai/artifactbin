/**
 * The transport at an acting role (../acting-transport): every request carries the role, the event stream is read with
 * it and parsed as an EventSource would, and images are read through it (an app address as bytes, the asset door as
 * its stored public address) and never loaded at the person's own access.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { actingTransport } from '../acting-transport';

const win = { location: { origin: 'https://app.test' } } as unknown as Window;
const HEADER = 'grp_1; role=member';
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function served(answer: (url: string, init: RequestInit) => Response) {
  const calls: Array<{ url: string; acting: string | null; accept: string | null }> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    calls.push({ url, acting: headers.get('x-artifactbin-acting'), accept: headers.get('accept') });
    return answer(url, init);
  });
  return calls;
}

it('sends every request at the role, and none once disposed', async () => {
  const calls = served(() => Response.json({}));
  const transport = actingTransport({ group: 'grp_1', role: 'member' }, win);
  await transport.fetch('/api/my/artifacts/doc/annotations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(calls).toEqual([{ url: '/api/my/artifacts/doc/annotations', acting: HEADER, accept: null }]);
  // Each transport streams on its own: two mounts at one role never share a connection one of them may close.
  expect(transport.key).toMatch(/^acting:grp_1; role=member#\d+$/);
  expect(actingTransport({ group: 'grp_1', role: 'member' }, win).key).not.toBe(transport.key);
  transport.dispose();
  await expect(transport.fetch('/api/x')).rejects.toThrow();
  expect(calls).toHaveLength(1);
});

it('reads the event stream with the role and hands each frame on as an EventSource would', async () => {
  let push!: (text: string) => void, end!: () => void;
  const calls = served(() => new Response(new ReadableStream({ start(controller) {
    push = (text) => controller.enqueue(new TextEncoder().encode(text)); end = () => controller.close();
  } }), { headers: { 'content-type': 'text/event-stream' } }));
  const transport = actingTransport({ group: 'grp_1', role: 'member' }, win);
  const source = transport.source('/a/doc/events?since=4');
  const heard: Array<[string, string, string]> = [];
  let opened = 0, failed = 0;
  source.onopen = () => { opened++; };
  source.onerror = () => { failed++; };
  source.onmessage = (event) => heard.push(['message', event.data, event.lastEventId]);
  source.addEventListener('annotations', (event) => heard.push(['annotations', event.data, event.lastEventId]));
  await vi.waitFor(() => expect(opened).toBe(1));
  expect(calls).toEqual([{ url: '/a/doc/events?since=4', acting: HEADER, accept: 'text/event-stream' }]);
  // A comment, a split frame, a CRLF line ending split across chunks, a named event and a multi-line one.
  push(': keepalive\n\nid: 5\ndata: {"v"');
  push(':1}\n\nevent: annotations\r');
  push('\ndata: {}\n\ndata: a\ndata: b\n\n');
  await vi.waitFor(() => expect(heard).toHaveLength(3));
  expect(heard).toEqual([['message', '{"v":1}', '5'], ['annotations', '{}', '5'], ['message', 'a\nb', '5']]);
  // Its end is an error the stream reconnects from; a closed source says nothing more.
  end();
  await vi.waitFor(() => expect(failed).toBe(1));
  source.close();
  expect(failed).toBe(1);
});

it('fails a stream the door refuses, or that is not an event stream', async () => {
  served((url) => url.includes('refused') ? Response.json({ error: 'forbidden', acting_role: 'member' }, { status: 403 }) : Response.json({}));
  const transport = actingTransport({ group: 'grp_1', role: 'member' }, win);
  for (const url of ['/a/doc/events?refused=1', '/a/doc/events']) {
    const source = transport.source(url);
    let opened = 0, failed = 0;
    source.onopen = () => { opened++; };
    source.onerror = () => { failed++; };
    await vi.waitFor(() => expect(failed).toBe(1));
    expect(opened).toBe(0);
  }
});

it('shows an image read at the role: an app address as its bytes, the asset door as its stored address, nothing else', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:at-role');
  const revoked = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const calls = served((url, init) => {
    if (url.startsWith('/a/doc/assets')) return new Headers(init.headers).get('accept') === 'application/json' ? Response.json({ url: '/assets/ab12.png' }) : new Response(null, { status: 302 });
    if (url.startsWith('/a/up/raw')) return new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } });
    if (url.startsWith('/api/my/artifacts/doc/comment-images/i1')) return new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/webp' } });
    return new Response('<html>', { headers: { 'content-type': 'text/html' } });
  });
  const transport = actingTransport({ group: 'grp_1', role: 'member' }, win);
  expect(await transport.image('/api/my/artifacts/doc/comment-images/i1?variant=thumbnail')).toBe('blob:at-role');
  expect(await transport.image('/a/up/raw')).toBe('blob:at-role');
  expect(await transport.image('/a/doc/assets?u=https%3A%2F%2Fimg.test%2Fa.png')).toBe('/assets/ab12.png'.replace(/^/, 'https://app.test'));
  // Not an image, an app page read at own access, another origin: nothing.
  expect(await transport.image('/api/my/artifacts/doc/comment-images/other')).toBeNull();
  expect(await transport.image('/a/doc')).toBeNull();
  expect(await transport.image('https://elsewhere.test/a.png')).toBeNull();
  // Asked once per address.
  expect(await transport.image('/a/up/raw')).toBe('blob:at-role');
  expect(calls.every(({ acting }) => acting === HEADER)).toBe(true);
  expect(calls.filter(({ url }) => url === '/a/up/raw')).toHaveLength(1);
  expect(calls.find(({ url }) => url.startsWith('/a/doc/assets'))?.accept).toBe('application/json');
  transport.dispose();
  await vi.waitFor(() => expect(revoked).toHaveBeenCalledTimes(2));
});
