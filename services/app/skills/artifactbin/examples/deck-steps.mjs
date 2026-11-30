/**
 * Example: check.mjs steps for examples/deck.html (a function body that receives page).
 * Usage: cp examples/deck-steps.mjs steps.mjs (no edits needed: it counts the page's slides and
 *   charts); then node scripts/check.mjs index.html --steps steps.mjs
 * Gotchas: it fails while a [bracketed] placeholder is left (PLACEHOLDERS_OK is only for checking
 *   the template itself), when a chart drew no marks (its message says why: a dataset chart's
 *   sql names a column the dataset lacks) and when a slide lacks its badge.
 */
const PLACEHOLDERS_OK=false;
const {SLIDES,CHARTS}=await page.evaluate(()=>({SLIDES:document.querySelectorAll(
  'af-slide[data-af-slide]').length,CHARTS:document.querySelectorAll('af-slide af-chart').length}));
const at=n=>page.waitForFunction(text=>document.querySelector('[data-af-deck-count]')
  ?.textContent===text,`${n} / ${SLIDES}`,{timeout:2000});
await step(`${SLIDES} slides and ${CHARTS} charts draw`,async()=>{
  if(!SLIDES)throw Error('no <af-slide data-af-slide> in the page');
  // A chart is ready once drawn; a failed one says why in its own status line.
  await page.waitForFunction(()=>[...document.querySelectorAll('af-slide af-chart')].every(c=>
    c.dataset.afChart==='ready'||c.dataset.afError),null,{timeout:6000}).catch(()=>{});
  const bad=await page.evaluate(()=>[...document.querySelectorAll('af-slide af-chart')].flatMap(
    c=>c.dataset.afChart==='ready'&&c.querySelector('.mark-rect path, .mark-line path, '+
      '.mark-symbol path')?[]:[`${c.closest('af-slide').id}: ${c.querySelector(
      '.af-chart-status')?.textContent||'no marks'}`]));
  if(bad.length)throw Error('charts that did not draw: '+bad.join('; '));});
await step('"Illustrative figures" on every slide',async()=>{
  // Every slide carries the badge until its figures are real: delete it slide by slide.
  const missing=await page.evaluate(()=>[...document.querySelectorAll('af-slide[data-af-slide]')]
    .filter(slide=>!slide.classList.contains('real')&&!slide.querySelector('.badge'))
    .map(slide=>slide.id));
  if(missing.length)throw Error('no Illustrative figures badge on '+missing.join(', ')+
    ' (a slide whose figures are real: class="real")');});
await step(PLACEHOLDERS_OK?'no stray text outside the slides':
  'no [placeholders] or stray text left',async()=>{
  // Text outside the slides and the deck chrome (a "-->" left by an edited comment) shows.
  const stray=await page.evaluate(()=>{const walker=document.createTreeWalker(document.body,
    NodeFilter.SHOW_TEXT),out=[];for(let t=walker.nextNode();t;t=walker.nextNode())if(t.textContent
    .trim()&&!t.parentElement.closest('af-slide,[data-af-deck-chrome],script,style,template'))
    out.push(t.textContent.trim().slice(0,40));return out;});
  if(stray.length)throw Error('stray text outside the slides: '+stray.map(t=>JSON.stringify(t))
    .join(', ')+' (an edited comment left behind?)');
  if(PLACEHOLDERS_OK)return;
  // A slide's own words: its text without scripts (a chart's JSON has brackets of its own).
  const left=await page.evaluate(()=>{const words=slide=>{const copy=slide.cloneNode(true);
    copy.querySelectorAll('script,style').forEach(n=>n.remove());return copy.textContent+
      [...copy.querySelectorAll('[aria-label]')].map(n=>n.getAttribute('aria-label')).join(' ');};
    return [...document.querySelectorAll('af-slide[data-af-slide]')].filter(slide=>
      /\[[^\]\n]+\]/.test(words(slide))).map(slide=>slide.id).concat([document.title,
      document.querySelector('af-slide-deck')?.getAttribute('label')??''].some(text=>
      text.includes('['))?['the page title or deck label']:[]);});
  if(left.length)throw Error('placeholders left on '+left.join(', '));});
await step('ArrowRight, End, Home and the next button move between slides',async()=>{
  // Keys page the deck while no button or field has focus, so they come before the click.
  await page.keyboard.press('ArrowRight');await at(2);
  await page.keyboard.press('End');await at(SLIDES);
  await page.keyboard.press('Home');await at(1);
  await page.getByRole('button',{name:'Next slide'}).click();await at(2);});
