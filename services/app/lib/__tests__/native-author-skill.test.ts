import {readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
import {describe,it,expect,onTestFinished} from 'vitest';
import {skillTree, renderSkill, SKILL_FILE_MAX_BYTES, isPublicSkillTopic, skillPackageFiles} from '@/lib/skills';
import {publicGuideText,llmsText} from '@/lib/agent-copy';
import {htmlPwaSettings} from '@/lib/html-page';
import {packOfflineHtmlImages} from '@/lib/export';
import {GET as skillArchive} from '@/app/skills/artifactbin.zip/route';
import {planPublicationBundle} from '@/lib/html-publication-bundle/plan';
import {parseHtmlNodeAnchor} from '@artifactbin/contracts/html-annotation';
import {tempDirSync} from '@artifactbin/test-support/temp-dir';
const BASE='https://example.test';
/** The served skill ZIP, built once for the file: two tests read the same archive. */
let served:Promise<Buffer>|undefined;
const archiveBytes=()=>served??=skillArchive(new Request(BASE+'/skills/artifactbin.zip')).then(async response=>Buffer.from(await response.arrayBuffer()));
const run=promisify(execFile);
describe('one installable native HTML author skill',()=>{
 it('runs the installed PWA and portable-image snippets against native contracts',async()=>{
  const files=skillPackageFiles(skillTree(),BASE);
  const snippets=(name:string)=>Array.from(files['references/'+name+'.md']!.matchAll(/```html\n([\s\S]*?)```/g),match=>match[1]!);
  // The install metadata is named in SKILL.md; its values are validated by the native reader and by autofix.
  const skill=files['SKILL.md']!;
  for(const name of ['artifactbin:pwa-enabled','-name','-short-name','-theme-color','-background-color','-icon'])expect(skill).toContain(name);
  const head='<meta name="artifactbin:pwa-enabled" content="true"><meta name="artifactbin:pwa-name" content="Garden tasks"><meta name="artifactbin:pwa-short-name" content="Garden"><meta name="artifactbin:pwa-theme-color" content="#234b35"><meta name="artifactbin:pwa-background-color" content="#ffffff"><meta name="artifactbin:pwa-icon" content="ref:Ab1234">';
  expect(htmlPwaSettings('<html><head>'+head+'</head><body></body></html>')).toEqual({enabled:true,name:'Garden tasks',shortName:'Garden',themeColor:'#234b35',backgroundColor:'#ffffff',icon:'Ab1234'});
  const image=snippets('runtime').find(html=>html.includes('ref:abc123'))!;
  expect(image).toBeTruthy();
  const html='<html><head></head><body>'+image+'</body></html>';
  const packed=await packOfflineHtmlImages({html,admittedIds:['abc123'],loadImage:async()=>({bytes:new Uint8Array([1,2,3]),mime:'image/png'}),maxBytes:10000});
  expect(packed).toContain('src="data:image/png;base64,AQID"');
  expect(packed).toContain('alt="Garden beds after the harvest"');
 });
 it('serves no guide for page functions: no author code runs on the server',()=>{
  for(const topic of ['functions','backends','resolvers'])expect(publicGuideText(topic,BASE)).toBeNull();
 });

 it('teaches native API and viewer/private versus shared state without a legacy transport',()=>{
  const root=llmsText(BASE);
  for(const value of ['normal HTML','@afbin/apollo','POST /api/artifacts','scripts/read.mjs','scripts/publish.mjs','data-af-id'])expect(root).toContain(value);
  expect(root).toContain('/llms/html-operations');
  expect(root).not.toMatch(/afbin |@afbin\/cli|afbin pull|\/prepare|<Helmet>|className=/);
  for(const topic of ['npm-local','commands','publishing-auth','markup','http-document-graph','http-authoring'])expect(publicGuideText(topic,BASE)).toBeNull();
 });
 it('publishes a native HTML operations guide with anchors and runner-frame verification',()=>{
  expect(isPublicSkillTopic('html-operations')).toBe(true);
  for(const topic of ['http-api','live-sessions','publishing-annotations'])expect(publicGuideText(topic,BASE),topic).toBeNull();
  const guide=publicGuideText('html-operations',BASE)!;
  const json=guide.match(/```json\n([\s\S]*?)\n```/)?.[1];
  expect(json).toBeTruthy();
  const anchor=JSON.parse(json!);
  expect(parseHtmlNodeAnchor(anchor)).toEqual(anchor);
  for(const value of ['/api/artifacts/${artifactId}/annotations','String(head.version)','next_cursor','cursor','data-af-id','iframe[data-mx-document-frame]','page.getByRole','page.locator','page.mainFrame()','scripts/check.mjs'])expect(guide).toContain(value);
  const files=skillPackageFiles(skillTree(),BASE);
  expect(guide).toContain('iframe[data-mx-document-frame]');
  // What used to live in the guide now ships at the top of the scripts and component sources.
  const check=files['scripts/check.mjs']!,comment=files['scripts/comment.mjs']!;
  for(const value of ['page.getByRole','page.mainFrame()','overflow','--viewer'])expect(check).toContain(value);
  expect(check.slice(0,check.indexOf('import'))).not.toContain('frameLocator(');
  expect(comment).toContain('watch');expect(comment).toContain('react');
  expect(files['components/slide-deck.ts']).toContain(`import '@afbin/slide-deck';`);
  for(const [name,text] of Object.entries(files).filter(([name])=>name.startsWith('components/')))expect(text.slice(0,text.indexOf('*/')),name).not.toMatch(/\bregister[A-Z]|\.\/components\//);
  expect(files['components/register-component.ts']).toBeUndefined();
  for(const gone of ['html-components','html-examples','html-uploads','html-sharing','comment-reactions','publication-bundles','html-preview','local-files'])expect(files[`references/${gone}.md`],gone).toBeUndefined();
 });
 it('ships only what agents read and run: no compiled components or platform bundles',async()=>{
  const archive=await archiveBytes();
  const members:string[]=[];let offset=0;
  while(archive.readUInt32LE(offset)===0x04034b50){const size=archive.readUInt32LE(offset+18),name=archive.readUInt16LE(offset+26);members.push(archive.subarray(offset+30,offset+30+name).toString().replace(/^artifactbin\//,''));offset+=30+name+size;}
  for(const name of members)expect(name).toMatch(/^(?:SKILL\.md|release\.json|references\/[a-z0-9-]+\.md|examples\/[a-z0-9-]+\.(?:html|csv|ts|mjs)|design-systems\/[a-z0-9-]+\.css|components\/[a-z0-9-]+\.ts|scripts\/[a-z0-9-]+\.mjs)$/);
  // Pages import components as @afbin/<component> and the preview fetches the runtime and libraries from the server (D20).
  expect(members.filter(name=>/^components\/.*\.js$|^scripts\/preview-(?:runtime|libraries)\.mjs$|^fonts\//.test(name))).toEqual([]);
  for(const name of ['components/tabs.ts','components/accordion-model.ts','scripts/preview-html.mjs','scripts/toolbox-platform.mjs','scripts/preview-platform.mjs'])expect(members).toContain(name);
  expect(members.some(name=>/^components\/(?:deck-gl|mermaid)/.test(name))).toBe(false);
  // GraphQL is deprecated: the archive ships no GraphQL command or local GraphQL dataset preview.
  for(const gone of ['scripts/graphql.mjs','scripts/toolbox-graphql.mjs','scripts/preview-datasets.mjs','scripts/preview-sessions.mjs'])expect(members).not.toContain(gone);
  // The size budget is lib/skills/__tests__/skill-archive-budget.test.ts, which the pr fast guard tier runs.
 });
 it('keeps public guides concise and every installed guide link within the actual archive',()=>{
  const tree=skillTree(),files=skillPackageFiles(tree,BASE);
  for(const file of tree.files.filter(file=>file.ref&&isPublicSkillTopic(file.file.replace(/\.md$/,'')))){
   expect(Buffer.byteLength(renderSkill(file,{base:BASE})),file.file).toBeLessThanOrEqual(SKILL_FILE_MAX_BYTES);
  }
  for(const [name,text] of Object.entries(files).filter(([name])=>name.endsWith('.md'))){
   expect(text,name).not.toMatch(/@afbin\/cli|chat\/(?:install|ensure-node)|afbin push/);
   for(const [,target] of text.matchAll(/\]\(([^)]+\.md)(?:#[^)]*)?\)/g)){
    const relative=path.posix.normalize(path.posix.join(path.posix.dirname(name),target!));
    expect(Object.hasOwn(files,relative),`${name}: ${target}`).toBe(true);
   }
  }
  for(const sample of ['report.html','csv-dashboard.html','tracker.html','deck.html','csv-dashboard.mjs','gen-deliveries.mjs','gen-transactions.mjs','deck-steps.mjs','tracker-features.mjs','tracker-steps.mjs','tracker-guest.mjs','tracker-cleanup.mjs','codebase-report.html','codebase-report.mjs','codebase-report-steps.mjs'])expect(Object.hasOwn(files,'examples/'+sample)).toBe(true);
  for(const gone of ['examples/tracker.ts','examples/api-dashboard.html','references/functions.md'])expect(Object.hasOwn(files,gone),gone).toBe(false);
  expect(Object.keys(files).some(name=>name.startsWith('resolvers/'))).toBe(false);
  expect(Object.hasOwn(files,'scripts/publish.mjs')).toBe(true);
 });
 it('prepares the documented samples from the actual installed ZIP with bounded local font graphs',async()=>{
  const dir=tempDirSync('native-skill-install-',onTestFinished);
   const zip=path.join(dir,'skill.zip');writeFileSync(zip,new Uint8Array(await archiveBytes()));
   execFileSync('unzip',['-q',zip,'-d',dir]);
   const installed=path.join(dir,'artifactbin');
   expect(readFileSync(path.join(installed,'SKILL.md'),'utf8')).toContain('normal HTML');
   // Every command below at once, a child process apiece, as an agent runs them: none reads what another writes.
   const node=(args:string[],cwd=dir)=>run(process.execPath,args,{cwd,encoding:'utf8'}).then(({stdout})=>({status:0,stdout}),(error:{code:number;stdout:string})=>({status:error.code,stdout:error.stdout}));
   const commands=['auth','serve','publish','read','export','check','sql','comment','autofix','groups','policy','new-app','new-page','new-codebase-report'];
   const page=path.join(dir,'page.html');writeFileSync(page,'<!doctype html><html><head><title>T</title></head><body><p>x</p></body></html>');
   const occupied=path.join(dir,'occupied.json');writeFileSync(occupied,'retained');
   const [helps,fixed,outputRefusal,prepareRefusal,deliveries]=await Promise.all([
    Promise.all(commands.map(script=>node([path.join(installed,'scripts',script+'.mjs'),'--help']))),
    node([path.join(installed,'scripts/autofix.mjs'),page]),
    node([path.join(installed,'scripts/publish.mjs'),'missing.html','--output',occupied,'--json']),
    node([path.join(installed,'scripts/publish.mjs'),'--prepare','report','--server',BASE,'--output',path.join(dir,'report.json')],installed),
    node([path.join(installed,'examples/gen-deliveries.mjs')]),
   ]);
   commands.forEach((script,index)=>{expect(helps[index]!.status,script).toBe(0);expect(helps[index]!.stdout,script).toContain('Usage:');});
   // The installed autofix runs standalone and edits only the selected file.
   expect(fixed.status).toBe(0);expect(fixed.stdout).toMatch(/^autofix: 2 fixed — written to page\.html/);
   expect(readFileSync(page,'utf8')).toContain('<meta charset="utf-8">');
   expect(outputRefusal.status).toBe(2);expect(JSON.parse(outputRefusal.stdout)).toMatchObject({ok:false,code:'output_exists'});
   expect(readFileSync(occupied,'utf8')).toBe('retained');
   // The removed sample flags are refused as invocation errors.
   expect(prepareRefusal.status).toBe(2);
   const {prepareBundle}=await import(pathToFileURL(path.join(installed,'scripts/toolbox-publication-bundle.mjs')).href);
   // The dashboard links its CSV by path, as new-page writes it: the sample rows beside it.
   expect(deliveries.status).toBe(0);writeFileSync(path.join(installed,'examples/deliveries.csv'),deliveries.stdout);
   for(const sample of ['report','csv-dashboard','tracker']){
    const source=readFileSync(path.join(installed,'examples',sample+'.html'),'utf8');
    const saved=await prepareBundle({root:installed,entry:`examples/${sample}.html`,server:BASE,entryHtml:source.replaceAll('ref:DATASET_ID','ref:REALDATA123').replaceAll('ref:TARGETS_ID','ref:REALDATA123')});
    expect(saved).not.toHaveProperty('token');expect(saved.body.publicationBundle).toBeDefined();
    const plan=planPublicationBundle(saved.body.html,saved.body.publicationBundle);
    // Systems are named by a head meta and served by the platform with its fonts: nothing local is bundled for them.
    expect(saved.body.html,sample).toContain('name="artifactbin:design-system"');
    expect(plan.dependencies.some(dep=>dep.contentType==='font/woff2'||/design-systems\//.test(dep.path)),sample).toBe(false);
    expect(plan.dependencies.length,sample).toBeLessThan(99);
    expect(readFileSync(path.join(installed,'examples',sample+'.html'),'utf8')).toBe(source);
    if(sample==='csv-dashboard'){expect(plan.dependencies.find(dep=>dep.path==='examples/deliveries.csv')).toMatchObject({kind:'dataset'});expect(saved.body.html).not.toContain('DATASET_ID');}
    if(sample==='tracker'){expect(saved.body.html).not.toContain('af-resolver');expect(Object.keys(plan)).not.toContain('resolverSources');expect(saved.body.html).toContain('ref:REALDATA123');}
   }
 });
});

describe('the shipped skill folder',()=>{
 it('contains exactly the intended reference guides, so new ones cannot creep in unnoticed',()=>{
  const files=skillPackageFiles(skillTree(),BASE);
  const refs=Object.keys(files).filter(name=>/^references\//.test(name)).sort();
  expect(refs).toEqual(['references/datasets.md','references/dataviz.md','references/diagrams.md','references/groups.md','references/live-docs.md','references/maps.md','references/page-apps.md','references/page-speed.md','references/permissions.md','references/runtime.md','references/website.md']);
  // The design systems ship as self-documenting stylesheets, not guides.
  expect(Object.keys(files).filter(name=>/^design-systems\/[a-z0-9-]+\.css$/.test(name))).toHaveLength(14);
  // Direct-HTTP guides are served at /llms/TOPIC but never packed; the packed SKILL.md must not link them.
  expect(files['SKILL.md']).not.toMatch(/http-auth|html-operations/);
  for(const topic of ['http-auth','html-operations']){
   expect(files[`references/${topic}.md`],topic).toBeUndefined();
   expect(publicGuideText(topic,BASE),topic).toBeTruthy();
   expect(llmsText(BASE)).toContain(`${BASE}/llms/${topic}`);
  }
 });
});
