import {it,expect,vi} from 'vitest';
import {createDomainSql} from '../domain-reads';
const location={href:'https://blog.example.org/abc123-sales?x=1'};
it('sends an export capture\'s sql to the page SQL door with the key, read-only, and anonymous owner-host SQL without a key',async()=>{
 const rows={columns:[{name:'n',type:'integer'}],rows:[{n:2}]};
 const send=vi.fn<typeof fetch>(async()=>new Response(JSON.stringify(rows)));
 const capture=createDomainSql({pageId:'abc123',revision:'2'},{href:'http://localhost:3030/a/abc123/raw?chrome=0&key=123.abc.def'},send);
 const statement={sql:'select count(*) as n from sales',params:{p0:1}};
 expect(await capture(statement)).toEqual(rows);
 const [url,init]=send.mock.calls[0]!;
 expect(String(url)).toBe('http://localhost:3030/api/artifacts/abc123/sql');
 expect(init).toMatchObject({method:'POST',credentials:'omit',redirect:'error',headers:{'content-type':'text/plain;charset=UTF-8'}});
 expect(JSON.parse(String(init!.body))).toEqual({sql:'select count(*) as n from sales',params:{p0:1},revision:'2',readOnly:true,key:'123.abc.def'});
 // A refusal reaches the page's sql as the door's own answer.
 send.mockImplementationOnce(async()=>new Response(JSON.stringify({error:'permission_denied',message:'no'}),{status:403}));
 expect(await capture(statement)).toEqual({error:'permission_denied',message:'no'});
 // Owner-host reads use the same narrow address, including a root index page.
 for(const href of [location.href,'https://blog.example.org/']){
  expect(await createDomainSql({pageId:'abc123',revision:'2'},{href},send)(statement)).toEqual(rows);
  const [url,init]=send.mock.calls.at(-1)!;
  expect(String(url)).toBe('https://blog.example.org/api/artifacts/abc123/sql');
  expect(JSON.parse(String(init!.body))).toEqual({...statement,revision:'2',readOnly:true});
 }
});

it('sends a guest embed\'s sql to its own origin\'s guest door, credential-free and read-only',async()=>{
 const send=vi.fn<typeof fetch>(async()=>new Response(JSON.stringify({rows:[]})));
 await createDomainSql({pageId:'abc123',revision:'2'},{href:'https://616263313233-embed.pages.example.test/?mx-mode=dark'},send,'embed')({sql:'select 1',params:{}});
 const [url,init]=send.mock.calls[0]!;
 expect(String(url)).toBe('https://616263313233-embed.pages.example.test/a/abc123/sql');
 expect(init).toMatchObject({method:'POST',credentials:'omit',redirect:'error'});
 expect(JSON.parse(String(init!.body))).toEqual({sql:'select 1',params:{},revision:'2',readOnly:true});
});

it('a publishing-host page follows its own guest event stream: dataset changes as names, each revision once; a capture opens none',async()=>{
 const {followDomainEvents}=await import('../domain-reads');
 const sources:Array<{url:string;closed:boolean;listeners:Record<string,(event:{data:string})=>void>}>=[];
 class FakeSource{url:string;closed=false;listeners:Record<string,(event:{data:string})=>void>={};
  constructor(url:string|URL){this.url=String(url);sources.push(this);}
  addEventListener(name:string,listener:(event:{data:string})=>void){this.listeners[name]=listener;}
  close(){this.closed=true;}}
 const heard:string[][]=[];
 const stop=followDomainEvents('abc123',location,FakeSource as never,names=>heard.push([...names]));
 expect(sources.map(source=>source.url)).toEqual(['https://blog.example.org/a/abc123/events']);
 const data=(revisions:Record<string,string>)=>sources[0]!.listeners.data!({data:JSON.stringify({datasets:Object.keys(revisions),version:1,revisions})});
 data({tasks:'dataset:x:1',notes:'dataset:y:1'});
 data({tasks:'dataset:x:2',notes:'dataset:y:1'});
 // A reconnect's opening frame repeats what was seen: nothing to read again.
 data({tasks:'dataset:x:2',notes:'dataset:y:1'});
 sources[0]!.listeners.data!({data:JSON.stringify({datasets:['tasks'],version:1})});
 sources[0]!.listeners.data!({data:'not json'});
 expect(heard).toEqual([['tasks','notes'],['tasks'],['tasks']]);
 stop();
 expect(sources[0]!.closed).toBe(true);
 expect(followDomainEvents('abc123',{href:'http://localhost:3030/a/abc123/raw?key=1.a.b'},FakeSource as never,()=>{})).toBeTypeOf('function');
 expect(sources).toHaveLength(1);
});

