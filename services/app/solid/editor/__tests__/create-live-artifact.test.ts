import { createSignal } from 'solid-js';
import { afterEach, expect, it, vi } from 'vitest';
import { fakeBackend } from '@/test/helpers/artifact-backend';
import type { ArtifactBackend } from '@/lib/artifact-backend';
import { createLiveArtifact } from '../create-live-artifact';
import { renderHook } from '@/solid/__tests__/helpers';

type Handlers = Parameters<ArtifactBackend['live']>[0];

const frame = (version: number, editId = 'e-remote') => ({ version, edit_id: editId, nodes: [], by: null }) as never;

function liveBackend(liveFrame: ArtifactBackend['liveFrame']) {
  let handlers: Handlers | undefined;
  const unsubscribe = vi.fn();
  const live = vi.fn((h: Handlers) => { handlers = h; return unsubscribe; }) as unknown as ArtifactBackend['live'];
  const backend = fakeBackend({}, { live, liveFrame });
  return {
    backend, unsubscribe,
    ping: (p: { version: number; editId: string; live?: number; by?: string | null; title?: string | null }) => handlers!.onPing({ by: null, title: null, ...p }),
    wake: () => handlers!.onWake?.(),
    data: () => handlers!.onData?.({datasets:['garden']} as never),
    dataFrame: (frame: { datasets: string[]; version: number; revisions?: Record<string, string> }) => handlers!.onData?.(frame),
  };
}

afterEach(() => { vi.useRealTimers(); });
/** On the faked clock, a minute passes (and every promise it frees settles): "not yet" holds however long it waits. */
const aWhile = () => vi.advanceTimersByTimeAsync(60_000);

it('fetches and surfaces a genuinely newer frame', async () => {
  const { backend, ping } = liveBackend(vi.fn(async () => frame(3)));
  const { result: live } = renderHook(() => createLiveArtifact({ backend, id: 'a1', initialEditId: 'e0', initialVersion: 1 }));
  expect(live()).toBeNull();
  ping({ version: 3, editId: 'e-remote' });
  await vi.waitFor(() => expect(live()?.version).toBe(3));
});

it('drops a ping that echoes the version this page was served with', async () => {
  const liveFrame = vi.fn(async () => frame(1));
  const { backend, ping } = liveBackend(liveFrame);
  const { result: live } = renderHook(() => createLiveArtifact({ backend, id: 'a1', initialEditId: 'e0', initialVersion: 1 }));
  ping({ version: 1, editId: 'e0' });
  await Promise.resolve();
  expect(liveFrame).not.toHaveBeenCalled();
  expect(live()).toBeNull();
});

it('drops a ping the caller identifies as its own accepted write', async () => {
  const liveFrame = vi.fn(async () => frame(4));
  const { backend, ping } = liveBackend(liveFrame);
  const { result: live } = renderHook(() => createLiveArtifact({
    backend, id: 'a1', initialEditId: 'e0', initialVersion: 1, isOwnFrame: (editId) => editId === 'mine',
  }));
  ping({ version: 4, editId: 'mine' });
  await Promise.resolve();
  expect(liveFrame).not.toHaveBeenCalled();
  expect(live()).toBeNull();
});

it('holds a ping the caller cannot place yet (its save is on the wire) and fetches nothing when it was its own', async () => {
  vi.useFakeTimers();
  const liveFrame = vi.fn(async () => frame(4));
  const { backend, ping } = liveBackend(liveFrame);
  let settle!: (own: boolean) => void;
  const { result: live } = renderHook(() => createLiveArtifact({
    backend, id: 'a1', initialEditId: 'e0', initialVersion: 1, isOwnFrame: () => new Promise<boolean>((r) => { settle = r; }),
  }));
  ping({ version: 4, editId: 'mine' });
  await aWhile();
  expect(liveFrame, 'nothing fetched while undecided').not.toHaveBeenCalled();
  settle(true);
  await aWhile();
  expect(liveFrame).not.toHaveBeenCalled();
  expect(live()).toBeNull();
});

it('fetches a held ping once the caller places it as someone else\'s write', async () => {
  vi.useFakeTimers();
  const liveFrame = vi.fn(async () => frame(4, 'theirs'));
  const { backend, ping } = liveBackend(liveFrame);
  let settle!: (own: boolean) => void;
  const { result: live } = renderHook(() => createLiveArtifact({
    backend, id: 'a1', initialEditId: 'e0', initialVersion: 1, isOwnFrame: () => new Promise<boolean>((r) => { settle = r; }),
  }));
  ping({ version: 4, editId: 'theirs' });
  await aWhile();
  expect(liveFrame).not.toHaveBeenCalled();
  settle(false);
  await vi.waitFor(() => expect(live()?.version).toBe(4));
  expect(liveFrame).toHaveBeenCalledOnce();
});

