/**
 * A TRUSTED ISSUER'S BACKEND GETS A SERVICE TOKEN FOR ONE OF ITS PEOPLE (`POST /api/auth/trusted-token`), end to end on
 * the composed host: the same signed token the browser sign-in takes, verified and applied by the same core (issuer,
 * signature, claims, the one-use jti, the person, groups and seats), answered with a configured service's short-lived
 * token for the person in the token's active group at a role they hold, never Admin. Only an issuer that opts in
 * (`"tokens": true`) and only a service that takes group principals; the browser door's Origin rule does not apply,
 * and a page may not call it.
 */
import {generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import {expect,it,onTestFinished} from 'vitest';
import {IDENTITY_INTROSPECT_PATH} from '@artifactbin/contracts/identity-service';
import {SERVICE_AUTH_HEADER} from '@artifactbin/contracts/routes';
import {createAuthComposedHost} from '@/test/helpers/auth-host';
import {AUTH_SECRET,getDb} from '@/lib/platform';
import {overrideConfig} from '@/lib/platform/config';
import {syncIdentitySettings} from '@/lib/platform/testing';
import {useAppHarness} from './harness';
import {delegatedService,serviceAudiences} from '../../auth/__tests__/helpers';

useAppHarness();
const origin='http://localhost:3000',HOST='https://host.example',WAREHOUSE='http://warehouse.localhost:7444',LEDGER='http://ledger.localhost:7445';
const SECRET='trusted-token-installation-secret',WAREHOUSE_SECRET='trusted-token-warehouse',LEDGER_SECRET='trusted-token-ledger';
const keys=generateKeyPairSync('ed25519');
const issuer=(extra:Record<string,unknown>={})=>({issuer:'backend-host',audience:'backend-app',parentGroup:'tt_parent',origins:[HOST],publicJwk:keys.publicKey.export({format:'jwk'}),...extra});
const MODEL='http://model.localhost:7446',MODEL_SECRET='trusted-token-model';
const AUDIENCES=serviceAudiences({...delegatedService('model',MODEL,MODEL_SECRET),group_principals:true},{...delegatedService('warehouse',WAREHOUSE,WAREHOUSE_SECRET),group_principals:true},delegatedService('ledger',LEDGER,LEDGER_SECRET));
const part=(value:unknown)=>Buffer.from(JSON.stringify(value)).toString('base64url');
function jwt(claims:Record<string,unknown>={},iss='backend-host'){
 const now=Math.floor(Date.now()/1000);
 const body={iss,aud:'backend-app',iat:now,exp:now+120,jti:randomUUID(),sub:'tt_person',groups:[{handle:'tt_team',name:'Team',tenancy_id:'tenant-1',parent_handles:['tt_parent']}],...claims};
 const message=part({alg:'EdDSA',typ:'JWT'})+'.'+part(body);
 return message+'.'+sign(null,Buffer.from(message),keys.privateKey).toString('base64url');
}
const sql=async<T=Record<string,unknown>>(text:string,params:unknown[]=[])=>(await (await getDb()).query<T>(text,params)).rows;

async function host(issuers:unknown[]=[issuer({tokens:true})]){
 overrideConfig({internalServiceSecret:SECRET,publicBaseUrl:origin},{APP__DEPLOYMENT_MODE:'public',IDENTITY__SERVICE_AUDIENCES:AUDIENCES});
 await syncIdentitySettings(await getDb());
 if(!(await sql("SELECT 1 FROM groups WHERE handle='tt_parent'")).length)await sql("INSERT INTO groups(id,handle,name,created_by) VALUES('grp_ttparent','tt_parent','Parent','fixture')");
 const app=await createAuthComposedHost({APP__PUBLIC_BASE_URL:origin,AUTH__SECRET:AUTH_SECRET,INTERNAL__SERVICE_SECRET:SECRET,IDENTITY__SERVICE_AUDIENCES:AUDIENCES,TRUSTED_SIGNIN__ISSUERS:JSON.stringify(issuers)});
 onTestFinished(app.close);
 /** The backend's call: JSON, no Origin, no cookie. */
 const backend=async(body:Record<string,unknown>,headers:Record<string,string>={})=>{
  const response=await app.fetch(new Request(origin+'/api/auth/trusted-token',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)}));
  return {status:response.status,cache:response.headers.get('cache-control'),cookies:response.headers.getSetCookie(),body:await response.json().catch(()=>null) as Record<string,unknown>|null};
 };
 const browser=(token:string)=>app.fetch(new Request(origin+'/api/auth/trusted-sign-in',{method:'POST',headers:{origin:HOST,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token})}));
 const introspect=async(token:string,secret:string)=>(await (await app.fetch(new Request(origin+IDENTITY_INTROSPECT_PATH,{method:'POST',headers:{'content-type':'application/json',[SERVICE_AUTH_HEADER]:secret},body:JSON.stringify({token})}))).json());
 return {app,backend,browser,introspect};
}
const team=async()=>(await sql<{id:string}>("SELECT id FROM groups WHERE handle='tt_team'"))[0]!.id;
const person=async(handle='tt_person')=>(await sql<{id:string}>('SELECT id FROM users WHERE username=$1',[handle]))[0]!.id;

