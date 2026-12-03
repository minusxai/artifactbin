/**
 * ONE RECONNECTING SERVER-SENT-EVENTS STREAM, owned by the page rather than by the browser.
 *
 * A bare EventSource gives up for good on any non-2xx answer (a 502 from a proxy while the app
 * restarts, the events door's own 503 at capacity) and cannot tell a half-open TCP stream (laptop
 * sleep, Wi-Fi change, NAT timeout) from a quiet one. Every live stream in the app goes through this
 * instead:
 *
 *  - ANY error or close is answered by closing the source and opening a fresh one after an
 *    exponential backoff (1 s doubling to a 30 s cap, with jitter). The first event of a working
 *    stream resets the backoff. A reopen needs no bookkeeping: the server's first frame is always
 *    the current head (app/a/[id]/events), so reconnecting IS catching up.
 *  - The server sends a named `keepalive` event every 15 s (a comment line never reaches script).
 *    `LIVE_SILENCE_MS` without any event means the stream is dead, and it is reopened.
 *  - When the page becomes visible again or the browser comes back online, a stream that has been
 *    silent past `LIVE_STALE_MS` (or is waiting out a backoff) is reopened at once; a stream that is
 *    demonstrably alive instead asks its owner to check the head itself (`onWake`).
 *  - RESUMING: a door that names its position (the SSE `id:` field — the document door's dataset
 *    marks, app/a/[id]/events) is asked on reopen for what moved since (`?since=<last id>`), so a
 *    `data` wakeup that fell into the gap arrives on reconnect rather than never. A reopened stream's
 *    first event tells the owner it is delivering again (`onReconnect`): what it shows may need a re-read.
 *  - THE BUILD: the heartbeat names the deployment's build (`{"build":…}`, lib/http/app-build); every
 *    stream reports it to the page's build observers (`observeLiveBuild`), which is how an open tab
 *    learns a deploy happened before one of its lazy chunks is missing.
 */

/** The named event both live doors send as their heartbeat. Old clients ignore an unknown event name. */
export const LIVE_KEEPALIVE_EVENT = 'keepalive';
/** How often the servers send it. */
export const LIVE_KEEPALIVE_MS = 15_000;
/** Silence after which a stream is treated as dead: three missed heartbeats. */
export const LIVE_SILENCE_MS = 45_000;
/** Silence after which a page coming back (visible, online) reopens rather than trusting the stream. */
export const LIVE_STALE_MS = 20_000;
const LIVE_BACKOFF_MS = 1_000;
export const LIVE_BACKOFF_MAX_MS = 30_000;

