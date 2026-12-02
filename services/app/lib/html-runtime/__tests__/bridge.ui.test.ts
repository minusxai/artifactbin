import type {HtmlNodeAnchor} from '@artifactbin/contracts/html-annotation';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HTML_VERSION_MESSAGE, HTML_VERSION_RECEIVED, HTML_VERSION_REFUSED } from '../../html-reader/contract';
const bridges: Array<{dispose(): void}> = [];
afterEach(() => { for (const bridge of bridges.splice(0)) bridge.dispose(); vi.unstubAllGlobals(); window.getSelection()?.removeAllRanges(); document.body.innerHTML = ''; vi.restoreAllMocks(); vi.resetModules(); });
it('uses original frame RPC with explicit HTML anchors and never exposes credentials', async () => {
  vi.stubGlobal('__AF_RUNTIME_CONFIG__', { pageId: 'p1', revision: '3', backends: ['orders'], appOrigin: 'https://platform.example' });
  const runtime = await import('../browser-client');
  const events: Array<{ kind: string; [key: string]: unknown }> = [];
  document.body.innerHTML = '<p data-af-id="n1">Hello</p>';
  const bridge = runtime.startFrameBridge({ win: window, post: (event) => events.push(event), attach: { kind: 'attach', id: 'p1', editId: '3', source: null } });
  bridges.push(bridge);
  bridge.receive({ kind: 'send', command: { type: 'mx:selection-actions', edit: false, annotate: true } });
  const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  document.querySelector('p')!.dispatchEvent(menu);
  expect(events.filter(item => item.kind === 'event')).toHaveLength(0);
  (document.querySelector('[data-mx-selection-action="annotate"]') as HTMLElement).click();
  const action = events.find((item) => item.kind === 'event')?.event as { action: string; selection: { anchor: unknown }; nonce: string };
  expect(action.action).toBe('annotate');
  expect(action.selection.anchor).toEqual({ kind: 'html-node', v: 1, revision: '3', nodeId: 'n1', quote: '' });
  expect(action.nonce).toBe((events[0] as { nonce?: string }).nonce);
  expect(menu.defaultPrevented).toBe(true);
  bridge.dispose();
});
it('relays remote queries and emits explicit invalidation names without overwriting local state', async () => {
  const actualWindow = window;
  vi.stubGlobal('__AF_RUNTIME_CONFIG__', { pageId: 'p1', revision: '3', backends: ['orders'], bindings: { orders: 'dataset1' }, appOrigin: 'https://platform.example' });
  vi.stubGlobal('window', { parent: {} });
  const runtime = await import('../browser-client');
  const events: Array<{ kind: string; [key: string]: unknown }> = [];
  const query = Promise.resolve(runtime.sql`select total from orders`);
  expect(events).toHaveLength(0);
  const bridge = runtime.startFrameBridge({ win: actualWindow, post: (event) => events.push(event), attach: { kind: 'attach', id: 'p1', editId: '3', source: null } });
  bridges.push(bridge);
  await Promise.resolve();
  const fetch = events.find((event) => event.kind === 'fetch')!;
  expect(fetch.path).toBe('/api/artifacts/p1/sql');
  expect(JSON.parse(fetch.body as string)).toMatchObject({ sql: 'select total from orders', params: {} });
  bridge.receive({ kind: 'fetch-result', call: fetch.call as number, status: 200, headers: {}, body: JSON.stringify({ rows: [{total:9}], columns:[{name:'total',type:'number'}] }) });
  expect(await query).toMatchObject([{total:9}]);
  const invalidations: unknown[] = [];
  const subscription = runtime.onResolverChange((names) => invalidations.push(names));
  bridge.receive({ kind: 'send', command: { type: 'mx:data', datasets: ['dataset1', 'unrelated'] } });
  expect(invalidations).toEqual([['orders']]);
  subscription.unsubscribe();
  bridge.receive({ kind: 'send', command: { type: 'mx:data', datasets: ['dataset1'] } });
  expect(invalidations).toHaveLength(1);
  const watched:unknown[]=[];
  const stop=runtime.sql.watch(runtime.sql`select total from orders`,rows=>watched.push(rows));
  const settle=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};await settle();
  const first=events.filter(event=>event.kind==='fetch').at(-1)!;
  bridge.receive({kind:'fetch-result',call:first.call as number,status:200,headers:{},body:JSON.stringify({rows:[{total:12}],columns:[{name:'total',type:'number'}]})});await settle();
  expect(watched.at(-1)).toMatchObject([{total:12}]);
  bridge.receive({kind:'send',command:{type:'mx:data',datasets:['dataset1']}});await settle();
  const again=events.filter(event=>event.kind==='fetch').at(-1)!;expect(again.call).not.toBe(first.call);
  bridge.receive({kind:'fetch-result',call:again.call as number,status:200,headers:{},body:JSON.stringify({rows:[{total:15}],columns:[{name:'total',type:'number'}]})});await settle();
  expect(watched.at(-1)).toMatchObject([{total:15}]);
  stop();bridge.dispose();
});
it('a watch refused because the page connection attached late reads again when it attaches', async () => {
  vi.useFakeTimers();
  try {
    const actualWindow = window;
    vi.stubGlobal('__AF_RUNTIME_CONFIG__', { pageId: 'p1', revision: '3', backends: ['orders'], appOrigin: 'https://platform.example' });
    vi.stubGlobal('window', { parent: {} });
    const runtime = await import('../browser-client');
    const events: Array<{ kind: string; [key: string]: unknown }> = [];
    const watched: unknown[] = [], failed: unknown[] = [];
    const stop = runtime.sql.watch(runtime.sql`select total from orders`, rows => watched.push(rows), error => failed.push(error.code));
    // No relay within its wait: the read is refused.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(failed).toEqual(['unavailable']);
    const bridge = runtime.startFrameBridge({ win: actualWindow, post: (event) => events.push(event), attach: { kind: 'attach', id: 'p1', editId: '3', source: null } });
    bridges.push(bridge);
    await vi.advanceTimersByTimeAsync(0);
    const retry = events.filter(event => event.kind === 'fetch');
    expect(retry).toHaveLength(1);
    bridge.receive({ kind: 'fetch-result', call: retry[0]!.call as number, status: 200, headers: {}, body: JSON.stringify({ rows: [{ total: 4 }], columns: [{ name: 'total', type: 'number' }] }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(watched.at(-1)).toMatchObject([{ total: 4 }]);
    stop();
  } finally { vi.useRealTimers(); }
});
it('re-reads the built-in viewer and every remote read when the reader signs in or out, never on startup or an edit', async () => {
  vi.stubGlobal('__AF_RUNTIME_CONFIG__', { pageId: 'p1', revision: '3', backends: ['orders'], appOrigin: 'https://platform.example' });
  const runtime = await import('../browser-client');
  const changes: Array<[readonly string[], unknown]> = [];
  const subscription = runtime.onResolverChange((names, reason) => changes.push([names, reason]));
  const bridge = runtime.startFrameBridge({ win: window, post: () => {}, attach: { kind: 'attach', id: 'p1', editId: '3', source: null, uploadContext: { state: 'loading', scope: 'boot' } } });
  bridges.push(bridge);
  // The first known session is what the first reads already ran under; a new scope with the same session is an edit.
  bridge.receive({ kind: 'upload-context', context: { state: 'signed-out', scope: 'guest' } });
  bridge.receive({ kind: 'upload-context', context: { state: 'signed-out', scope: 'guest-after-edit' } });
  expect(changes).toEqual([]);
  bridge.receive({ kind: 'upload-context', context: { state: 'signed-in', scope: 'account' } });
  expect(changes).toEqual([[['orders', 'viewer'], 'authority']]);
  bridge.receive({ kind: 'upload-context', context: { state: 'loading', scope: 'reloading' } });
  bridge.receive({ kind: 'upload-context', context: { state: 'signed-in', scope: 'account-again' } });
  expect(changes).toHaveLength(1);
  bridge.receive({ kind: 'upload-context', context: { state: 'signed-out', scope: 'signed-out' } });
  expect(changes).toEqual([[['orders', 'viewer'], 'authority'], [['orders', 'viewer'], 'authority']]);
  subscription.unsubscribe();
});
it('uses original select controls for block picks, breadcrumbs and escape', async () => {
  vi.stubGlobal('__AF_RUNTIME_CONFIG__', { pageId: 'p1', revision: '3', backends: [] });
  const { startFrameBridge } = await import('../browser-client');
  const events: Array<{ kind: string; [key: string]: unknown }> = [];
  const bridge = startFrameBridge({ win: window, post: (event) => events.push(event), attach: { kind: 'attach', id: 'p1', editId: '3', source: null } });
  bridges.push(bridge);
  document.body.innerHTML = '<main data-af-id="n1"><p data-af-id="n2">words</p></main>';
  bridge.receive({ kind: 'send', command: { type: 'mx:annotations', mode: 'on', pins: [], openId: null, hoverId: null, canComment: true, pick: 'select' } });
  expect(document.documentElement.style.cursor).toBe('crosshair');
  document.querySelector('p')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  const selections = () => events.filter((item) => item.kind === 'event').map((item) => item.event as { type: string; selection?: { anchor: { nodeId: string } } | null }).filter((event) => event.type === 'mx:selection');
  expect(selections().at(-1)?.selection?.anchor.nodeId).toBe('n2');
  bridge.receive({ kind: 'send', command: { type: 'mx:select', path: 'n1' } });
  expect(selections().at(-1)?.selection?.anchor.nodeId).toBe('n1');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(document.documentElement.style.cursor).not.toBe('crosshair');
  expect(selections().at(-1)?.selection).toBeNull();
  bridge.dispose();
});
it('opens on HTTP runner and offline origins without the secure-context randomUUID API', async () => {
  vi.stubGlobal('__AF_RUNTIME_CONFIG__', { pageId: 'p1', revision: '1', backends: [] });
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  const { startFrameBridge } = await import('../browser-client');
  const events: Array<{ kind: string; [key: string]: unknown }> = [];
  const bridge = startFrameBridge({ win: window, post: (event) => events.push(event), attach: { kind: 'attach', id: 'p1', editId: '1', source: null } });
  bridges.push(bridge);
  expect(events[0]?.nonce).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  bridge.dispose();
});
it('captures scoped dynamic IDs without hijacking ordinary clicks on annotated text',async()=>{
 vi.stubGlobal('__AF_RUNTIME_CONFIG__',{pageId:'p1',revision:'1',backends:[],savedNodeIds:['tasks','other']});
 const {startFrameBridge}=await import('../browser-client');
 document.body.innerHTML='<ul data-af-id="tasks"><li data-af-id="task:123">Finish review</li></ul><ul data-af-id="other"><li data-af-id="task:123">Other task</li></ul>';
 const events:Array<{kind:string;[key:string]:unknown}>=[];
 const bridge=startFrameBridge({win:window,post:event=>events.push(event),attach:{kind:'attach',id:'p1',editId:'1',source:null}});
  bridges.push(bridge);
 bridge.receive({kind:'send',command:{type:'mx:selection-actions',edit:false,annotate:true}});
 document.querySelector('li')!.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
 (document.querySelector('[data-mx-selection-action="annotate"]') as HTMLElement).click();
 const captured=events.map(item=>item.event as {selection?:{anchor:unknown}}).find(event=>event?.selection)?.selection?.anchor;
 expect(captured).toMatchObject({nodeId:'task:123',ancestorId:'tasks',revision:'1'});
 bridge.receive({kind:'send',command:{type:'mx:annotations',mode:'on',pins:[{id:'c1',path:'task:123',anchor:captured as HtmlNodeAnchor}],openId:null,hoverId:null,canComment:true}});
 document.querySelectorAll('li')[1]!.dispatchEvent(new MouseEvent('click',{bubbles:true}));
 expect(events.map(item=>item.event).filter(event=>(event as {type?:string})?.type==='mx:annotation-pin')).toHaveLength(0);
 document.querySelector('li')!.dispatchEvent(new MouseEvent('click',{bubbles:true}));
 document.querySelector('li')!.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));
 expect(events.map(item=>item.event).filter(event=>(event as {type?:string})?.type==='mx:annotation-pin')).toHaveLength(0);
 bridge.dispose();
});
it('batches authored DOM changes, ignores its own overlay and detaches observation',async()=>{
 vi.stubGlobal('__AF_RUNTIME_CONFIG__',{pageId:'p1',revision:'1',backends:[],savedNodeIds:['tasks']});
 document.body.innerHTML='<ul data-af-id="tasks"><li data-af-id="task:123">Task</li></ul>';
 const frames=new Map<number,FrameRequestCallback>();let next=0;
 vi.spyOn(window,'requestAnimationFrame').mockImplementation(callback=>{frames.set(++next,callback);return next;});
 vi.spyOn(window,'cancelAnimationFrame').mockImplementation(id=>{frames.delete(id);});
 const {startFrameBridge}=await import('../browser-client');const events:Array<{kind:string;[key:string]:unknown}>=[];
 const bridge=startFrameBridge({win:window,post:event=>events.push(event),attach:{kind:'attach',id:'p1',editId:'1',source:null}});
  bridges.push(bridge);
 bridge.receive({kind:'send',command:{type:'mx:annotations',mode:'on',pins:[{id:'c1',path:'task:123',anchor:{kind:'html-node',v:1,revision:'1',nodeId:'task:123',ancestorId:'tasks',quote:''}}],openId:null,hoverId:null}});
 await Promise.resolve();expect(frames.size).toBe(0);
 document.querySelector('li')!.remove();document.querySelector('ul')!.append(document.createElement('li'));
 await Promise.resolve();expect(frames.size).toBe(1);
 const flush=()=>{const pending=[...frames.values()];frames.clear();for(const callback of pending)callback(0);};flush();await Promise.resolve();
 const layout=events.map(item=>item.event as {type?:string;positions?:{status:string}[]}).filter(event=>event?.type==='mx:annotation-layout').at(-1);
 expect(layout?.positions?.[0]?.status).toBe('missing');expect(frames.size).toBe(0);
 document.querySelector('ul')!.innerHTML='<li data-af-id="task:123">Task</li>';await Promise.resolve();expect(frames.size).toBe(1);
 bridge.dispose();expect(frames.size).toBe(0);document.querySelector('ul')!.append(document.createElement('li'));await Promise.resolve();expect(frames.size).toBe(0);
 vi.restoreAllMocks();
});

it('installs app link navigation in the native bridge without hijacking handled links or downloads',async()=>{
 vi.stubGlobal('__AF_RUNTIME_CONFIG__',{pageId:'p1',revision:'1',backends:[],appOrigin:'https://platform.example'});
 const runtime=await import('../browser-client');const posted:unknown[]=[];
 const reader=document.createElement('iframe');document.body.append(reader);const doc=reader.contentDocument!;const readerWindow=reader.contentWindow!;
 const parent={postMessage:(data:unknown)=>posted.push(data)};
 const win=new Proxy(readerWindow,{get:(target,key)=>key==='parent'?parent:key==='top'?{location:{href:''}}:key==='location'?window.location:typeof Reflect.get(target,key,target)==='function'?Reflect.get(target,key,target).bind(target):Reflect.get(target,key,target)});
 const bridge=runtime.startFrameBridge({win,post:()=>{},attach:{kind:'attach',id:'p1',editId:'1',source:null}});
  bridges.push(bridge);
 doc.body.innerHTML='<a href="https://platform.example/a/other">Other</a><a href="#section">Local</a><a download href="https://platform.example/file">Download</a><a href="https://platform.example/handled">Handled</a>';
 const event=new MouseEvent('click',{bubbles:true,cancelable:true,composed:true});doc.querySelector('a')!.dispatchEvent(event);
 expect(event.defaultPrevented).toBe(true);expect(posted).toContainEqual({type:'mx:navigate',href:'/a/other'});
 const handled=doc.querySelectorAll('a')[3]!;handled.addEventListener('click',e=>e.preventDefault());handled.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,composed:true}));
 expect(posted).toHaveLength(1);bridge.dispose();
});