it('answers a configured service\'s short-lived token for the person in the active group, at Member, with nothing cached or set',async()=>{
 const h=await host();
 const answer=await h.backend({token:jwt(),audience:'warehouse'});
 expect(answer.status,JSON.stringify(answer.body)).toBe(200);
 expect(answer.cache).toContain('no-store');
 expect(answer.cookies).toEqual([]);
 const group=await team(),userId=await person();
 expect(answer.body).toEqual({access_token:expect.stringMatching(/^vgt_/),token_type:'Bearer',expires_in:expect.any(Number),expires_at:expect.any(String),audience:'warehouse',resource:WAREHOUSE,group_id:group,group_role:'member',token_id:expect.stringMatching(/^vtk_/)});
 expect(answer.body!.expires_in).toBeLessThanOrEqual(3600);
 expect(answer.body).not.toHaveProperty('refresh_token');
 // The browser sign-in's writes: the person, the group under the ceiling with its tenancy, and a Member seat.
 expect(await sql('SELECT role FROM group_members WHERE group_id=$1 AND user_id=$2',[group,userId])).toEqual([{role:'member'}]);
 expect(await sql('SELECT tenancy_id,trusted_issuer FROM groups WHERE id=$1',[group])).toEqual([{tenancy_id:'tenant-1',trusted_issuer:'backend-host'}]);
 // The service sees the person acting in that one group at that role, exactly as an exchanged group sign-in of theirs.
 const seen=await h.introspect(String(answer.body!.access_token),WAREHOUSE_SECRET);
 expect(seen).toEqual({active:true,principal_kind:'group',user_id:userId,token_id:answer.body!.token_id,scopes:[],audience:WAREHOUSE,
  expires_at:answer.body!.expires_at,parent:{kind:'token',id:expect.any(String)},group_id:group,group_role:'member',issued_by:userId,trusted_issuer:'backend-host'});
 // The issuance is in the events log under the answer's token id, naming the issuer, never the token.
 const minted=async()=>sql<{subject_kind:string;subject_id:string;payload:Record<string,unknown>}>("SELECT subject_kind,subject_id,payload FROM events.events WHERE verb='minted' AND object_kind='token' AND object_id=$1",[answer.body!.token_id]);
 await expect.poll(minted).toEqual([{subject_kind:'user',subject_id:userId,payload:{trusted_issuer:'backend-host',user_id:userId,group_id:group,group_role:'member',service:'warehouse',parent_id:seen.parent.id}}]);
 expect(JSON.stringify(await minted())).not.toContain(String(answer.body!.access_token).slice(4,40));
 // Another service learns nothing from it, and it is no bearer at this installation's own API.
 expect(await h.introspect(String(answer.body!.access_token),LEDGER_SECRET)).toEqual({active:false});
 const api=await h.app.fetch(new Request(origin+'/api/artifacts',{headers:{authorization:`Bearer ${answer.body!.access_token}`}}));
 expect(api.status).toBe(401);
});

it('spends the token once across both doors, and an email subject works as at sign-in',async()=>{
 const h=await host();
 const first=jwt({sub:'tt_backend@example.test'});
 expect((await h.backend({token:first,audience:'warehouse'})).status).toBe(200);
 expect((await h.browser(first)).status).toBe(401);
 expect(await h.backend({token:first,audience:'warehouse'})).toMatchObject({status:401,body:{error:'replayed_token'}});
 const second=jwt({sub:'tt_backend@example.test'});
 expect((await h.browser(second)).status).toBe(303);
 expect(await h.backend({token:second,audience:'warehouse'})).toMatchObject({status:401,body:{error:'replayed_token'}});
});