it('a remote ping during typing is fetched only after typing goes quiet', async () => {
  vi.useFakeTimers();
  const liveFrame = vi.fn(async () => frame(4, 'theirs'));
  const { backend, ping } = liveBackend(liveFrame);
  let quiet!: () => void;
  const { result: live } = renderHook(() => createLiveArtifact({
    backend, id: 'a1', initialEditId: 'e0', initialVersion: 1, whenIdle: () => new Promise<void>((r) => { quiet = r; }),
  }));
  ping({ version: 4, editId: 'theirs' });
  await aWhile();
  expect(liveFrame, 'not fetched while the user types').not.toHaveBeenCalled();
  quiet();
  await vi.waitFor(() => expect(live()?.version).toBe(4));
  expect(liveFrame).toHaveBeenCalledOnce();
});

it('a remote ping after typing stops is fetched at once', async () => {
  const liveFrame = vi.fn(async () => frame(4, 'theirs'));
  const { backend, ping } = liveBackend(liveFrame);
  const { result: live } = renderHook(() => createLiveArtifact({
    backend, id: 'a1', initialEditId: 'e0', initialVersion: 1, whenIdle: () => Promise.resolve(),
  }));
  ping({ version: 4, editId: 'theirs' });
  await vi.waitFor(() => expect(live()?.version).toBe(4));
  expect(liveFrame).toHaveBeenCalledOnce();
});

it('a ping that arrives while a held fetch waits is folded into it: one fetch, the newest head', async () => {
  vi.useFakeTimers();
  const liveFrame = vi.fn(async () => frame(5, 'theirs-2'));
  const { backend, ping } = liveBackend(liveFrame);
  let quiet!: () => void;
  const { result: live } = renderHook(() => createLiveArtifact({
    backend, id: 'a1', initialEditId: 'e0', initialVersion: 1, whenIdle: () => new Promise<void>((r) => { quiet = r; }),
  }));
  ping({ version: 4, editId: 'theirs' });
  await aWhile();
  ping({ version: 5, editId: 'theirs-2' });
  await aWhile();
  quiet();
  await vi.waitFor(() => expect(live()?.version).toBe(5));
  await aWhile();
  expect(liveFrame).toHaveBeenCalledOnce();
});

it('never rewinds the seen-version floor, even for a frame it declined to fetch', async () => {
  const liveFrame = vi.fn(async () => frame(5));
  const { backend, ping } = liveBackend(liveFrame);
  const { result: live } = renderHook(() => createLiveArtifact({
    backend, id: 'a1', initialEditId: 'e0', initialVersion: 1, isOwnFrame: (editId) => editId === 'mine',
  }));
  ping({ version: 5, editId: 'mine' }); // seen advances to 5, but is own-frame: not fetched
  await Promise.resolve();
  ping({ version: 3, editId: 'other' }); // older than the floor: dropped outright
  await Promise.resolve();
  expect(liveFrame).not.toHaveBeenCalled();
  expect(live()).toBeNull();
});

it('never subscribes when disabled', () => {
  const live = vi.fn();
  const backend = fakeBackend({}, { live: live as never });
  renderHook(() => createLiveArtifact({ backend, id: 'a1', initialEditId: 'e0', initialVersion: 1, enabled: false }));
  expect(live).not.toHaveBeenCalled();
});

it('unsubscribes when the connection identity changes', async () => {
  const { backend, unsubscribe } = liveBackend(vi.fn(async () => frame(2)));
  const [id, setId] = createSignal('a1');
  renderHook(() => createLiveArtifact({ backend, get id() { return id(); }, initialEditId: 'e0', initialVersion: 1 }));
  expect(unsubscribe).not.toHaveBeenCalled();
  setId('a2');
  await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalled());
});

it('retries a failed frame fetch with backoff and marks the version seen only once it lands', async () => {
  vi.useFakeTimers();
  let calls = 0;
  const liveFrame = vi.fn(async () => {
    calls++;
    if (calls === 1) throw new TypeError('Failed to fetch'); // offline
    if (calls === 2) return null; // a 502 from the proxy: refused, not a frame
    return frame(3);
  });
  const { backend, ping } = liveBackend(liveFrame);
  const { result: live } = renderHook(() => createLiveArtifact({ backend, id: 'a1', initialEditId: 'e0', initialVersion: 1 }));
  ping({ version: 3, editId: 'e-remote' });
  await vi.advanceTimersByTimeAsync(0);
  expect(liveFrame).toHaveBeenCalledTimes(1);
  expect(live()).toBeNull();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(liveFrame, 'retried after the first backoff step').toHaveBeenCalledTimes(2);
  expect(live()).toBeNull();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(liveFrame).toHaveBeenCalledTimes(3);
  expect(live()?.version).toBe(3);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(liveFrame, 'nothing more once it landed').toHaveBeenCalledTimes(3);
});