it('keeps area drags separate from native text selection and restores normal selection afterward', async () => {
  vi.stubGlobal('__AF_RUNTIME_CONFIG__', { pageId: 'p1', revision: '3', backends: [] });
  const { startFrameBridge } = await import('../browser-client');
  document.body.innerHTML = '<p data-af-id="n1">Words across the screenshot</p>';
  const paragraph = document.querySelector('p')!;
  vi.spyOn(paragraph, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, width: 200, height: 100, top: 0, left: 0, right: 200, bottom: 100, toJSON() {} });
  const events: Array<{ kind: string; [key: string]: unknown }> = [];
  const bridge = startFrameBridge({ win: window, post: event => events.push(event), attach: { kind: 'attach', id: 'p1', editId: '3', source: null } });
  bridges.push(bridge);
  bridge.receive({ kind: 'send', command: { type: 'mx:annotations', canComment: true, pick: 'area' } });
  const selectText = () => { const range = document.createRange(); range.selectNodeContents(paragraph); window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range); document.dispatchEvent(new Event('selectionchange')); };
  const selections = () => events.map(item => item.event as {type?: string; selection?: {kind: string; anchor: {quote: string; range?: unknown}; range?: unknown}}).filter(event => event?.type === 'mx:selection');
  selectText(); expect(selections()).toHaveLength(0);
  const down = new MouseEvent('pointerdown', {bubbles: true, cancelable: true, clientX: 4, clientY: 4});
  paragraph.dispatchEvent(down); expect(down.defaultPrevented).toBe(true);
  selectText(); expect(selections()).toHaveLength(0);
  paragraph.dispatchEvent(new MouseEvent('pointerup', {bubbles: true, clientX: 100, clientY: 50}));
  expect(selections()).toHaveLength(1);
  expect(selections()[0]?.selection).toMatchObject({kind: 'element', anchor: {quote: ''}, range: {v: 1, kind: 'area', box: {x: .02, y: .04, w: .48, h: .46}}});
  expect(selections()[0]?.selection?.anchor.range).toBeUndefined();
  bridge.receive({kind: 'send', command: {type: 'mx:annotations', canComment: true, pick: null}});
  selectText(); expect(selections().at(-1)?.selection).toMatchObject({kind: 'text', anchor: {quote: 'Words across the screenshot'}});
  const beforeCollapse = selections().length;
  window.getSelection()!.removeAllRanges(); document.dispatchEvent(new Event('selectionchange')); window.dispatchEvent(new Event('scroll'));
  expect(selections()).toHaveLength(beforeCollapse);
  document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
  bridge.dispose(); vi.restoreAllMocks();
});
it('reports the document height to its parent when it starts and each time it changes, once per new height', async () => {
  vi.stubGlobal('__AF_RUNTIME_CONFIG__', { pageId: 'p1', revision: '3', backends: [] });
  const observed: Array<() => void> = [];
  vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { observed.push(callback); } observe() {} disconnect() { observed.length = 0; } });
  let height = 640.2;
  vi.spyOn(document.documentElement, 'getBoundingClientRect').mockImplementation(() => ({ height }) as DOMRect);
  const runtime = await import('../browser-client');
  const events: Array<{ kind: string; [key: string]: unknown }> = [];
  const bridge = runtime.startFrameBridge({ win: window, post: (event) => events.push(event), attach: { kind: 'attach', id: 'p1', editId: '3', source: null } });
  bridges.push(bridge);
  const sizes = () => events.filter((event) => event.kind === 'size');
  expect(sizes()).toEqual([{ kind: 'size', height: 641 }]);
  observed.forEach((callback) => callback());
  height = 1800; observed.forEach((callback) => callback());
  expect(sizes()).toEqual([{ kind: 'size', height: 641 }, { kind: 'size', height: 1800 }]);
  bridge.dispose();
  expect(observed).toHaveLength(0);
});
it('initializes local defaults on first author import after the blocking reader has already loaded',async()=>{
 vi.stubGlobal('__AF_RUNTIME_CONFIG__',{pageId:'local-first-import',revision:'local',backends:[],offline:true});
 await import('../browser-reader');
 document.body.innerHTML='<script type="application/json" data-af="state">{"count":3}</script>';
 const {readViewerDocument}=await import('../browser-client');
 expect(readViewerDocument()).toEqual({count:3});
});
it('uploads through the credential-free author port and rejects late or portable writes',async()=>{
 vi.stubGlobal('__AF_RUNTIME_CONFIG__',{pageId:'Page123',revision:'2',backends:['attachments'],bindings:{attachments:'Dataset123'},appOrigin:'https://platform.example'});
 const runtime=await import('../browser-client');const events:Array<any>=[];
 const bridge=runtime.startFrameBridge({win:window,post:event=>events.push(event),attach:{kind:'attach',id:'p1',editId:'1',source:null,uploadContext:{state:'signed-in',scope:'owner'}}});bridges.push(bridge);
 const file=new File(['hello'],'sample.txt',{type:'text/plain'});const first=runtime.uploadFile(file,{dataset:'attachments'});
 for(let i=0;i<8;i++)await Promise.resolve();
 const sent=events.find(event=>event.kind==='upload-file');expect(sent).toMatchObject({datasetId:'Dataset123',filename:'sample.txt'});expect(sent).not.toHaveProperty('credentials');
 bridge.receive({kind:'fetch-result',call:sent.call,status:201,headers:{},body:JSON.stringify({ref:'dfile:abc123def456',name:'sample.txt',contentType:'text/plain',size:5,url:'/a/Page123/datasets/Dataset123/files/abc123def456'})});
 expect(await first).toMatchObject({ref:'dfile:abc123def456',url:'https://platform.example/a/Page123/datasets/Dataset123/files/abc123def456'});
 const controller=new AbortController();const canceled=runtime.uploadFile(file,{dataset:'attachments',signal:controller.signal});for(let i=0;i<8;i++)await Promise.resolve();controller.abort();await expect(canceled).rejects.toThrow('canceled');
 bridge.dispose();await expect(runtime.uploadFile(file,{dataset:'attachments'})).rejects.toThrow('connection unavailable');
});
it('the public initializer uses trusted context, cancels an old subject and keeps a late receipt out of the real control',async()=>{
 vi.stubGlobal('__AF_RUNTIME_CONFIG__',{pageId:'Page123',revision:'2',backends:['attachments'],bindings:{attachments:'Dataset123'},appOrigin:'https://platform.example'});
 await import('../../html-components/file-upload');
 const runtime=await import('../browser-client');const events:any[]=[];
 const bridge=runtime.startFrameBridge({win:window,post:event=>events.push(event),attach:{kind:'attach',id:'Page123',editId:'2',source:null,uploadContext:{state:'signed-out',scope:'guest'}}});bridges.push(bridge);
 const control=document.createElement('af-file-upload') as import('../../html-components/file-upload').AfFileUpload;control.datasetName='attachments';document.body.append(control);
 const binding=runtime.bindFileUpload(control,{helperText:'Choose a receipt.'});
 expect(control.querySelector('input')?.disabled).toBe(true);expect(control.textContent).toContain('Sign in to upload files.');
 bridge.receive({kind:'upload-context',context:{state:'signed-in',scope:'account-a'}});
 expect(control.querySelector('input')?.disabled).toBe(false);expect(control.textContent).toContain('Choose a receipt.');
 const change=vi.fn();control.onChange=change;const pending=control.upload([new File(['hello'],'sample.txt',{type:'text/plain'})]);
 await vi.waitFor(()=>expect(events.some(event=>event.kind==='upload-file')).toBe(true));const call=events.find(event=>event.kind==='upload-file').call;
 bridge.receive({kind:'upload-context',context:{state:'signed-out',scope:'guest-again'}});
 await pending;expect(control.busy).toBe(false);expect(control.querySelector('input')?.disabled).toBe(true);
 bridge.receive({kind:'fetch-result',call,status:201,headers:{},body:JSON.stringify({ref:'dfile:abc123',name:'sample.txt',contentType:'text/plain',size:5,url:'/file'})});
 expect(change).not.toHaveBeenCalled();expect(control.value).toEqual([]);expect(control.textContent).toContain('Sign in to upload files.');
 binding.dispose();bridge.receive({kind:'upload-context',context:{state:'signed-in',scope:'account-b'}});expect(control.disabled).toBe(true);
});
it('a direct upload started before a session change cannot send bytes under the replacement account',async()=>{
 vi.stubGlobal('__AF_RUNTIME_CONFIG__',{pageId:'Page123',revision:'2',backends:['attachments'],bindings:{attachments:'Dataset123'},appOrigin:'https://platform.example'});
 const runtime=await import('../browser-client'),events:any[]=[];
 const bridge=runtime.startFrameBridge({win:window,post:event=>events.push(event),attach:{kind:'attach',id:'Page123',editId:'2',source:null,uploadContext:{state:'signed-in',scope:'first-account'}}});bridges.push(bridge);
 let bytes!:(value:ArrayBuffer)=>void;const file=new File(['hello'],'sample.txt',{type:'text/plain'});
 vi.spyOn(file,'arrayBuffer').mockImplementation(()=>new Promise(resolve=>{bytes=resolve;}));
 const pending=runtime.uploadFile(file,{dataset:'attachments'});const rejected=expect(pending).rejects.toThrow(/session changed/);
 bridge.receive({kind:'upload-context',context:{state:'signed-in',scope:'second-account'}});bytes(new ArrayBuffer(5));
 await rejected;expect(events.some(event=>event.kind==='upload-file')).toBe(false);
});
it('applies reader appearance through the authenticated frame command session', async () => {
  vi.stubGlobal('__AF_RUNTIME_CONFIG__', { pageId: 'p1', revision: '3', backends: [], appOrigin: 'https://platform.example' });
  const {startFrameBridge} = await import('../browser-reader');
  const bridge = startFrameBridge({win: window, post() {}, attach: {kind: 'attach', id: 'p1', editId: '3', source: null}});
  bridges.push(bridge);
  document.documentElement.setAttribute('data-af-dark', 'false');
  for (const mode of ['dark', 'light', 'dark'] as const) {
    bridge.receive({kind: 'send', command: {type: 'mx:reader-mode', mode}});
    expect(document.documentElement.getAttribute('data-af-dark')).toBe(mode === 'dark' ? 'true' : 'false');
    expect(document.documentElement.style.colorScheme).toBe(mode);
  }
  bridge.receive({kind: 'send', command: {type: 'mx:reader-mode', mode: 'invalid'}});
  expect(document.documentElement.getAttribute('data-af-dark')).toBe('true');
  document.documentElement.removeAttribute('data-af-dark');
  document.documentElement.style.colorScheme = '';
});

