import {RemoteUnreachable} from './apollo/apollo-contracts';
/**
 * Unframed SQL goes to this page's own-host door, credential-free and read-only. A verified publishing
 * host decides anonymous readership itself. On the canonical host only an export capture's key admits an
 * opaque request; its existing key contract is unchanged. Loaded lazily; the reader carries no SQL code.
 */
/**
 * A guest embed (contract `embedded`) reads the same way at its own origin's guest door, `/a/<page>/sql` (server/pages-host),
 * which reads as nobody, read-only: `door` names it.
 */
export function createDomainSql(page:{pageId:string;revision:string},location:Pick<Location,'href'>,send:typeof fetch,door:'domain'|'embed'='domain'){
 const key=new URL(location.href).searchParams.get('key');
 const path=door==='embed'?`/a/${encodeURIComponent(page.pageId)}/sql`:`/api/artifacts/${encodeURIComponent(page.pageId)}/sql`;
 return async(request:{sql?:string;query?:string;params:Record<string,string|number|boolean|null>}):Promise<unknown>=>{
  let response:Response;
  try{response=await send(new URL(path,location.href),{method:'POST',credentials:'omit',redirect:'error',cache:'no-store',headers:{'content-type':'text/plain;charset=UTF-8'},body:JSON.stringify({...(request.query!==undefined?{query:request.query}:{sql:request.sql}),params:request.params,revision:page.revision,readOnly:true,...(key?{key}:{})})});}
  catch{throw new RemoteUnreachable('This page could not reach its data');}
  return response.json().catch(()=>({error:'unexpected',message:`Data request failed (${response.status})`}));
 };
}
/**
 * Live reads on a publishing host: the page has no app frame to relay dataset changes, so it follows its own guest
 * event stream (`/a/<id>/events`, already in the page's connect-src; the host answers it as a guest). Each `data`
 * frame names the links whose shared revision moved; a name is passed on once per revision, so a reconnect's
 * opening frame re-reads only what changed while it was away. `served` (config `dataRevisions`) is each link's revision
 * when the page was served, before any read: the first opening frame, which names every link, re-reads only a link
 * written since, so each watch reads once at load and a write that landed before the stream listened still arrives. A stream the host refused (503 at capacity) is closed
 * for good by the browser, so it is opened again after the host's `Retry-After` (30 s). An export capture (`key`)
 * opens nothing.
 */
const REOPEN_MS=30_000;
export function followDomainEvents(pageId:string,location:Pick<Location,'href'>,Source:typeof EventSource,changed:(names:readonly string[])=>void,served:Readonly<Record<string,string>>={}):()=>void{
 if(new URL(location.href).searchParams.has('key'))return()=>{};
 const url=new URL(`/a/${encodeURIComponent(pageId)}/events`,location.href);
 const seen=new Map<string,string>(Object.entries(served));
 let source:EventSource|null=null,timer:ReturnType<typeof setTimeout>|undefined,stopped=false;
 const open=()=>{
  const current=source=new Source(url);
  current.addEventListener('data',(event)=>{
   let frame:{datasets?:unknown;revisions?:Record<string,unknown>};
   try{frame=JSON.parse((event as MessageEvent<string>).data);}catch{return;}
   const names=Array.isArray(frame.datasets)?frame.datasets.filter((name):name is string=>typeof name==='string'):[];
   const moved=names.filter((name)=>{
    const revision=frame.revisions?.[name];
    if(typeof revision!=='string')return true;
    if(seen.get(name)===revision)return false;
    seen.set(name,revision);return true;
   });
   if(moved.length)changed(moved);
  });
  // CLOSED (2): the browser will not retry this one; CONNECTING: it is retrying by itself.
  current.addEventListener('error',()=>{if(!stopped&&current===source&&current.readyState===2)timer=setTimeout(open,REOPEN_MS);});
 };
 open();
 return()=>{stopped=true;clearTimeout(timer);source?.close();};
}