/** The wait before retry `attempt` (0-based): exponential to the cap, then "equal jitter" (half fixed, half random). */
export function liveBackoffDelay(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(LIVE_BACKOFF_MAX_MS, LIVE_BACKOFF_MS * 2 ** Math.max(0, attempt));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

/** The slice of `window` the stream listens on; injectable so a test can drive visibility and connectivity. */
export interface LiveStreamHost {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  document?: { visibilityState?: string; addEventListener(type: string, listener: () => void): void; removeEventListener(type: string, listener: () => void): void };
}

export interface LiveStreamOptions {
  /** The door; a function is asked again at every (re)open, for a door whose position is its own query (lib/artifact-backend/region-http). */
  url: string | (() => string);
  /** The default (unnamed) `message` frame's data. */
  onMessage?: (data: string) => void;
  /** Preserve the delivered SSE cursor when a consumer changes channel subscriptions. */
  onCursor?: (cursor: string) => void;
  /** Named frames, by event name. */
  events?: Record<string, (data: string) => void>;
  /** The page came back while the stream still looks alive: check the current head out of band. */
  onWake?: () => void;
  /** The stream broke (error, close or heartbeat silence) and a reopen is scheduled. */
  onError?: () => void;
  /** A stream that broke is delivering again: its first event after a reopen. */
  onReconnect?: () => void;
  host?: LiveStreamHost;
  random?: () => number;
  /**
   * The source each (re)open uses for the door's address; absent, the browser's EventSource. A stream that must carry
   * a header (an acting role: lib/artifact-backend acting-transport) brings its own, since an EventSource sends none.
   */
  source?: LiveSourceFactory;
}

export interface LiveStream {
  close(): void;
}

/** The slice of an EventSource the stream drives. */
export type LiveSource = {
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  addEventListener(type: string, listener: (event: MessageEvent) => void): void;
  close(): void;
};
export type LiveSourceFactory = (url: string) => LiveSource;
type Source = LiveSource;

const buildObservers = new Set<(build: string) => void>();

/** Hear the build every live stream's heartbeat names (lib/http/app-build). Returns the stop. */
export function observeLiveBuild(observer: (build: string) => void): () => void {
  buildObservers.add(observer);
  return () => { buildObservers.delete(observer); };
}

function heardHeartbeat(data: unknown): void {
  if (!buildObservers.size || typeof data !== 'string') return;
  let build: unknown;
  try { build = (JSON.parse(data) as { build?: unknown } | null)?.build; } catch { return; }
  if (typeof build !== 'string' || !build) return;
  for (const observer of [...buildObservers]) observer(build);
}

/** `url` asking for what moved since `cursor` (replacing whatever `since` it carried). */
function resumeUrl(url: string, cursor: string): string {
  const hash = url.indexOf('#');
  const base = hash === -1 ? url : url.slice(0, hash);
  const query = base.indexOf('?');
  const path = query === -1 ? base : base.slice(0, query);
  const params = new URLSearchParams(query === -1 ? '' : base.slice(query + 1));
  params.set('since', cursor);
  return `${path}?${params.toString()}`;
}

export function openLiveStream(options: LiveStreamOptions): LiveStream {
  const host: LiveStreamHost | undefined = options.host ?? (typeof window === 'undefined' ? undefined : window);
  const EventSourceCtor = (globalThis as { EventSource?: new (url: string) => Source }).EventSource;
  const sourceFor: LiveSourceFactory | null = options.source ?? (EventSourceCtor ? (url) => new EventSourceCtor(url) : null);
  let source: Source | null = null;
  let attempt = 0;
  let closed = false;
  let lastEvent = Date.now();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  /** The door's position, from the last frame that named one (SSE `id:`). */
  let cursor = '';
  /** The stream broke since it last delivered: its next event is a reconnect. */
  let broken = false;

  const armWatchdog = () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(fail, LIVE_SILENCE_MS);
  };
  /** Anything arrived: the server answered and is streaming, so the backoff starts over. */
  const heard = (event?: MessageEvent) => {
    lastEvent = Date.now();
    attempt = 0;
    armWatchdog();
    if (event?.lastEventId) { cursor = event.lastEventId; options.onCursor?.(cursor); }
    if (broken) { broken = false; options.onReconnect?.(); }
  };

  function open() {
    if (closed || !sourceFor) return;
    clearTimeout(retry);
    retry = undefined;
    source?.close();
    const url = typeof options.url === 'function' ? options.url() : options.url;
    const current = sourceFor(cursor ? resumeUrl(url, cursor) : url);
    source = current;
    // `lastEvent` is NOT reset here: a reopen that hangs while connecting has heard nothing, and a
    // page coming back online must treat it as stale rather than as a live stream.
    const mine = () => source === current && !closed;
    current.onopen = () => { if (mine()) armWatchdog(); };
    current.onmessage = (event) => { if (!mine()) return; heard(event); options.onMessage?.(String(event.data)); };
    for (const [name, handler] of Object.entries(options.events ?? {})) {
      current.addEventListener(name, (event) => { if (!mine()) return; heard(event); handler(String(event.data)); });
    }
    current.addEventListener(LIVE_KEEPALIVE_EVENT, (event) => { if (!mine()) return; heard(event); heardHeartbeat(event.data); });
    current.onerror = () => { if (mine()) fail(); };
    // A connect that hangs (offline, a black-holed route) is bounded by the same silence rule.
    armWatchdog();
  }

  function fail() {
    if (closed) return;
    clearTimeout(watchdog);
    source?.close();
    source = null;
    broken = true;
    clearTimeout(retry);
    retry = setTimeout(open, liveBackoffDelay(attempt++, options.random));
    options.onError?.();
  }

  const wake = () => {
    if (closed) return;
    if (!source || Date.now() - lastEvent > LIVE_STALE_MS) {
      attempt = 0;
      broken = true;
      open();
      return;
    }
    options.onWake?.();
  };
  const onVisibility = () => { if (host?.document?.visibilityState !== 'hidden') wake(); };
  host?.addEventListener('online', wake);
  host?.document?.addEventListener('visibilitychange', onVisibility);

  open();

  return {
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(retry);
      clearTimeout(watchdog);
      source?.close();
      source = null;
      host?.removeEventListener('online', wake);
      host?.document?.removeEventListener('visibilitychange', onVisibility);
    },
  };
}
