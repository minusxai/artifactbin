/**
 * Local operator for administrators: makes the files existing pages published follow their page (lib/artifacts
 * follows-migration). Two steps, in order, each a separate run:
 *   split  — every page that shares a file with another live page (or names one stored under another owner) gets its
 *            own copy, same stored bytes, and its head re-pointed at it (lib/publish `splitSharedPageFiles`);
 *   follow — every file exactly one live page names, stored under that page's owner, follows the page.
 * Default dry run; only --apply commits, one page or file per transaction, each recorded in
 * `page_file_follow_migrations`. Idempotent. Output: aggregate counts only (no ids, titles or content).
 */
import {getDb} from '../lib/platform';
import {followPageFile,pageFiles} from '../lib/artifacts';
import {splitSharedPageFiles} from '../lib/publish';
const args=process.argv.slice(2),step=args[0],apply=args.includes('--apply');
if(!['split','follow'].includes(step??'')||args.slice(1).some(arg=>arg!=='--apply'))throw new Error('Usage: tsx services/app/scripts/migrate-page-file-followers.ts split|follow [--apply]');
const db=await getDb();
if(step==='split'){
 const result=await splitSharedPageFiles({apply});
 console.log(JSON.stringify({step,...result}));
 process.exitCode=result.counts.refused?1:0;
}else{
 const files=await pageFiles();
 const counts:Record<string,number>={};
 for(const file of files){
  let result:string;
  // Fixed categories only: an error's message can carry authored data.
  try{result=await followPageFile(file,{apply});}catch{result='refused';}
  counts[result]=(counts[result]??0)+1;
 }
 console.log(JSON.stringify({step,apply,candidates:files.length,counts}));
 process.exitCode=counts.refused?1:0;
}
await db.close();
