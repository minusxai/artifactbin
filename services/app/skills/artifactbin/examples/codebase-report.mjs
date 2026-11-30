/**
 * Example: the renderer of examples/codebase-report.html. The page's words are its HTML; this
 *   fills each [data-fill] from DATA.texts as soon as the sources that text reads have answered,
 *   watches DATA.queries with sql, takes each <af-chart data-query>'s own rows (so nothing is
 *   read twice) and draws the imports flowchart, loading Pele only once its rows arrive.
 * Usage: keep it next to index.html as codebase-report.mjs (new-codebase-report.mjs copies it);
 *   index.html loads it with <script type="module" src="./codebase-report.mjs">. Change the
 *   HTML and DATA, not this file.
 * Gotchas: a text that reads a source not answered yet keeps its placeholder; one whose source
 *   failed shows a dash, and #status says why. sql.watch and af-chart rerun when a dataset
 *   changes, and each text is filled again.
 */
import {sql} from '@afbin/apollo';
import '@afbin/chart';
import '@afbin/data-table';
const D=window.DATA,$$=s=>[...document.querySelectorAll(s)],status=$$('#status')[0];
const answers={},failures={},WAITING=Symbol('waiting');
const fmt=n=>Number.isFinite(n)?n.toLocaleString():'–';
// A source not answered yet stops its text: the placeholder stays until it arrives.
const read=name=>{if(failures[name])throw {failed:name};if(!(name in answers))throw WAITING;
  return answers[name];};
const h={rows:read,one:name=>read(name)[0]??{},fmt};
const charts=$$('af-chart[data-query]'),sources=[...Object.keys(D.queries),
  ...charts.map(c=>c.dataset.query)];
function fill(){
  for(const el of $$('[data-fill]').filter(el=>el.dataset.fill in D.texts))try{
    el.textContent=D.texts[el.dataset.fill](h);el.setAttribute('aria-busy','false');
  }catch(why){if(why===WAITING)continue;
    if(!why?.failed){reportError(why);continue;} // a mistake in a text: the console names it
    el.textContent='—';el.setAttribute('aria-busy','false');}
  const left=sources.filter(name=>!(name in answers)&&!failures[name]).length;
  const failed=Object.values(failures)[0];
  status.textContent=failed?failed.message||'Could not read the linked datasets.':
    left?'':`Computed ${sources.length} queries from the linked datasets.`;
}
const answer=(name,rows)=>{answers[name]=rows;delete failures[name];fill();};
const fail=(name,error)=>{failures[name]={message:error?.message??String(error)};fill();};
// Each chart runs its own sql; its rows also feed the texts that read it.
for(const chart of charts){const name=chart.dataset.query;
  chart.addEventListener('af-chart-ready',e=>answer(name,e.detail.rows));
  chart.addEventListener('af-chart-error',e=>fail(name,Error(e.detail.message)));
  // No rows: the chart says so itself and sends no event; its aria-busy clears with no drawing.
  new MutationObserver(()=>{if(!chart.hasAttribute('aria-busy')&&!chart.dataset.afChart&&
    !chart.dataset.afError)answer(name,[]);}).observe(chart,{attributes:true,
    attributeFilter:['aria-busy']});}
// Each DATA query is SQL text with no values in it: the sql tag runs it as written.
const statement=text=>sql(Object.assign([text],{raw:[text]}));
const stops=Object.entries(D.queries).map(([name,text])=>sql.watch(statement(text),rows=>{
  answer(name,rows);if(name==='imports')void diagram(rows);},error=>fail(name,error)));
// The imports as a flowchart: one node per area, one arrow per row, labelled by its count.
let flowchart=null;
async function diagram(rows){const host=document.querySelector('#diagram'),ids=new Map();
  const table=document.querySelector('#imports-table');
  table.columns=[{col:'source_area',title:'From area'},{col:'target_area',title:'To area'},
    {col:'imports',title:'File imports'}];
  table.data={rows:[...rows],columns:rows.columns??[]};
  const key=name=>{if(!ids.has(name))ids.set(name,'a'+ids.size);return ids.get(name);};
  const edges=rows.map(r=>`  ${key(r.source_area)} -->|${fmt(r.imports)}| ${key(r.target_area)}`);
  if(!edges.length){host.textContent='No imports between areas.';host.dataset.drawn='0';return;}
  const source=['flowchart LR',...[...ids].map(([name,id])=>`  ${id}["${String(name)
    .replace(/"/g,'#quot;')}"]`),...edges].join('\n');
  // Pele is loaded here, where it is used: a reader who never gets imports never fetches it.
  const {mount}=await import('@afbin/pele-flowchart');
  flowchart?.destroy();flowchart=mount(host,source,{zoom:'auto',
    onRender(){host.dataset.drawn=String(rows.length);},onError(){host.dataset.drawn='0';}});
}
addEventListener('pagehide',()=>{stops.forEach(stop=>stop());flowchart?.destroy();},{once:true});
