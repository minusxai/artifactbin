/**
 * Example: check.mjs steps for examples/codebase-report.html (a function body that receives page).
 * Usage: new-codebase-report.mjs copies it as steps.mjs (no edits needed: it reads the page's
 *   [data-fill] and <af-chart> elements); then node scripts/check.mjs index.html --steps steps.mjs
 * Gotchas: it waits for #status "Computed N queries" (every DATA query and chart answered through
 *   sql), then checks that every text states a number, every chart drew marks, the diagram drew
 *   its arrows, and that no [bracketed] starter text is left. Add a step for each requested
 *   number.
 */
const status=()=>page.evaluate(()=>document.querySelector('#status')?.textContent??'');
await page.waitForFunction(()=>/^Computed \d+ queries|Could not|error|allow/i.test(document
  .querySelector('#status')?.textContent??''),null,{timeout:6000}).catch(()=>{});
const count=(await status()).match(/^Computed (\d+) queries/)?.[1];
await step(`page computed its ${count} queries from the datasets`,async()=>{
  if(!Number(count))throw Error('no query answered: '+(await status()||'still waiting'));});
await step('every finding and text states a number',async()=>{
  const bad=await page.evaluate(()=>[...document.querySelectorAll('main [data-fill]')].filter(el=>
    el.dataset.fill in (window.DATA?.texts??{})).flatMap(el=>{
    const text=el.textContent.trim();
    return /\d/.test(text)&&!/undefined|NaN|^—$/.test(text)?[]:[`${el.dataset.fill} ("${text
      .slice(0,60)}")`];}));
  if(bad.length)throw Error('texts without a number: '+bad.join('; ')+': check what each '+
    'DATA.texts function reads against its query\'s columns');});
await step('every chart draws marks and the diagram draws its arrows',async()=>{
  await page.waitForFunction(()=>document.querySelector('#diagram')?.dataset.drawn!==undefined,
    null,{timeout:4000}).catch(()=>{});
  const missing=await page.evaluate(()=>[...document.querySelectorAll('af-chart')].flatMap(c=>
    c.dataset.afChart==='ready'&&c.querySelector('.mark-rect path, .mark-line path, '+
      '.mark-symbol path')?[]:[`${c.dataset.query} (${c.querySelector('.af-chart-status')
      ?.textContent||'0 marks'})`]).concat(Number(document.querySelector('#diagram')?.dataset
      .drawn)>0&&document.querySelector('#diagram svg')?[]:['the imports diagram']));
  if(missing.length)throw Error('charts with no data: '+missing.join(', ')+
    ': check each chart\'s sql and fields against the dataset columns');});
await step('no [placeholders] or stray text left',async()=>{
  const stray=await page.evaluate(()=>{const walker=document.createTreeWalker(document.body,
    NodeFilter.SHOW_TEXT),out=[];for(let t=walker.nextNode();t;t=walker.nextNode())if(t.textContent
    .trim()&&!t.parentElement.closest('main,script,style,template,noscript'))
    out.push(t.textContent.trim().slice(0,40));return out;});
  if(stray.length)throw Error('stray text outside main: '+stray.map(t=>JSON.stringify(t))
    .join(', ')+' (an edited comment left behind?)');
  // Starter text is a [bracketed] phrase with a space; a path like app/[id]/page.tsx is not.
  // The page's own words: its text without scripts (a chart's JSON has brackets of its own).
  const left=await page.evaluate(()=>{const main=document.querySelector('main')?.cloneNode(true);
    main?.querySelectorAll('script,style').forEach(n=>n.remove());return [document.title,
      main?.textContent??''].flatMap(text=>text.match(/\[[^\]\n]* [^\]\n]*\]/g)??[]).slice(0,3);});
  if(left.length)throw Error('starter text left: '+left.map(t=>JSON.stringify(t.slice(0,50)))
    .join(', ')+': replace every [bracketed] part in the HTML, DATA.texts and <title>');});
