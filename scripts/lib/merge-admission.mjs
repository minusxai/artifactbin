// Shared GitHub Actions evidence for publishing PR timing and admitting a squash merge.
import {attemptStart,measureCiElapsed} from './ci-elapsed.mjs';

export function fastContexts(source) {
  const base=source.match(/part: \[([^\]]+)\]/)?.[1].split(',').map(s=>s.trim())??[];
  const parts=[...base,...Array.from(source.matchAll(/^\s+- part: ([\w-]+)$/gm),m=>m[1])];
  if(!parts.length) throw new Error('Missing fast matrix');
  return [...new Set(parts)].map(part=>`fast (${part})`);
}

/** Thrown instead of a refusal while GitHub's records of a completed attempt still lag behind it (they can, for an
 * hour after an outage): a completed job's step not yet recorded `completed`, its step list not yet ending in
 * `Complete job`, or a job list short of the run's jobs. The caller re-reads (`settle` in scripts/ci/merge-fast.mjs)
 * and judges again; once its bound has passed (`final`) such records are judged, and all but never-started steps refused. */
export class RecordsLag extends Error {
  constructor(){super('GitHub has not finished recording the completed fast attempt');}
}
const neverStarted=step=>['pending','queued'].includes(step?.status)&&step.started_at==null&&step.completed_at==null&&step.conclusion==null;

// GitHub's runner reports "Complete job" after post-action work and orphan cleanup. The later job record
// still has to report success, but its finalization timestamp is only an upper bound on this runner work.
// Steps GitHub never recorded starting are skipped here; `unstarted` tells the caller the job ends at that bound.
function runnerFinish(job, refuse, final) {
  const start=Date.parse(job.started_at), reported=Date.parse(job.completed_at);
  if(!Number.isFinite(start)||!Number.isFinite(reported)||reported<start||!Array.isArray(job.steps))refuse();
  const last=job.steps.at(-1);
  if(!final&&(last?.name!=='Complete job'||job.steps.some(step=>step?.status!=='completed')))return {lagging:true};
  if(job.steps.length<2||last?.name!=='Complete job')refuse();
  let previousNumber=0, previousEnd=start, unstarted=false;
  for(const step of job.steps){
    if(!Number.isInteger(step?.number)||step.number<=previousNumber||(step!==last&&step.name==='Complete job'))refuse();
    previousNumber=step.number;
    if(neverStarted(step)){unstarted=true;continue;}
    const begin=Date.parse(step.started_at), end=Date.parse(step.completed_at);
    if(step.status!=='completed'||(step===last&&step.conclusion!=='success')||!Number.isFinite(begin)||!Number.isFinite(end)||
      begin<previousEnd||end<begin||end>reported)refuse();
    previousEnd=end;
  }
  return {end:previousEnd,reported,unstarted};
}

/**
 * Completed workload through each runner's final step. GitHub job finalization and observer publication are separate.
 *
 * `expected` is the lane as the caller's checkout defines it. The observer's checkout is main, so a pull request
 * that ADDS runners to the lane has more jobs than `expected`: every expected job must be there and successful,
 * and any other job must be a successful `fast (…)` workload job too, timed with the rest. A head that drops or
 * renames a job main expects is refused: the lane only shrinks in a change that lands on main first.
 *
 * Records that lag behind a completed attempt throw `RecordsLag` rather than a refusal, once nothing else is refused.
 * `final` is the read after the settle bound: a short job list is then refused as any other, and a completed job
 * whose steps never started is timed to its own `completed_at` (never earlier than a recorded step's end, so the
 * measure is the same or longer and the budget at least as strict), named in the result's `unsettled`.
 */
export function completedFastAttempt({run,jobs,repository,head,workflowId,attempt,expected,final=false}) {
  const refuse=()=>{throw new Error('Incomplete or mismatched completed fast attempt');};
  if(run.repository?.full_name!==repository||run.head_sha!==head||run.workflow_id!==workflowId||run.run_attempt!==attempt||run.event!=='pull_request'||run.path!=='.github/workflows/pr-fast.yml'||run.status!=='completed'||run.conclusion!=='success') refuse();
  if(!expected.length||new Set(expected).size!==expected.length||!Array.isArray(jobs.jobs)) refuse();
  const seen=new Set(),unsettled=[];let finish=0,recording=false;
  for(const job of jobs.jobs){
    if(job.run_id!==run.id||job.run_attempt!==attempt||job.head_sha!==head||job.status!=='completed'||job.conclusion!=='success'||!/^fast \([\w-]+\)$/.test(job.name)||seen.has(job.name))refuse();
    seen.add(job.name);
    const {end,reported,unstarted,lagging}=runnerFinish(job,refuse,final);
    if(lagging){recording=true;continue;}
    if(unstarted)unsettled.push(job.name);
    finish=Math.max(finish,unstarted?Math.max(end,reported):end);
  }
  const short=jobs.total_count<expected.length||jobs.jobs.length!==jobs.total_count||expected.some(name=>!seen.has(name));
  if(short&&final) refuse();
  if(short||recording||(unsettled.length&&!final)) throw new RecordsLag();
  const result=measureCiElapsed(attemptStart(jobs),new Date(finish).toISOString(),{lane:'pr'});
  return unsettled.length?{...result,unsettled}:result;
}