it('a reconnect\'s catch-up ping for a version whose fetch failed fetches it again at once', async () => {
  vi.useFakeTimers();
  let fail = true;
  const liveFrame = vi.fn(async () => { if (fail) throw new TypeError('Failed to fetch'); return frame(4); });
  const { backend, ping } = liveBackend(liveFrame);
  const { result: live } = renderHook(() => createLiveArtifact({ backend, id: 'a1', initialEditId: 'e0', initialVersion: 1 }));
  ping({ version: 4, editId: 'e4' });
  await vi.advanceTimersByTimeAsync(0);
  expect(liveFrame).toHaveBeenCalledTimes(1);
  fail = false;
  ping({ version: 4, editId: 'e4' }); // the stream reopened: its first frame is the head
  await vi.advanceTimersByTimeAsync(0);
  expect(liveFrame).toHaveBeenCalledTimes(2);
  expect(live()?.version).toBe(4);
});

it('a head older than the one announced (a lagging read) is retried, not taken as the news', async () => {
  vi.useFakeTimers();
  const liveFrame = vi.fn().mockResolvedValueOnce(frame(2)).mockResolvedValue(frame(3));
  const { backend, ping } = liveBackend(liveFrame);
  const { result: live } = renderHook(() => createLiveArtifact({ backend, id: 'a1', initialEditId: 'e0', initialVersion: 1 }));
  ping({ version: 3, editId: 'e3' });
  await vi.advanceTimersByTimeAsync(0);
  expect(live()).toBeNull();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(live()?.version).toBe(3);
});

it('on wake (visible, online) reads the head once and surfaces only a strictly newer version', async () => {
  const liveFrame = vi.fn(async () => frame(1, 'e0'));
  const { backend, wake } = liveBackend(liveFrame);
  const { result: live } = renderHook(() => createLiveArtifact({ backend, id: 'a1', initialEditId: 'e0', initialVersion: 1 }));
  wake();
  await vi.waitFor(() => expect(liveFrame).toHaveBeenCalledTimes(1));
  expect(live(), 'nothing new: nothing changes').toBeNull();
  liveFrame.mockResolvedValue(frame(6));
  wake();
  await vi.waitFor(() => expect(live()?.version).toBe(6));
});

it('a page coming back online retries a frame fetch that failed while offline at once, not after its backoff', async () => {
  vi.useFakeTimers();
  let offline = true;
  const liveFrame = vi.fn(async () => { if (offline) throw new TypeError('Failed to fetch'); return frame(5); });
  const { backend, ping, wake } = liveBackend(liveFrame);
  const { result: live } = renderHook(() => createLiveArtifact({ backend, id: 'a1', initialEditId: 'e0', initialVersion: 1 }));
  ping({ version: 5, editId: 'e5' }); // the ping got through; the fetch did not
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(30_000); // offline for a while: backoff grows
  const calls = liveFrame.mock.calls.length;
  offline = false;
  wake();
  await vi.advanceTimersByTimeAsync(0);
  expect(liveFrame).toHaveBeenCalledTimes(calls + 1);
  expect(live()?.version).toBe(5);
});


it('refreshes native publication once without fetching a JSX frame or replaying data changes', () => {
 const liveFrame=vi.fn(async()=>frame(2));
 const {backend,ping,data,wake}=liveBackend(liveFrame);
 const reload=vi.fn(); const invalidate=vi.fn();
 renderHook(()=>createLiveArtifact({backend,id:'html1',initialEditId:'initial',initialVersion:1,onPublication:reload,onData:invalidate}));
 data(); wake();
 expect(reload).not.toHaveBeenCalled();
 expect(invalidate).toHaveBeenCalledOnce();
 ping({version:2,editId:'saved'}); ping({version:2,editId:'saved'}); ping({version:1,editId:'initial'});
 expect(reload).toHaveBeenCalledExactlyOnceWith(2,'saved',null,0);
 expect(liveFrame).not.toHaveBeenCalled();
});

