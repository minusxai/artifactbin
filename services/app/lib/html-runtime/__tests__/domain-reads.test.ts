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
