/**
 * AN AGENT READS BACK WHAT IT JUST WROTE (`GET /a/<id>/raw`, lib/document-serving/raw.server), through the real identity
 * host in front of the app: a person's OAuth access token (audience-scoped: the identity host's `tokenFitsRequest`) and a
 * group sign-in each create or replace a private page and read its source back at once. The raw door is one of the
 * reader's read adapters the identity host admits a bearer to, beside download and export; the reader's own page beside
 * it never is.
 */
import {expect,it} from 'vitest';
import {useAppHarness} from './harness';
import {composed,origin,page,useGroupPrincipalHost,world} from './group-principal-fixture';

useAppHarness();
useGroupPrincipalHost();

const raw=async(host:Awaited<ReturnType<typeof composed>>,path:string,token:string)=>{
 const response=await host.fetch(new Request(origin+path,{headers:{authorization:`Bearer ${token}`}}));
 return {status:response.status,text:await response.text()};
};

it('a person\'s token reads a private page\'s source right after creating it and after replacing it',async()=>{
 const host=await composed(),{ada}=await world(host,false);
 const made=await host.call('POST','/api/artifacts',ada.token,{title:'Fresh page',html:page('Fresh page'),visibility:'private'});
 expect(made.status).toBe(201);
 const id=String(made.body!.id);
 const created=await raw(host,`/a/${id}/raw`,ada.token);
 expect(created.status,created.text.slice(0,120)).toBe(200);
 expect(created.text).toContain('Body of Fresh page');
 const read=await host.call('GET',`/api/artifacts/${id}`,ada.token);
 expect(read.status).toBe(200);
 const replacing=await host.call('PUT',`/api/artifacts/${id}`,ada.token,{html:page('Replaced page'),expectedVersion:read.body?.version,expectedState:read.body?.state});
 expect(replacing.status,JSON.stringify(replacing.body)).toBe(200);
 const replaced=await raw(host,`/a/${id}/raw`,ada.token);
 expect(replaced.status).toBe(200);
 expect(replaced.text).toContain('Body of Replaced page');
 // Someone the page is not shared with still gets the uniform 404, token or not.
 const eve=await host.signIn('mxmx_test_ga_eve@example.test');
 expect((await raw(host,`/a/${id}/raw`,eve.token)).status).toBe(404);
 // The bearer reaches the raw door only: the reader's page beside it is the browser's, where a bearer is no one.
 const shell=await raw(host,`/a/${id}`,ada.token);
 expect(shell.text).not.toContain('Body of Replaced page');
});

it('a group\'s sign-in reads the source of a page it wrote in its group, and of one its members read',async()=>{
 const host=await composed(),{eve,team,pages}=await world(host);
 const agent=await eve.asGroup(team.id,'editor');
 const made=await host.call('POST','/api/artifacts',agent.token,{title:'Agent page',html:page('Agent page'),destination:{type:'group',id:team.id},visibility:'private'});
 expect(made.status,JSON.stringify(made.body)).toBe(201);
 const own=await raw(host,`/a/${String(made.body!.id)}/raw`,agent.token);
 expect(own.status,own.text.slice(0,120)).toBe(200);
 expect(own.text).toContain('Body of Agent page');
 expect((await raw(host,`/a/${pages.team}/raw`,agent.token)).text).toContain('Body of Team page');
 // A page of the group's parent it may not read: the same 404 as one that does not exist.
 expect((await raw(host,`/a/${pages.personal}/raw`,agent.token)).status).toBe(404);
});