it('delivers each newer native publication once, in version order, for the page to follow', () => {
 const {backend,ping}=liveBackend(vi.fn(async()=>frame(2)));
 const follow=vi.fn();
 renderHook(()=>createLiveArtifact({backend,id:'html1',initialEditId:'initial',initialVersion:1,onPublication:follow}));
 ping({version:2,editId:'two'}); ping({version:4,editId:'four',title:'Launch plan'}); ping({version:3,editId:'three'}); ping({version:4,editId:'four'});
 // Each carries the version's title: the page's header follows a doc that names itself from its heading.
 expect(follow.mock.calls).toEqual([[2,'two',null,0],[4,'four','Launch plan',0]]);
});

it('delivers live text within a version (a higher live revision) as a publication, in (version, live) order', () => {
 const {backend,ping}=liveBackend(vi.fn(async()=>frame(2)));
 const follow=vi.fn();
 renderHook(()=>createLiveArtifact({backend,id:'html1',initialEditId:'initial',initialVersion:1,onPublication:follow}));
 // An older or equal live revision than the last announced is not news; a higher one is, and a new version resets it.
 ping({version:1,editId:'initial',live:0}); ping({version:1,editId:'initial',live:3}); ping({version:1,editId:'initial',live:2});
 ping({version:1,editId:'initial',live:5,title:'Typed live'}); ping({version:1,editId:'initial',live:4});
 ping({version:2,editId:'two',live:1}); ping({version:2,editId:'two',live:6});
 expect(follow.mock.calls).toEqual([[1,'initial',null,3],[1,'initial','Typed live',5],[2,'two',null,1],[2,'two',null,6]]);
});

it('never refreshes the native archived view when a publication arrives', () => {
 const {backend}=liveBackend(vi.fn(async()=>frame(2)));
 const reload=vi.fn();
 renderHook(()=>createLiveArtifact({backend,id:'html1',initialEditId:'initial',initialVersion:1,enabled:false,onPublication:reload}));
 expect(backend.live).not.toHaveBeenCalled();
 expect(reload).not.toHaveBeenCalled();
});

it('forwards a native data name only when its revision moved, across reconnects', () => {
 const {backend,dataFrame}=liveBackend(vi.fn(async()=>frame(1)));
 const invalidate=vi.fn();
 renderHook(()=>createLiveArtifact({backend,id:'html1',initialEditId:'initial',initialVersion:1,onPublication:vi.fn(),onData:invalidate}));
 // Every (re)connection opens with every name; an unchanged revision is not news.
 dataFrame({datasets:['queries','orders'],version:1,revisions:{queries:'missing',orders:'dataset:d1:3:e3:true'}});
 dataFrame({datasets:['queries','orders'],version:1,revisions:{queries:'missing',orders:'dataset:d1:3:e3:true'}});
 dataFrame({datasets:['queries','orders'],version:1,revisions:{queries:'missing',orders:'dataset:d1:4:e4:true'}});
 // A frame without revisions (a dataset document, membership) is forwarded as it is.
 dataFrame({datasets:['_members'],version:1});dataFrame({datasets:['_members'],version:1});
 expect(invalidate.mock.calls.map(([event])=>event.datasets)).toEqual([['queries','orders'],['orders'],['_members'],['_members']]);
});

it('the opening data frame forwards only names whose revision moved since the page was served, so its first reads are not repeated', () => {
 const served={queries:'missing',orders:'dataset:d1:3:e3:true'};
 const opened=(revisions:Record<string,string>)=>{
  const {backend,dataFrame}=liveBackend(vi.fn(async()=>frame(1)));
  const invalidate=vi.fn();
  renderHook(()=>createLiveArtifact({backend,id:'html1',initialEditId:'initial',initialVersion:1,onPublication:vi.fn(),onData:invalidate,servedRevisions:served}));
  dataFrame({datasets:Object.keys(revisions),version:1,revisions});
  return {invalidate,dataFrame};
 };
 // Nothing written between the serve and the stream's open: nothing to read again; a later write still arrives.
 const quiet=opened(served);
 expect(quiet.invalidate).not.toHaveBeenCalled();
 quiet.dataFrame({datasets:['queries','orders'],version:1,revisions:{queries:'missing',orders:'dataset:d1:4:e4:true'}});
 expect(quiet.invalidate.mock.calls.map(([event])=>event.datasets)).toEqual([['orders']]);
 // A write that landed before the stream listened: the opening frame's moved revision is forwarded.
 const raced=opened({queries:'missing',orders:'dataset:d1:4:e4:true'});
 expect(raced.invalidate.mock.calls.map(([event])=>event.datasets)).toEqual([['orders']]);
});
