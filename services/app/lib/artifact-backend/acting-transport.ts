/**
 * THE TRANSPORT AT AN ACTING ROLE (contracts acting): how a backend (./types BackendTransport) reaches the app for a
 * person shown a document at a lower role in one group, from a page on the app's own origin (the host comments module,
 * solid/document/browser-host-comments). One value, the mount's acting, makes all three ways it reaches the app carry it:
 *
 *  - every request: `X-Artifactbin-Acting` set on it, so each door decides at that role (server/acting-admission);
 *  - the live stream: read with `fetch` as an event stream (an EventSource can send no header), parsed here, and handed to
 *    lib/http/live-stream as its source, which keeps its reconnecting, heartbeat and resume rules;
 *  - images: an app address is read through the same requests and shown from the bytes (`blob:`), never loaded by an
 *    `<img>` at the person's own access. The first-view asset door (`/a/<id>/assets?u=`) is asked for its JSON answer,
 *    the stored image's public address, which carries no credential; an address the header does not apply to, and
 *    that is not one of the app's public files, is not shown at all.
 *
 * Nothing here falls back to the browser's own: a refused request is refused, a broken stream reconnects through this,
 * and an image that cannot be read this way shows its alt text. `dispose` ends every stream and frees every image.
 */
import { ACTING_HEADER, actingApplies, type ActingRole } from '@artifactbin/contracts/acting';
import { documentHostServes } from '@artifactbin/contracts/url-space';
import type { LiveSource, LiveSourceFactory } from '@/lib/http/live-stream';
import type { BackendTransport } from './types';

export interface ActingTransport extends BackendTransport {
  source: LiveSourceFactory;
  image(url: string): Promise<string | null>;
  dispose(): void;
}

/** Each transport's own stream key: two mounts at one role never share a stream (one may be disposed first). */
let transports = 0;

/** The transport for `acting`, on the page `win` (the app's own origin). */
export function actingTransport(acting: { group: string; role: ActingRole }, win: Window = window): ActingTransport {
  const value = `${acting.group}; role=${acting.role}`;
  const origin = win.location.origin;
  const streams = new Set<AbortController>();
  const images = new Map<string, Promise<string | null>>();
  let disposed = false;

  const send = (path: string, init: RequestInit = {}): Promise<Response> => {
    if (disposed) return Promise.reject(new TypeError('This view was closed.'));
    const headers = new Headers(init.headers);
    headers.set(ACTING_HEADER, value);
    return fetch(path, { ...init, headers, credentials: 'same-origin' });
  };

  /** The app address `url` names, or null for another origin's (or an unreadable one). */
  const appPath = (url: string): URL | null => {
    try { const at = new URL(url, origin); return at.origin === origin ? at : null; } catch { return null; }
  };
  const bytes = async (path: string): Promise<string | null> => {
    const response = await send(path).catch(() => null);
    if (!response?.ok || !(response.headers.get('content-type') ?? '').startsWith('image/')) { void response?.body?.cancel().catch(() => {}); return null; }
    const blob = await response.blob().catch(() => null);
    return blob && !disposed ? URL.createObjectURL(blob) : null;
  };
  const read = async (url: string): Promise<string | null> => {
    const at = appPath(url);
    if (!at) return null;
    if (/^\/a\/[A-Za-z0-9]+\/assets\/?$/.test(at.pathname)) {
      const response = await send(at.pathname + at.search, { headers: { accept: 'application/json' } }).catch(() => null);
      const answer = response?.ok ? await response.json().catch(() => null) as { url?: unknown } | null : null;
      if (typeof answer?.url !== 'string') return null;
      const stored = appPath(answer.url);
      if (stored) return actingApplies(stored.pathname) ? bytes(stored.pathname + stored.search) : documentHostServes(stored.pathname) ? stored.href : null;
      // Another origin: the app's assets origin, whose stored bytes carry no credential.
      try { const away = new URL(answer.url); return away.protocol === 'https:' || away.protocol === 'http:' ? away.href : null; } catch { return null; }
    }
    if (documentHostServes(at.pathname)) return at.href;
    return actingApplies(at.pathname) ? bytes(at.pathname + at.search) : null;
  };

  return {
    key: `acting:${value}#${++transports}`,
    fetch: send,
    image(url) {
      if (disposed) return Promise.resolve(null);
      let shown = images.get(url);
      if (!shown) {
        shown = read(url).catch(() => null);
        images.set(url, shown);
        // A refusal or a failure is asked again next time, never remembered.
        void shown.then((address) => { if (address === null && images.get(url) === shown) images.delete(url); });
      }
      return shown;
    },
    source: (url) => eventStream(url, send, streams),
    dispose() {
      disposed = true;
      for (const stream of streams) stream.abort();
      streams.clear();
      for (const shown of images.values()) void shown.then((address) => { if (address?.startsWith('blob:')) URL.revokeObjectURL(address); });
      images.clear();
    },
  };
}

/**
 * An event stream read with `send`, as much of an EventSource as lib/http/live-stream drives: `onopen` once the door
 * answers 200 with an event stream, each frame as a MessageEvent (its `event:` name, else `message`; its `id:` as
 * `lastEventId`), and `onerror` once when it fails or ends, after which it is spent (live-stream opens another).
 */
function eventStream(url: string, send: (path: string, init?: RequestInit) => Promise<Response>, streams: Set<AbortController>): LiveSource {
  const controller = new AbortController();
  streams.add(controller);
  const listeners = new Map<string, Set<(event: MessageEvent) => void>>();
  let closed = false;
  const source: LiveSource = {
    onopen: null, onmessage: null, onerror: null,
    addEventListener(type, listener) { let set = listeners.get(type); if (!set) listeners.set(type, set = new Set()); set.add(listener); },
    close() { closed = true; streams.delete(controller); controller.abort(); },
  };
  const fail = () => { if (closed) return; source.close(); source.onerror?.(new Event('error')); };
  const dispatch = (type: string, data: string, lastEventId: string) => {
    if (closed) return;
    const event = new MessageEvent(type, { data, lastEventId });
    if (type === 'message') source.onmessage?.(event);
    for (const listener of [...listeners.get(type) ?? []]) listener(event);
  };
  void (async () => {
    const response = await send(url, { headers: { accept: 'text/event-stream' }, cache: 'no-store', signal: controller.signal }).catch(() => null);
    if (!response?.ok || !response.body || !(response.headers.get('content-type') ?? '').includes('text/event-stream')) { void response?.body?.cancel().catch(() => {}); fail(); return; }
    if (closed) { void response.body.cancel().catch(() => {}); return; }
    source.onopen?.(new Event('open'));
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let pending = '', data: string[] = [], name = '', lastEventId = '';
    const line = (text: string) => {
      if (text === '') {
        if (data.length) dispatch(name || 'message', data.join('\n'), lastEventId);
        data = []; name = '';
        return;
      }
      if (text.startsWith(':')) return;
      const colon = text.indexOf(':');
      const field = colon === -1 ? text : text.slice(0, colon);
      let value = colon === -1 ? '' : text.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'data') data.push(value);
      else if (field === 'event') name = value;
      else if (field === 'id' && !value.includes('\0')) lastEventId = value;
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || closed) break;
        pending += decoder.decode(value, { stream: true });
        // A `\r` that ends the chunk waits: its `\n` may open the next one.
        const lines = pending.split(/\r\n|\n|\r(?!$)/);
        pending = lines.pop() ?? '';
        for (const text of lines) line(text);
      }
    } catch { /* aborted or broken: the stream ends below */ }
    fail();
  })();
  return source;
}
