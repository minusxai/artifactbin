/** The initial reader's transport. Authoring/comment modules compose this port when opened. */
import {PRESENCE_EVENT,type PresenceFrame,type PresencePublication} from '@/lib/html-presence/contract';
import {STORY_ANNOTATIONS_EVENT,STORY_DATA_EVENT,type ArtifactDataEvent,type ArtifactLiveEvent,type ArtifactVersionPing} from '@/lib/html-reader/contract';
import {openDocumentStream} from './document-stream';
import type {ArtifactHead,BackendTransport,ReaderArtifactBackend} from './types';
// The reader's reads ride out a restart without carrying the comment backend's retry listeners (./retrying).
import {retryLazily} from '@/lib/http/retry-lazily';
const retried=async(send:()=>Promise<Response>)=>(await retryLazily(send)).response;
const JSON_HEADERS={'Content-Type':'application/json'};
/**
 * Anonymous mode is a read-only caller boundary, not account authorization. `transport`: how every request and the
 * stream reach the app (./types BackendTransport); absent, the browser's own.
 */
export interface ReaderHttpOptions {anonymous?:boolean; transport?:BackendTransport}
export function createReaderHttpBackend(id:string,options:ReaderHttpOptions={}):ReaderArtifactBackend {
 const credentials=options.anonymous?'omit' as const:'same-origin' as const;
 const transport=options.transport;
 // Looked up at call time, never captured: a test or a page may replace `fetch` after this backend exists.
 const send=(path:string,init?:RequestInit)=>transport?transport.fetch(path,init):init?fetch(path,init):fetch(path);
 const mine=`/api/my/artifacts/${id}`;
 return {
    unavailable:()=>null,
    async listAnnotations(status, options = {}) {
      const {readAnnotationPages} = await import('@/lib/annotations/pages');
      return readAnnotationPages(`${mine}/annotations${status ? `?status=${status}` : ''}`, {...options,...(credentials==='omit'?{credentials}: {})}, transport?.fetch);
    },

    async load() {
      const res = await retried(() => options.anonymous?send(mine,{credentials}):send(mine));
      return res.ok ? ((await res.json()) as ArtifactHead) : null;
    },
    async publishPresence(input: PresencePublication) {
      const response=await send(`/api/artifacts/${encodeURIComponent(id)}/presence`,{method:'POST',credentials,headers:JSON_HEADERS,body:JSON.stringify(input),keepalive:!input.visible});
      if(!response.ok)return null;const body=await response.json() as {id?:unknown;colorId?:unknown};
      if(typeof body.id!=='string')return null;
      // An old server returns only id. Keep it usable without pretending it supplied account authority.
      return typeof body.colorId==='string'&&/^[a-f0-9]{64}$/.test(body.colorId)?{id:body.id,colorId:body.colorId}:body.id;
    },
    live(handlers, options) {
      // Reconnecting, with a heartbeat watchdog and a catch-up on wake (lib/live-stream). A transport of its own reads
      // the stream through its own source, never the browser's EventSource (which could not carry what it carries).
      if(transport&&!transport.source)return ()=>{};
      const stream = openDocumentStream(id, {
        url: `/a/${id}/events${credentials==='omit'?'?anonymous=1':''}${options?.since ? `${credentials==='omit'?'&':'?'}since=${encodeURIComponent(options.since)}` : ''}`,
        onMessage: (data) => {
          let ping: ArtifactVersionPing;
          try { ping = JSON.parse(data) as ArtifactVersionPing; } catch { return; }
          handlers.onPing(ping);
        },
        events: {
          [PRESENCE_EVENT]: data => {try {const frame=JSON.parse(data) as Partial<PresenceFrame>|null;if(frame&&Array.isArray(frame.viewers)&&Number.isInteger(frame.total))handlers.onPresence?.(frame as PresenceFrame);}catch{}},
          [STORY_DATA_EVENT]: (data) => {
            try { handlers.onData(JSON.parse(data) as ArtifactDataEvent); } catch { /* a malformed frame is a dropped wakeup, nothing more */ }
          },
          [STORY_ANNOTATIONS_EVENT]: () => handlers.onAnnotations(),
        },
        onWake: handlers.onWake,
        onError: handlers.onConnectionChange,
        onReconnect: handlers.onConnectionChange,
      }, credentials==='omit', transport?.source ? {key:transport.key,source:transport.source} : undefined);
      return () => stream.close();
    },
    async liveFrame() {
      const r = await retried(() => send(`/a/${id}/events/frame`, { credentials }));
      return r.ok ? ((await r.json()) as ArtifactLiveEvent) : null;
    },
 };
}
