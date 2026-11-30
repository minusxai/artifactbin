/**
 * Example: check.mjs steps for examples/csv-dashboard.html (a function body that receives page).
 * Usage: cp examples/csv-dashboard-steps.mjs steps.mjs (no edits needed: it reads the page's
 *   charts, texts and filters); then node scripts/check.mjs index.html --steps steps.mjs
 * Gotchas: it waits for #status "Computed N queries" (every DATA query answered through sql),
 *   then checks that every <af-chart> drew marks (one that did not: what its status says), every
 *   [data-fill] text has a number, and, when there is a filter, that picking its first value in
 *   its <select> changes another chart and clearing it brings every chart back; and that no
 *   [bracketed] starter text is left. Add a step for each requested number.
 */
const PLACEHOLDERS_OK=false;
const status=()=>page.evaluate(()=>document.querySelector('#status')?.textContent??'');
const computed=()=>page.waitForFunction(()=>/^Computed \d+ queries|Could not|error|allow/i
  .test(document.querySelector('#status')?.textContent??''),null,{timeout:6000});
await computed().catch(()=>{});
const count=(await status()).match(/^Computed (\d+) queries/)?.[1];
await step(`page computed its ${count} queries from the dataset`,async()=>{
  if(!Number(count))throw Error('no query answered: '+await status());});
await step('every chart draws marks and every text states a number',async()=>{
  const missing=await page.evaluate(()=>[...document.querySelectorAll('af-chart')].flatMap(c=>
    c.dataset.afChart==='ready'&&c.querySelector('.mark-rect path, .mark-line path, '+
      '.mark-symbol path')?[]:[`${c.dataset.query} (${c.querySelector('.af-chart-status')
      ?.textContent||'no marks'})`]).concat([...document.querySelectorAll('main [data-fill]')]
    .filter(el=>el.dataset.fill in (window.DATA?.texts??{})&&(!/\d/.test(el.textContent)||
      /undefined|NaN/.test(el.textContent))).map(el=>`text ${el.dataset.fill}`)));
  if(missing.length)throw Error('charts or texts with no data: '+missing.join(', ')+
    ': check each query\'s columns against the spec fields and the texts');});
// What each chart shows: its rows as the values table lists them.
const shown=()=>page.evaluate(()=>Object.fromEntries([...document.querySelectorAll('af-chart')]
  .map(c=>[c.dataset.query,c.querySelector('.af-chart-values table')?.textContent??''])));
const filter=await page.evaluate(()=>{const s=document.querySelector('select[data-filter]');
  return s&&{key:s.dataset.filter,name:s.closest('label')?.textContent.trim().split(/\s/)[0]??
    s.dataset.filter,value:s.options[1]?.value};});
if(filter)await step(`picking a ${filter.name} filters the other charts; clearing restores them`,
  async()=>{
  if(!filter.value)throw Error(`the ${filter.key} select lists no values: does a chart with `+
    `data-filter="${filter.key}" have a ${filter.key} column?`);
  const before=await shown(),select=page.locator(`select[data-filter="${filter.key}"]`);
  await select.selectOption(filter.value,{timeout:2000});await computed();
  const after=await shown(),picker=await page.evaluate(key=>document.querySelector(
    `af-chart[data-filter="${key}"]`)?.dataset.query,filter.key);
  if(Object.keys(before).every(id=>id===picker||before[id]===after[id]))throw Error(
    `picking ${filter.value} changed no other chart: do the other queries read $${filter.key}?`);
  await select.selectOption('',{timeout:2000});await computed();
  if(JSON.stringify(await shown())!==JSON.stringify(before))throw Error(
    'clearing the filter left some chart filtered');});
await step(PLACEHOLDERS_OK?'no stray text outside main':'no [placeholders] or stray text left',
  async()=>{
  const stray=await page.evaluate(()=>{const walker=document.createTreeWalker(document.body,
    NodeFilter.SHOW_TEXT),out=[];for(let t=walker.nextNode();t;t=walker.nextNode())if(t.textContent
    .trim()&&!t.parentElement.closest('main,script,style,template,noscript'))
    out.push(t.textContent.trim().slice(0,40));return out;});
  if(stray.length)throw Error('stray text outside main: '+stray.map(t=>JSON.stringify(t))
    .join(', ')+' (an edited comment left behind?)');
  if(PLACEHOLDERS_OK)return;
  // The page's own words: its text without scripts (a chart's JSON has brackets of its own).
  const left=await page.evaluate(()=>{const main=document.querySelector('main')?.cloneNode(true);
    main?.querySelectorAll('script,style').forEach(n=>n.remove());
    return [document.title,main?.textContent??''].some(text=>
      /\[[^\]]*[a-z][^\]]*\]/i.test(text));});
  if(left)throw Error('starter text left in the page or <title>: replace every [bracketed]'+
    ' part');});