it('a stream the host refused (a 503 at capacity closes an EventSource for good) is opened again later, keeping what it saw',async()=>{
 vi.useFakeTimers();
 try{
  const {followDomainEvents}=await import('../domain-reads');
  const sources:Array<{readyState:number;closed:boolean;listeners:Record<string,(event:{data?:string})=>void>}>=[];
  class FakeSource{readyState=0;closed=false;listeners:Record<string,(event:{data?:string})=>void>={};
   constructor(){sources.push(this);}
   addEventListener(name:string,listener:(event:{data?:string})=>void){this.listeners[name]=listener;}
   close(){this.closed=true;this.readyState=2;}}
  const heard:string[][]=[];
  const stop=followDomainEvents('abc123',location,FakeSource as never,names=>heard.push([...names]));
  sources[0]!.listeners.data!({data:JSON.stringify({datasets:['tasks'],revisions:{tasks:'r1'}})});
  // A dropped connection the browser retries itself (still CONNECTING) is left alone.
  sources[0]!.readyState=0;sources[0]!.listeners.error!({});
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sources).toHaveLength(1);
  sources[0]!.readyState=2;sources[0]!.listeners.error!({});
  await vi.advanceTimersByTimeAsync(30_000);
  expect(sources).toHaveLength(2);
  sources[1]!.listeners.data!({data:JSON.stringify({datasets:['tasks'],revisions:{tasks:'r1'}})});
  sources[1]!.listeners.data!({data:JSON.stringify({datasets:['tasks'],revisions:{tasks:'r2'}})});
  expect(heard).toEqual([['tasks'],['tasks']]);
  stop();
  expect(sources[1]!.closed).toBe(true);
  sources[1]!.listeners.error!({});
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sources).toHaveLength(2);
 }finally{vi.useRealTimers();}
});

it('a publishing-host page reads each watch once at load; a link whose revision moved after the page was served reads again',async()=>{
 const {followDomainEvents}=await import('../domain-reads');
 const {createSql}=await import('../apollo/sql');
 const sources:Array<{listeners:Record<string,(event:{data:string})=>void>}>=[];
 class FakeSource{listeners:Record<string,(event:{data:string})=>void>={};constructor(){sources.push(this);}
  addEventListener(name:string,listener:(event:{data:string})=>void){this.listeners[name]=listener;}close(){}}
 const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
 // As browser-client composes them: the first watch opens the stream, every watch hears its names.
 const page=(served?:Record<string,string>)=>{
  const ran:string[]=[],listeners=new Set<(names?:readonly string[])=>void>();let stream:(()=>void)|undefined;
  const sql=createSql({
   run:async(request)=>{ran.push(String(request.sql));return {columns:[{name:'n',type:'integer'}],rows:[{n:ran.length}]};},
   subscribe:(listener)=>{listeners.add(listener);stream??=followDomainEvents('abc123',location,FakeSource as never,names=>{for(const each of [...listeners])each(names);},served);return()=>{listeners.delete(listener);};},
  });
  const source=sources.length;
  sql.watch(sql`select n from tasks`,()=>{});sql.watch(sql`select n from notes`,()=>{});
  const open=(revisions:Record<string,string>)=>sources[source]!.listeners.data!({data:JSON.stringify({datasets:Object.keys(revisions),version:1,revisions})});
  return {ran,open};
 };
 const served={tasks:'dataset:x:1',notes:'dataset:y:1'};
 // Nothing moved between the serve and the stream's opening frame: each watch has read once.
 const quiet=page(served);await flush();
 quiet.open(served);await flush();
 expect(quiet.ran).toEqual(['select n from tasks','select n from notes']);
 // A later change still reaches the page.
 quiet.open({tasks:'dataset:x:2',notes:'dataset:y:1'});await flush();
 expect(quiet.ran).toEqual(['select n from tasks','select n from notes','select n from tasks']);
 // A write that landed between the serve and the stream's open: the opening frame names its moved revision.
 const raced=page(served);await flush();
 raced.open({tasks:'dataset:x:1',notes:'dataset:y:2'});await flush();
 expect(raced.ran).toEqual(['select n from tasks','select n from notes','select n from notes']);
 // A page served without revisions (an older render) reads every link again on the opening frame, as before.
 const unstamped=page();await flush();
 unstamped.open(served);await flush();
 expect(unstamped.ran).toHaveLength(4);
});
