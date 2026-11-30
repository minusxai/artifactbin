/**
 * Example: the renderer of examples/csv-dashboard.html. The page's words are its HTML; this
 *   runs DATA.queries (each <af-chart data-query> runs its own; the page watches the rest with
 *   sql), fills each [data-fill] from DATA.texts once the queries it reads have answered, and
 *   links the filters: a picking chart's click or a <select data-filter> sets a $param.
 * Usage: keep it next to index.html as csv-dashboard.mjs (new-page.mjs copies it); index.html
 *   loads it with <script type="module" src="./csv-dashboard.mjs">. Change the HTML and DATA,
 *   not this file.
 * Gotchas: a picked filter reruns only the queries that read its $param; the others, and every
 *   text that reads only them, stay as they are. A late answer for an older pick is
 *   dropped (af-chart drops its own). A text whose query failed shows a dash; #status says
 *   why.
 */
import {sql} from '@afbin/apollo';
import '@afbin/chart';
const D=window.DATA,$$=s=>[...document.querySelectorAll(s)],status=$$('#status')[0];
const charts=$$('af-chart[data-query]'),selects=$$('select[data-filter]');
// Each filter is a parameter: null shows every row; a picked value narrows the queries that read
// it. A query's $names become the sql tag's bound values, never text spliced into the SQL.
const picked=Object.fromEntries(selects.map(s=>[s.dataset.filter,null]));
const statement=text=>{const parts=text.split(/\$([A-Za-z_]\w*)/),strings=parts.filter((_,i)=>
  i%2===0),values=parts.filter((_,i)=>i%2).map(name=>{if(!(name in picked))throw Error(
  `$${name} has no <select data-filter="${name}">`);return picked[name];});
  return sql(Object.assign(strings,{raw:strings}),...values);};
const answers={},failures={},round={},pending=new Set(),stops={},WAITING=Symbol('waiting');
const fmt=(n,digits=0)=>Number.isFinite(n)?n.toLocaleString(undefined,{minimumFractionDigits:
  digits,maximumFractionDigits:digits}):'–';
// A query not answered yet stops its text: the placeholder stays until it arrives.
const read=name=>{if(failures[name])throw {failed:name};if(!(name in answers))throw WAITING;
  return answers[name];};
const h={rows:read,one:name=>read(name)[0]??{},fmt};
function fill(){
  for(const el of $$('[data-fill]').filter(el=>el.dataset.fill in D.texts))try{
    el.textContent=D.texts[el.dataset.fill](h);el.setAttribute('aria-busy','false');
  }catch(why){if(why===WAITING)continue;
    if(!why?.failed){reportError(why);continue;} // a mistake in a text: the console names it
    el.textContent='—';el.setAttribute('aria-busy','false');}
  const failed=Object.values(failures)[0];
  status.textContent=failed?failed.message||'Could not read the linked dataset.':pending.size?
    'Computing…':`Computed ${Object.keys(D.queries).length} queries from the linked dataset.`;
}
function answer(name,rows){answers[name]=rows;delete failures[name];pending.delete(name);
  const chart=charts.find(c=>c.dataset.query===name);if(chart?.dataset.filter)options(chart,rows);
  fill();}
function fail(name,error){failures[name]={message:error?.message??String(error)};
  pending.delete(name);fill();}
// (Re)run one query with the filters as they are now.
function run(name){const mine=round[name]=(round[name]??0)+1,drawn=charts.filter(c=>
  c.dataset.query===name);pending.add(name);
  try{if(drawn.length)return void drawn.forEach(chart=>chart.query=statement(D.queries[name]));
    stops[name]?.();stops[name]=sql.watch(statement(D.queries[name]),rows=>{
      if(mine===round[name])answer(name,rows);},error=>{if(mine===round[name])fail(name,error);});
  }catch(error){fail(name,error);}}
// A picking chart: a pointer on its marks, its picked value at full strength, the rest dimmed.
const specOf=chart=>JSON.parse(chart.querySelector('script[type="application/json"]').textContent);
function highlight(chart){const key=chart.dataset.filter,spec=specOf(chart),value=picked[key];
  const mark=typeof spec.mark==='string'?{type:spec.mark}:spec.mark;
  chart.chart={...spec,mark:{...mark,cursor:'pointer'},encoding:{...spec.encoding,...value===null?
    {}:{opacity:{condition:{test:`datum[${JSON.stringify(key)}]===${JSON.stringify(value)}`,
      value:1},value:.3}}}};}
// The select lists what the picking chart shows, so the keyboard can pick what a click can.
function options(chart,rows){const key=chart.dataset.filter,select=selects.find(s=>
  s.dataset.filter===key);if(!select)return;
  const values=[...new Set(rows.map(row=>String(row[key]??'')))].filter(Boolean);
  select.replaceChildren(select.options[0],...values.map(v=>new Option(v,v)));
  select.value=picked[key]??'';}
function set(key,value){picked[key]=value||null;
  for(const select of selects)if(select.dataset.filter===key)select.value=picked[key]??'';
  for(const chart of charts)if(chart.dataset.filter===key)highlight(chart);
  for(const name of Object.keys(D.queries))if(new RegExp(`\\$${key}\\b`).test(D.queries[name]))
    run(name);
  fill();}
for(const chart of charts){const name=chart.dataset.query,key=chart.dataset.filter;
  chart.addEventListener('af-chart-ready',({detail})=>{answer(name,detail.rows);
    // A click on a mark picks its value; again on the picked one clears it.
    if(key)detail.view?.addEventListener('click',(_,item)=>{const value=item?.datum?.[key];
      if(value!=null)set(key,picked[key]===String(value)?null:String(value));});});
  chart.addEventListener('af-chart-error',({detail})=>fail(name,Error(detail.message)));
  // No rows: the chart says so itself and sends no event; its aria-busy clears with no drawing.
  new MutationObserver(()=>{if(pending.has(name)&&!chart.hasAttribute('aria-busy')&&
    !chart.dataset.afChart&&!chart.dataset.afError)answer(name,[]);}).observe(chart,
    {attributes:true,attributeFilter:['aria-busy']});
  if(key)highlight(chart);}
for(const select of selects)select.onchange=()=>set(select.dataset.filter,select.value);
Object.keys(D.queries).forEach(run);fill();
addEventListener('pagehide',()=>Object.values(stops).forEach(stop=>stop()),{once:true});
