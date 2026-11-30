/**
 * AN AGENT SIGNED IN AS A GROUP PUBLISHES THROUGH THE SKILL (scripts/publish.mjs, server/group-admission): with the
 * group's sign-in mounted as a host mounts it (`group-<id>.env`, no refresh lines, ARTIFACTBIN_AS_GROUP set), at editor
 * level it creates a page with a CSV dependency in its group without looking the group up (a route it may not call),
 * and replaces it (a CSV with a write policy stays its owner's to replace); --personal or another group is refused before any request, a member-level sign-in is refused in
 * plain words, and auth.mjs status reports the mounted sign-in as the group's.
 */
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect,it,onTestFinished} from 'vitest';
import {tempDir} from '@artifactbin/test-support/temp-dir';
import {publishCommand} from '../skills/artifactbin/scripts/toolbox-publish.mjs';
import {statusGrant} from '../skills/artifactbin/scripts/toolbox-auth-grants.mjs';
import {saveCredentials} from '../skills/artifactbin/scripts/toolbox-platform.mjs';
import {useAppHarness} from './harness';
import {composed,origin,sql,useGroupPrincipalHost,world} from './group-principal-fixture';
useAppHarness();
useGroupPrincipalHost();

const PAGE=`<!doctype html><html><head><title>Weekly rows</title>
<link rel="af-dataset" data-af-name="rows" href="./rows.csv">
</head><body><h1>Weekly rows</h1><p>Rows published by the group's agent.</p></body></html>
`;

async function agentHome(host:Awaited<ReturnType<typeof composed>>,token:string,group:string,role:'member'|'editor'){
 const dir=await tempDir('group-publish-',onTestFinished),home=path.join(dir,'home'),project=path.join(dir,'project');
 await mkdir(project);
 await saveCredentials({server:origin,token,group,groupRole:role,expiresAt:Date.now()+3600_000},home);
 await writeFile(path.join(project,'rows.csv'),'week,amount\n2026-11-02,10\n2026-11-09,12\n');
 await writeFile(path.join(project,'page.html'),PAGE);
 const env={ARTIFACTBIN_HOME:home,ARTIFACTBIN_URL:origin,ARTIFACTBIN_AS_GROUP:group};
 const fetcher=(url:string,init:RequestInit)=>host.fetch(new Request(url,init));
 return {env,fetcher,file:path.join(project,'page.html'),home,options:{env,fetcher,log:()=>{}}};
}

it('at editor level publishes a page with a CSV dependency into its group via publish.mjs, and replaces it',async()=>{
 const host=await composed(),{eve,team}=await world(host,false);
 const editor=await eve.asGroup(team.id,'editor'),agent=await agentHome(host,editor.token,team.id,'editor');
 const status=await statusGrant({server:origin,root:agent.home,shared:await import('../skills/artifactbin/scripts/toolbox-platform.mjs'),env:agent.env,fetcher:agent.fetcher,audience:undefined,group:team.id,actsAs:(saved:{groupRole?:string}|null)=>({group:team.id,level:saved?.groupRole})});
 expect(status).toMatchObject({authenticated:true,actsAs:{group:team.id,level:'editor'},refresh:'none',source:'private-store'});
 // Its own group by ID, or no destination at all: both go to the group, with no group lookup.
 const made=await publishCommand({values:{create:true,group:team.id},positionals:[agent.file]},agent.options);
 const owned=async(id:string)=>(await sql<{group_id:string|null;user_id:string|null}>('SELECT group_id,user_id FROM artifacts WHERE id=$1',[id]))[0];
 expect(await owned(made.id)).toEqual({group_id:team.id,user_id:null});
 const page=await host.call('GET',`/api/artifacts/${made.id}`,editor.token);
 const csv=(page.body!.dependencyReceipts as {path:string;id:string;kind:string}[]).find(receipt=>receipt.path==='rows.csv')!;
 expect(csv).toMatchObject({kind:'dataset'});
 expect(await owned(csv.id)).toEqual({group_id:team.id,user_id:null});
 // Replaced in place, keeping its CSV.
 await writeFile(agent.file,(await readFile(agent.file,'utf8')).replace('Rows published','Rows republished'));
 expect(await publishCommand({values:{},positionals:[agent.file]},agent.options)).toMatchObject({id:made.id,version:2});
 expect((await host.call('GET',`/api/artifacts/${made.id}`,editor.token)).body!.html).toContain('Rows republished');
 // A CSV carrying a write policy is replaced only by its owner (the group's Admins), never by a sign-in that owns nothing.
 await writeFile(path.join(path.dirname(agent.file),'rows.csv'),'week,amount\n2026-11-02,10\n2026-11-09,12\n2026-11-16,15\n');
 await expect(publishCommand({values:{},positionals:[agent.file]},agent.options)).rejects.toMatchObject({code:'dependency_publication_incomplete',details:{details:['policy_locked']}});
 await writeFile(agent.file,PAGE);
 const second=await publishCommand({values:{create:true},positionals:[agent.file]},agent.options);
 expect(await owned(second.id)).toEqual({group_id:team.id,user_id:null});
 // Elsewhere is refused before any request, in words that name the way out.
 for(const values of [{create:true,personal:true},{create:true,group:'ga_team'}])
  await expect(publishCommand({values,positionals:[agent.file]},agent.options)).rejects.toMatchObject({code:'group_destination_refused',exit:2});
});

it('at member level is refused in plain words: a group sign-in publishes at editor level',async()=>{
 const host=await composed(),{eve,team}=await world(host,false);
 const member=await eve.asGroup(team.id,'member'),agent=await agentHome(host,member.token,team.id,'member');
 const refused={code:'group_publish_refused',exit:3,message:expect.stringContaining('at a level that cannot publish')};
 await expect(publishCommand({values:{create:true},positionals:[agent.file]},agent.options)).rejects.toMatchObject(refused);
 // A page with no dependency is refused by the create itself (403), in the same words.
 await writeFile(agent.file,PAGE.replace(/<link rel="af-dataset"[^>]*>\n/,''));
 await expect(publishCommand({values:{create:true,group:team.id},positionals:[agent.file]},agent.options)).rejects.toMatchObject(refused);
 expect(await sql('SELECT id FROM artifacts WHERE group_id=$1',[team.id])).toEqual([]);
});
