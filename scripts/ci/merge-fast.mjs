#!/usr/bin/env node
// Operational boundary: only GitHub JSON is input; never execute PR sources with privileged tokens.
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {RecordsLag,completedFastAttempt,fastContexts} from '../lib/merge-admission.mjs';
import {describeCiElapsed} from '../lib/ci-elapsed.mjs';

function github(args,input) {
 return execFileSync('gh',args,{encoding:'utf8',timeout:15000,input,maxBuffer:4*1024*1024});
}
export function api(path,payload) {
 return JSON.parse(github(['api',path,...(payload?['--method','POST','--input','-']:[])],payload?JSON.stringify(payload):undefined));
}
/** GitHub's run and job records are eventually consistent: after an outage a completed attempt's steps stayed
 * `pending` for an hour, and a green run went unlisted by its head (2026-12-02). `settle` calls `read(final)` until
 * it stops throwing `RecordsLag`, waiting 5, 10, 20, 40, then 60 s between reads (`wait` blocks: these scripts are
 * synchronous), and once `limitMs` has passed calls `read(true)` for the final judgment. Records that are already
 * final cost no wait; every other refusal is immediate. pr-fast-timing.yml's timeout leaves room for the bound. */
const SETTLE_MS=180000;
const block=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
function settle(read,{limitMs=SETTLE_MS,wait=block,now=Date.now}={}) {
 const deadline=now()+limitMs;
 for(let delay=5000;;delay=Math.min(delay*2,60000)){
  try{return read(false);}catch(error){if(!(error instanceof RecordsLag))throw error;}
  const left=deadline-now();
  if(left<=0)return read(true);
  wait(Math.min(delay,left));
 }
}
export function inspectAttempt(repository,id,head,{read=api,wait,now,expected=fastContexts(readFileSync(new URL('../../.github/workflows/pr-fast.yml',import.meta.url),'utf8'))}={}) {
 const workflow=read(`repos/${repository}/actions/workflows/pr-fast.yml`);
 const {run,result}=settle(final=>{
  const latest=read(`repos/${repository}/actions/runs/${id}`);
  const run=read(`repos/${repository}/actions/runs/${id}/attempts/${latest.run_attempt}`);
  // At most two pages; total_count mismatch is a lag until the bound, then fails closed rather than accepting partial evidence.
  const path=`repos/${repository}/actions/runs/${id}/attempts/${latest.run_attempt}/jobs?per_page=100`;
  const jobs=read(path);
  if(jobs.total_count>100){const second=read(`${path}&page=2`);jobs.jobs.push(...second.jobs);}
  return {run,result:completedFastAttempt({run,jobs,repository,head,workflowId:workflow.id,attempt:latest.run_attempt,expected,final})};
 },{wait,now});
 if(read(`repos/${repository}/actions/runs/${id}`).run_attempt!==run.run_attempt)throw new Error('Attempt changed during admission');
 return {run,result};
}
/** A pull_request run checks the merge of the head with main as it was when the run started, so a green check
 * proves nothing about a main that moved after it: two PRs each green alone can break main together (each fits a
 * budget alone, say). Admit only a head that contains current main, so the checked tree is exactly what lands. */
function containsMain(repository,head,read) {
 const main=read(`repos/${repository}/git/ref/heads/main`).object.sha;
 const compare=read(`repos/${repository}/compare/${main}...${head}`);
 if(compare.behind_by!==0||!['ahead','identical'].includes(compare.status))throw new Error(`PR head ${head.slice(0,12)} does not contain main ${main.slice(0,12)} (${compare.behind_by} commits behind): its pr fast check predates what main has merged since. Rebase on origin/main, push, and merge after the new pr fast run.`);
 return main;
}
/** Admission settles too (`settle`): the newest run may not be listed by its head yet, and the observer, which itself
 * may settle for SETTLE_MS, may not have published its status yet. A red or over-budget result is refused at once. */
export function mergeFast(repository,number,{read=api,execute=github,inspect=inspectAttempt,wait,now}={}) {
 if(!/^[\w.-]+\/[\w.-]+$/.test(repository)||!/^\d+$/.test(number))throw new Error('Usage: merge-fast.mjs owner/repo PR');
 const path=`repos/${repository}/pulls/${number}`,pr=read(path);
 if(pr.state!=='open'||pr.base.ref!=='main'||pr.base.repo.full_name!==repository)throw new Error('Expected open PR into main');
 const main=containsMain(repository,pr.head.sha,read);
 const matching=settle(final=>{
  const runs=read(`repos/${repository}/actions/workflows/pr-fast.yml/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=100`);
  if(runs.total_count>100)throw new Error('Too many pr fast runs for one head');
  const matching=runs.workflow_runs.filter(r=>r.head_sha===pr.head.sha).sort((a,b)=>b.id-a.id);
  if(runs.total_count===runs.workflow_runs.length&&matching.length)return matching;
  throw final?new Error('Missing or incomplete run list'):new RecordsLag();
 },{wait,now});
 const {result}=inspect(repository,matching[0].id,pr.head.sha,{read,wait,now});
 console.log(describeCiElapsed(result,'pr')+(result.unsettled?` Timed to the end of ${result.unsettled.join(', ')}: GitHub never recorded some of their steps.`:''));
 if(result.status==='failed')throw new Error('Completed workload exceeds budget');
 const timing=settle(final=>{
  const timing=read(`repos/${repository}/commits/${pr.head.sha}/status?per_page=100`).statuses.filter(s=>s.context==='pr fast timing');
  if(timing.length||final)return timing;
  throw new RecordsLag();
 },{limitMs:2*SETTLE_MS,wait,now});
 if(!timing.length||timing[0].state!=='success')throw new Error('Required timing observer has not passed');
 if(read(path).head.sha!==pr.head.sha)throw new Error('PR head changed');
 if(read(`repos/${repository}/git/ref/heads/main`).object.sha!==main)throw new Error('main moved during admission: rebase on origin/main and merge after the new pr fast run');
 execute(['pr','merge',number,'--repo',repository,'--squash','--admin','--match-head-commit',pr.head.sha]);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{mergeFast(...process.argv.slice(2));}catch(error){console.error(error.message);process.exitCode=1;}}