it('selects email for model tokens, isolates a colliding handle and scopes each token to its signed active group',async()=>{
 const h=await host();
 const original=await h.backend({token:jwt(),audience:'model'});
 expect(original.status).toBe(200);
 const originalId=await person(),group=await team();
 await sql("UPDATE group_members SET role='admin' WHERE group_id=$1 AND user_id=$2",[group,originalId]);
 const email='model-reader@example.test';
 const claims={sub:email,previous_handle:'tt_person'};
 const [issued,browser]=await Promise.all([
  h.backend({token:jwt(claims),audience:'model'}),
  h.browser(jwt({...claims,sub:email.toUpperCase()})),
 ]);
 expect(issued.status).toBe(200);
 expect(browser.status).toBe(303);
 const profiles=await sql<{id:string;username:string}>('SELECT id,username FROM users WHERE email=$1',[email]);
 expect(profiles).toEqual([{id:expect.any(String),username:expect.stringMatching(/^model_reader_[a-z0-9]{4}$/)}]);
 const id=profiles[0]!.id;
 expect(id).not.toBe(originalId);
 const access=String(issued.body!.access_token);
 expect(await h.introspect(access,MODEL_SECRET)).toMatchObject({active:true,issued_by:id,user_id:id,group_id:group,group_role:'member',audience:MODEL});
 expect(await h.introspect(access,WAREHOUSE_SECRET)).toEqual({active:false});
 expect(await h.backend({token:jwt(claims),audience:'model',role:'editor'})).toMatchObject({status:403,body:{error:'group_level_not_held'}});
 const existing=await h.backend({token:jwt({...claims,username:'free_suggestion'}),audience:'model'});
 expect(existing.status).toBe(200);
 expect(await h.introspect(String(existing.body!.access_token),MODEL_SECRET)).toMatchObject({issued_by:id});
 const refusedEmail='refused-model-reader@example.test';
 for(const invalid of [{aud:'wrong-audience'}, {groups:[{handle:'tt_parent',tenancy_id:'tenant-1',parent_handles:['tt_parent']}]}]){
  const denied=await h.backend({token:jwt({...claims,...invalid,sub:refusedEmail}),audience:'model'});
  expect(denied.status).toBe(401);
  expect(denied.body).not.toHaveProperty('access_token');
 }
 expect(await sql('SELECT id FROM users WHERE email=$1',[refusedEmail])).toEqual([]);
 expect(await person()).toBe(originalId);
});

it('remembers a spent token in the database, not the process: a restarted or second host sharing it refuses the replay at either door',async()=>{
 const first=await host(),token=jwt({sub:'tt_replica@example.test'});
 expect((await first.backend({token,audience:'warehouse'})).status).toBe(200);
 // Another host process over the same database (a replica, or this one restarted): its own verifier, empty memory.
 const second=await host();
 expect(await second.backend({token,audience:'warehouse'})).toMatchObject({status:401,body:{error:'replayed_token'}});
 expect((await second.browser(token)).status).toBe(401);
 // Kept until the token can no longer be accepted (its exp plus the grace), whatever the process.
 const [kept]=await sql<{until:boolean}>("SELECT expires_at>=to_timestamp($1) AS until FROM auth.credentials WHERE kind='trusted_sign_in' ORDER BY expires_at DESC LIMIT 1",[JSON.parse(Buffer.from(token.split('.')[1]!,'base64url').toString()).exp]);
 expect(kept?.until).toBe(true);
});

it('is only for an issuer that opts in, and refuses before spending the token',async()=>{
 expect(await (await host([issuer()])).backend({token:jwt(),audience:'warehouse'})).toMatchObject({status:404,body:{error:'not_found'}});
 const h=await host([issuer({tokens:true}),issuer({issuer:'browser-only'})]);
 const token=jwt({},'browser-only');
 expect(await h.backend({token,audience:'warehouse'})).toMatchObject({status:403,body:{error:'tokens_not_enabled'}});
 expect((await h.browser(token)).status).toBe(303);
 await expect(h.app.fetch(new Request(origin+'/api/auth/trusted-token',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}))).resolves.toHaveProperty('status',400);
});

