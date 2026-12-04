/**
 * Local operator for administrators: gives every older dataset file (a `dataset_images` row with no follower) its file
 * artifact following the dataset (lib/document-data `migrateDatasetFile`). Default dry run; only --apply commits, one row
 * per transaction, each recorded in `dataset_file_migrations`. Idempotent: a mapped row is skipped. Output: counts only.
 */
import {getDb} from '../lib/platform';
import {migrateDatasetFile} from '../lib/document-data';
const apply=process.argv.slice(2).includes('--apply');
if(process.argv.slice(2).some(arg=>arg!=='--apply'))throw new Error('Usage: tsx services/app/scripts/migrate-dataset-files.ts [--apply]');
const db=await getDb();
const ids=(await db.query<{id:string}>('SELECT id FROM dataset_images WHERE artifact_id IS NULL ORDER BY created_at, id')).rows.map(row=>row.id);
const counts:Record<string,number>={};
for(const id of ids){
 let result:string;
 // Fixed categories only: an error's message can carry authored data.
 try{result=await migrateDatasetFile(id,{apply});}catch{result='refused';}
 counts[result]=(counts[result]??0)+1;
}
console.log(JSON.stringify({apply,candidates:ids.length,counts}));
process.exitCode=counts.refused?1:0;
await db.close();