it('prevents unclaimed file navigation for the native frame session and releases the guard on dispose', async () => {
  vi.stubGlobal('__AF_RUNTIME_CONFIG__', { pageId: 'p1', revision: '3', backends: [] });
  const { startFrameBridge } = await import('../browser-client');
  document.body.innerHTML = '<p data-af-id="words">Keep this selection</p><input type="file"><div id="drop-zone"></div>';
  const words = document.querySelector('p')!;
  const range = document.createRange(); range.selectNodeContents(words);
  window.getSelection()!.addRange(range);
  const drag = (target: Element, type: 'dragover' | 'drop', types = ['Files']) => {
    const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(event, 'dataTransfer', { value: { types, dropEffect: 'move' } });
    target.dispatchEvent(event);
    return event;
  };
  const bridge = startFrameBridge({ win: window, post: () => {}, attach: { kind: 'attach', id: 'p1', editId: '3', source: null } });
  bridges.push(bridge);
  const over = drag(words, 'dragover');
  expect(over.defaultPrevented).toBe(true);
  expect(over.dataTransfer!.dropEffect).toBe('none');
  expect(drag(words, 'drop').defaultPrevented).toBe(true);
  expect(window.getSelection()!.toString()).toBe('Keep this selection');
  expect(drag(words, 'drop', ['text/plain']).defaultPrevented).toBe(false);
  expect(drag(document.querySelector('input')!, 'drop').defaultPrevented).toBe(false);
  const zone = document.querySelector('#drop-zone')!;
  zone.addEventListener('dragover', event => { event.preventDefault(); (event as DragEvent).dataTransfer!.dropEffect = 'copy'; });
  expect(drag(zone, 'dragover').dataTransfer!.dropEffect).toBe('copy');
  bridge.dispose();
  expect(drag(words, 'drop').defaultPrevented).toBe(false);
});
describe('the reader\'s place while a new version replaces the document', () => {
  /** A laid-out page jsdom does not draw: each source element's page top, and the window's scroll. */
  const layOut = (tops: Record<string, number>, scroll: { y: number }) => {
    Object.defineProperty(window, 'scrollY', { configurable: true, get: () => scroll.y });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const top = (tops[this.getAttribute('data-af-id') ?? ''] ?? 0) - scroll.y;
      return { top, bottom: top + 1000, height: 1000, left: 0, right: 100, width: 100, x: 0, y: top, toJSON() {} } as DOMRect;
    });
  };
  const pin = (id: string, nodeId: string) => ({ id, path: nodeId, anchor: { kind: 'html-node' as const, v: 1 as const, revision: '3', nodeId, quote: '' } });
  const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  const reveals = () => {
    const revealed: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) { revealed.push(this.getAttribute('data-af-id') ?? ''); };
    return revealed;
  };
  afterEach(() => { sessionStorage.clear(); delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView; });

  it('says at once that it is drawing an announced version, and keeps the reader\'s place and open thread for whatever document replaces this one', async () => {
    vi.stubGlobal('__AF_RUNTIME_CONFIG__', { pageId: 'p1', revision: '3', backends: [], appOrigin: 'https://platform.example' });
    const { startFrameBridge } = await import('../browser-client');
    document.body.innerHTML = '<p data-af-id="n1">One</p><p data-af-id="n2">Two</p>';
    const scroll = { y: 1100 };
    layOut({ n1: 0, n2: 1000 }, scroll);
    reveals();
    const events: Array<{ kind: string; [key: string]: unknown }> = [];
    const bridge = startFrameBridge({ win: window, post: (event) => events.push(event), attach: { kind: 'attach', id: 'p1', editId: '3', source: null } });
    bridges.push(bridge);
    bridge.receive({ kind: 'send', command: { type: 'mx:annotations', mode: 'on', pins: [pin('c1', 'n1')], openId: 'c1', hoverId: null } });
    // Nothing announced: a page the reader leaves keeps nothing (their own reload starts where the browser puts it).
    window.dispatchEvent(new Event('pagehide'));
    expect(sessionStorage.length).toBe(0);
    bridge.receive({ kind: 'send', command: { type: HTML_VERSION_MESSAGE, version: 4 } });
    const answers = () => events.filter((item) => item.kind === 'event').map((item) => (item.event as { type: string }).type).filter((type) => type.startsWith('mx:version'));
    expect(answers()).toEqual([HTML_VERSION_RECEIVED]);
    // This test has no morph module: the version is refused, and the parent reloads the page around this frame.
    await vi.waitFor(() => expect(answers()).toEqual([HTML_VERSION_RECEIVED, HTML_VERSION_REFUSED]));
    window.dispatchEvent(new Event('pagehide'));
    expect(JSON.parse(sessionStorage.getItem('afbin:reading-place:p1')!)).toMatchObject({ scrollY: 1100, anchor: { id: 'n2', offset: -100 }, thread: 'c1' });
    bridge.dispose();
  });

  it('leaves a document rebuilt under the reader where they were, rather than revealing the thread they already had open', async () => {
    vi.stubGlobal('__AF_RUNTIME_CONFIG__', { pageId: 'p1', revision: '4', backends: [], appOrigin: 'https://platform.example' });
    const { startFrameBridge } = await import('../browser-client');
    const { restoreReadingPlace } = await import('../reading-place');
    document.body.innerHTML = '<p data-af-id="n1">One</p><p data-af-id="n2">Two</p><p data-af-id="n3">Three</p>';
    const scroll = { y: 0 };
    layOut({ n1: 0, n2: 1000, n3: 2000 }, scroll);
    vi.spyOn(window, 'scrollTo').mockImplementation(((_x: number, y: number) => { scroll.y = y; }) as typeof window.scrollTo);
    const revealed = reveals();
    // What the previous document of this page kept as it went, and what this one's core put back.
    sessionStorage.setItem('afbin:reading-place:p1', JSON.stringify({ at: Date.now(), scrollX: 0, scrollY: 1100, anchor: { id: 'n2', offset: -100 }, focus: null, thread: 'c1' }));
    const stop = restoreReadingPlace(window, 'p1');
    expect(scroll.y).toBe(1100);
    const bridge = startFrameBridge({ win: window, post: () => {}, attach: { kind: 'attach', id: 'p1', editId: '4', source: null } });
    bridges.push(bridge);
    const paint = (openId: string | null) => bridge.receive({ kind: 'send', command: { type: 'mx:annotations', mode: 'on', pins: [pin('c1', 'n1'), pin('c2', 'n3')], openId, hoverId: null } });
    paint('c1');
    await settle();
    expect(revealed).toEqual([]);
    expect(scroll.y).toBe(1100);
    // A thread the reader opens now is shown to them, as always.
    paint('c2');
    await settle();
    expect(revealed).toEqual(['n3']);
    stop();
    bridge.dispose();
  });

  it('reveals the carried thread once the reader opens it again after the carried place has been let go', async () => {
    vi.stubGlobal('__AF_RUNTIME_CONFIG__', { pageId: 'p1', revision: '4', backends: [], appOrigin: 'https://platform.example' });
    const { startFrameBridge } = await import('../browser-client');
    const { restoreReadingPlace } = await import('../reading-place');
    document.body.innerHTML = '<p data-af-id="n1">One</p><p data-af-id="n2">Two</p>';
    const scroll = { y: 0 };
    layOut({ n1: 0, n2: 1000 }, scroll);
    vi.spyOn(window, 'scrollTo').mockImplementation(((_x: number, y: number) => { scroll.y = y; }) as typeof window.scrollTo);
    const revealed = reveals();
    sessionStorage.setItem('afbin:reading-place:p1', JSON.stringify({ at: Date.now(), scrollX: 0, scrollY: 1100, anchor: { id: 'n2', offset: -100 }, focus: null, thread: 'c1' }));
    const stop = restoreReadingPlace(window, 'p1');
    const bridge = startFrameBridge({ win: window, post: () => {}, attach: { kind: 'attach', id: 'p1', editId: '4', source: null } });
    bridges.push(bridge);
    const paint = (openId: string | null) => bridge.receive({ kind: 'send', command: { type: 'mx:annotations', mode: 'on', pins: [pin('c1', 'n1')], openId, hoverId: null } });
    // The reloaded page opened with no thread; the reader then scrolls on (the carried place is let go) and opens it.
    paint(null);
    await settle();
    stop();
    paint('c1');
    await settle();
    expect(revealed).toEqual(['n1']);
    bridge.dispose();
  });

  it('reveals the thread a document is opened on when no place was carried into it', async () => {
    vi.stubGlobal('__AF_RUNTIME_CONFIG__', { pageId: 'p1', revision: '4', backends: [], appOrigin: 'https://platform.example' });
    const { startFrameBridge } = await import('../browser-client');
    document.body.innerHTML = '<p data-af-id="n1">One</p><p data-af-id="n2">Two</p>';
    const revealed = reveals();
    const bridge = startFrameBridge({ win: window, post: () => {}, attach: { kind: 'attach', id: 'p1', editId: '4', source: null } });
    bridges.push(bridge);
    bridge.receive({ kind: 'send', command: { type: 'mx:annotations', mode: 'on', pins: [pin('c1', 'n2')], openId: 'c1', hoverId: null } });
    await settle();
    expect(revealed).toEqual(['n2']);
    bridge.dispose();
  });
});
it('an attach that arrives while the document is still parsing starts the bridge once its body exists, comments on, and its reads and app links go out', async () => {
  const location = window.location;
  vi.stubGlobal('__AF_RUNTIME_CONFIG__', { pageId: 'p1', revision: '3', backends: ['orders'], appOrigin: 'https://platform.example', annotationObservation: 'imported-source-v1' });
  vi.stubGlobal('window', { parent: {} });
  const runtime = await import('../browser-client');
  const { openFrameDoor } = await import('../frame-door');
  const reader = document.createElement('iframe'); document.body.append(reader);
  const doc = reader.contentDocument!, readerWindow = reader.contentWindow!;
  // Mid-parse: the core in <head> has run, the parser has not reached <body>.
  doc.body.remove();
  let readyState: DocumentReadyState = 'loading';
  Object.defineProperty(doc, 'readyState', { configurable: true, get: () => readyState });
  const navigations: unknown[] = [], opened: unknown[] = [], posts: Array<{ kind: string; [key: string]: unknown }> = [];
  const KEY = 'k'.repeat(24);
  class FakeEvent { stopped = false; stopImmediatePropagation() { this.stopped = true; } }
  class FakeMessageEvent extends FakeEvent {
    readonly isTrusted = true;
    constructor(private readonly init: { data: unknown; origin: string; source: unknown }) { super(); }
    get data() { return this.init.data; } get origin() { return this.init.origin; } get source() { return this.init.source; }
  }
  const parent = { postMessage: (message: unknown) => {
    const envelope = message as { type?: string; key?: string; payload?: { kind: string } };
    if (envelope?.type === 'mx:frame-bridge') { if (envelope.key === KEY) posts.push(envelope.payload as { kind: string }); } else navigations.push(message);
  } };
  const messageListeners: Array<(event: unknown) => void> = [];
  // The door's window (its message dispatch is the browser's, as in frame-door.test); the bridge runs in the iframe's real document.
  const win = new Proxy(readerWindow, { get: (target, key) => key === 'parent' ? parent : key === 'top' ? { location: { href: '' } } : key === 'location' ? location
    : key === 'open' ? (...args: unknown[]) => { opened.push(args); return null; } : key === 'MessageEvent' ? FakeMessageEvent : key === 'Event' ? FakeEvent
      : key === 'addEventListener' ? (type: string, listener: (event: unknown) => void, options?: unknown) => { if (type === 'message' && options === true) messageListeners.push(listener); else readerWindow.addEventListener(type, listener as EventListener, options as AddEventListenerOptions); }
        : typeof Reflect.get(target, key, target) === 'function' ? Reflect.get(target, key, target).bind(target) : Reflect.get(target, key, target) });
  const close = openFrameDoor(win, 'https://platform.example', async () => runtime);
  bridges.push({ dispose: close });
  const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); await new Promise((resolve) => setTimeout(resolve, 0)); };
  // An author's read starts before the page attaches; the parent attaches on the door's hello, before the body exists.
  const read = Promise.resolve(runtime.sql`select total from orders`);
  for (const listener of messageListeners) listener(new FakeMessageEvent({ data: { type: 'mx:frame-bridge', key: KEY, payload: { kind: 'attach', id: 'p1', editId: '3', source: null } }, origin: 'https://platform.example', source: parent }));
  await settle();
  expect(posts.filter((payload) => payload.kind === 'error')).toEqual([]);
  expect(posts.filter((payload) => payload.kind === 'ready' || payload.kind === 'fetch')).toEqual([]);
  // The parser reaches the body: the bridge starts and the read goes out through the relay.
  doc.documentElement.append(doc.createElement('body'));
  readyState = 'interactive'; doc.dispatchEvent(new Event('readystatechange'));
  await settle();
  expect(posts.filter((payload) => payload.kind === 'error')).toEqual([]);
  expect(posts.filter((payload) => payload.kind === 'ready')).toHaveLength(1);
  const fetch = posts.find((payload) => payload.kind === 'fetch')!;
  expect(fetch.path).toBe('/api/artifacts/p1/sql');
  for (const listener of messageListeners) listener(new FakeMessageEvent({ data: { type: 'mx:frame-bridge', key: KEY, payload: { kind: 'fetch-result', call: fetch.call, status: 200, headers: {}, body: JSON.stringify({ rows: [{ total: 9 }], columns: [{ name: 'total', type: 'number' }] }) } }, origin: 'https://platform.example', source: parent }));
  expect(await read).toMatchObject([{ total: 9 }]);
  // App links follow through the app page, in this tab and in a new one.
  doc.body.innerHTML = '<a href="https://platform.example/a/other">Other</a><a target="_blank" href="/a/next">Next</a>';
  const [other, next] = [...doc.querySelectorAll('a')];
  const click = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }); other!.dispatchEvent(click);
  next!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
  expect(click.defaultPrevented).toBe(true);
  expect(navigations).toEqual([{ type: 'mx:navigate', href: '/a/other' }, { type: 'mx:navigate', href: '/a/next', newTab: true }]);
});