it('reuses the person\'s live sign-in for the group and role, and mints again once it stops being live',async()=>{
 const h=await host();
 const signIns=async()=>sql<{id:string}>('SELECT id FROM tokens WHERE group_id=$1 AND issued_by=$2 AND deleted_at IS NULL',[await team(),await person()]);
 const first=await h.backend({token:jwt(),audience:'warehouse'});
 const second=await h.backend({token:jwt(),audience:'warehouse'});
 expect([first.status,second.status]).toEqual([200,200]);
 const [kept]=await signIns();
 expect(await signIns()).toEqual([kept]);
 // A reused sign-in's issuance is recorded too, each under its own token id.
 await expect.poll(async()=>(await sql("SELECT count(*)::int AS n FROM events.events WHERE verb='minted' AND object_id = ANY($1) AND payload->>'parent_id'=$2",[[first.body!.token_id,second.body!.token_id],kept!.id]))[0]).toEqual({n:2});
 expect((await h.introspect(String(second.body!.access_token),WAREHOUSE_SECRET)).parent).toEqual({kind:'token',id:kept!.id});
 await sql('UPDATE tokens SET deleted_at=now() WHERE id=$1',[kept!.id]);
 expect(await h.introspect(String(second.body!.access_token),WAREHOUSE_SECRET)).toEqual({active:false});
 const third=await h.backend({token:jwt(),audience:'warehouse'});
 expect(third.status).toBe(200);
 const [renewed]=await signIns();
 expect(renewed!.id).not.toBe(kept!.id);
 expect((await h.introspect(String(third.body!.access_token),WAREHOUSE_SECRET)).parent).toEqual({kind:'token',id:renewed!.id});
});

it('refuses an unknown or group-refusing service, Admin, a page and a non-JSON body, all before spending the token',async()=>{
 const h=await host();
 const token=jwt();
 expect(await h.backend({token,audience:'nowhere'})).toMatchObject({status:400,body:{error:'invalid_audience'}});
 expect(await h.backend({token})).toMatchObject({status:400,body:{error:'invalid_audience'}});
 expect(await h.backend({token,audience:'ledger'})).toMatchObject({status:403,body:{error:'group_principals_not_accepted'}});
 expect(await h.backend({token,audience:'warehouse',role:'admin'})).toMatchObject({status:400,body:{error:'invalid_role'}});
 expect(await h.backend({token,audience:'warehouse',role:'owner'})).toMatchObject({status:400,body:{error:'invalid_role'}});
 expect(await h.backend({token,audience:'warehouse'},{'sec-fetch-site':'cross-site'})).toMatchObject({status:403,body:{error:'page_context_refused'}});
 const form=await h.app.fetch(new Request(origin+'/api/auth/trusted-token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token,audience:'warehouse'})}));
 expect(form.status).toBe(415);
 expect((await h.backend({token,audience:'warehouse'})).status).toBe(200);
});

it('never answers above the role the person holds in the active group',async()=>{
 const h=await host();
 expect(await h.backend({token:jwt(),audience:'warehouse',role:'editor'})).toMatchObject({status:403,body:{error:'group_level_not_held'}});
 await sql("UPDATE group_members SET role='admin' WHERE group_id=$1 AND user_id=$2",[await team(),await person()]);
 const editor=await h.backend({token:jwt(),audience:'warehouse',role:'editor'});
 expect(editor).toMatchObject({status:200,body:{group_role:'editor'}});
 expect(await h.introspect(String(editor.body!.access_token),WAREHOUSE_SECRET)).toMatchObject({active:true,group_role:'editor'});
});

it('needs an active group, and a signature from the issuer',async()=>{
 const h=await host();
 expect(await h.backend({token:jwt({groups:[]}),audience:'warehouse'})).toMatchObject({status:403,body:{error:'active_group_required'}});
 const forged=jwt().replace(/\.[^.]+$/,'.'+Buffer.alloc(64).toString('base64url'));
 expect(await h.backend({token:forged,audience:'warehouse'})).toMatchObject({status:401,body:{error:'invalid_token'}});
});
