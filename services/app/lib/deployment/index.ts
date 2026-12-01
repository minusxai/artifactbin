import {canUseDeploymentIdentity,noteActingDecision,type ActingGrant} from '../accounts';
import {readerRoleSql,groupReachSql,recordGroupChanges,recordGroupMutation} from '../groups';
import {validateDefaultConnection} from '../connections';
/** Durable company bootstrap and admission. All state transitions hold the singleton row lock. */
import type {ArtifactDestination, DeploymentState, GroupSummary} from '@artifactbin/contracts/groups';
import type {Queryable} from '@artifactbin/contracts/db';
import { getDb, deploymentConfig, loginLink, embedTrustedOrigins, env, serviceAudiences, services } from '../platform';
import {admissionPolicyOf} from '@artifactbin/auth';
import {datasetsOwnConnections,groupTrustApprovalsEnabled,liveRefreshSeconds} from '../platform';
interface State {owner_user_id:string|null;default_group_id:string|null;setup_complete:boolean}
const ID='company';
export class DeploymentError extends Error {constructor(public code:string,public status:number,message:string){super(message);}}
/** Run at boot (server.ts): a refused setting stops the start with its name. */
export function validateDeploymentConfiguration():void {
 serviceAudiences();embedTrustedOrigins();loginLink();
 // DATASETS__DEFAULT_CONNECTION (lib/connections): here too, so a downstream composition refuses a bad value at boot.
 validateDefaultConnection();
 const config=deploymentConfig(),policy=admissionPolicyOf({},(_source,key)=>{const [module,name]=key.split('__');return env(module!,name!);});
 if(config.mode==='company'&&!policy.matches(config.ownerEmail!))throw new Error('APP__DEPLOYMENT_OWNER_EMAIL must match AUTH__ALLOWED_EMAIL_PATTERNS.');
 groupTrustApprovalsEnabled();datasetsOwnConnections();liveRefreshSeconds();
}
async function state(db:Queryable,lock=false):Promise<State> {
 await db.query('INSERT INTO deployment_state(id) VALUES ($1) ON CONFLICT DO NOTHING',[ID]);
 return (await db.query<State>('SELECT owner_user_id,default_group_id,setup_complete FROM deployment_state WHERE id=$1'+(lock?' FOR UPDATE':''),[ID])).rows[0]!;
}
/**
 * The live group and the reader's role in it (lib/groups `readerRoleSql`: admin through an ancestor counts; acting, the
 * acting role on the acting group alone), read at decision time (identity rows are never locked here).
 */
async function group(db:Queryable,id:string|null,userId:string|null,acting?:ActingGrant|null):Promise<GroupSummary|null> {
 if(!id)return null;
 if(acting)noteActingDecision('group',id);
 return (await db.query<GroupSummary>(`SELECT g.id,g.handle,g.name,g.description,g.parent_id,${readerRoleSql('$2',acting?{group:'$2',role:acting.role}:null)} AS role FROM groups g WHERE g.id=$1 AND g.deleted_at IS NULL`,[id,acting?acting.groupId:userId])).rows[0]??null;
}
export async function getDeploymentState(userId:string|null,acting?:ActingGrant|null):Promise<DeploymentState> {
 const {mode}=deploymentConfig(),login_sso=loginLink();
 const info=login_sso?{mode,login_sso}:{mode};
 if(mode==='public')return {...info,setup_complete:true,is_owner:false,default_group:null};
 const db=await getDb(),s=await state(db),default_group=await group(db,s.default_group_id,userId,acting);
 return {...info,setup_complete:s.setup_complete&&!!default_group,is_owner:!!userId&&s.owner_user_id===userId,default_group};
}
export async function getDeploymentDefaultDestination():Promise<ArtifactDestination|undefined> {
 const s=await getDeploymentState(null);
 if(s.mode==='public')return undefined;
 if(!s.setup_complete||!s.default_group)throw new DeploymentError('default_group_unavailable',409,'Default group unavailable; deployment owner must confirm a group they administer.');
 return {type:'group',id:s.default_group.id};
}
export async function setupDeployment(userId:string,groupId:string,acting?:ActingGrant|null):Promise<DeploymentState> {
 if(deploymentConfig().mode!=='company')throw new DeploymentError('company_required',400,'Company deployment required');
 const db=await getDb();await db.transaction(async tx=>{
  const s=await state(tx,true);if(s.owner_user_id!==userId)throw new DeploymentError('deployment_owner_required',403,'Deployment owner required');
  const g=await group(tx,groupId,userId,acting);if(g?.role!=='admin')throw new DeploymentError('default_group_unavailable',403,'Default group requires Admin membership');
  if(g.parent_id)throw new DeploymentError('default_group_unavailable',409,'Choose a group with no parent for company setup');
  if(s.setup_complete&&s.default_group_id===groupId)return;
  await tx.query('UPDATE deployment_state SET default_group_id=$2,setup_complete=true WHERE id=$1',[ID,groupId]);
  if(s.setup_complete)await recordGroupMutation(tx,userId,groupId,'company_default_changed',{previous_default_group_id:s.default_group_id});
 });return getDeploymentState(userId,acting);
}
/**
 * The verdict a plain read already settles, or undefined when only the writing path can decide. Every
 * authenticated request in a non-public deployment asks, and nearly all are people already admitted (or
 * plainly refused), so they must not queue on the one `deployment_state` lock. Only first-owner binding and
 * admitting a new member write, and those still take it. A refusal read without the lock can lose a race
 * with a concurrent admission by at most one request; root removal is reflected by the live identity check.
 */
async function settledAdmission(db:Queryable,identity:{userId:string;emailVerified?:boolean},email:string|undefined,config:ReturnType<typeof deploymentConfig>,matches:(email:string)=>boolean):Promise<boolean|undefined> {
 const s=(await db.query<State>('SELECT owner_user_id,default_group_id,setup_complete FROM deployment_state WHERE id=$1',[ID])).rows[0];
 if(!s)return undefined;
 if(s.owner_user_id===identity.userId)return true;
 if(await canUseDeploymentIdentity(identity.userId,db))return true;
 if(!email||identity.emailVerified!==true)return false;
 if(!s.owner_user_id&&email===config.ownerEmail&&matches(email))return undefined;
 if(!s.setup_complete||!matches(email))return false;
 return undefined;
}
/**
 * Admission for a request's person. A person a configured trusted issuer just signed in (`trustedIssuer`, set only
 * after its token verified) is admitted once setup is complete. Identity writes group memberships
 * in the same sign-in transaction. Their address is never matched against the company's patterns.
 */
export async function admitDeploymentIdentity(identity:{userId:string;email?:string;emailVerified?:boolean;trustedIssuer?:string},signInTx?:Queryable):Promise<boolean> {
 const config=deploymentConfig();if(config.mode==='public')return true;
 if(identity.trustedIssuer){
  const admit=async(tx:Queryable)=>{
   if(await canUseDeploymentIdentity(identity.userId,tx))return true;
   if(!(await state(tx,true)).setup_complete)return false;
   await tx.query('INSERT INTO deployment_members(user_id) VALUES ($1) ON CONFLICT DO NOTHING',[identity.userId]);return true;
  };
  return signInTx ? admit(signInTx) : (await getDb()).transaction(admit);
 }
 const policy=admissionPolicyOf({},(_source,key)=>{const [module,name]=key.split('__');return env(module!,name!);});
 const email=identity.email?.trim().toLowerCase(),db=await getDb();
 const settled=await settledAdmission(db,identity,email,config,e=>policy.matches(e));
 if(settled!==undefined)return settled;
 const decided=await db.transaction(async tx=>{
  const s=await state(tx,true);
  if(s.owner_user_id===identity.userId)return true;
  if(await canUseDeploymentIdentity(identity.userId,tx))return true;
  if(!email||identity.emailVerified!==true)return false;
  if(!s.owner_user_id&&email===config.ownerEmail&&policy.matches(email)){
   await tx.query('UPDATE deployment_state SET owner_user_id=$2 WHERE id=$1',[ID,identity.userId]);
   await tx.query('INSERT INTO deployment_members(user_id) VALUES ($1) ON CONFLICT DO NOTHING',[identity.userId]);return true;
  }
  if(!s.setup_complete||!policy.matches(email)||!s.default_group_id||!await group(tx,s.default_group_id,null))return false;
  const revoked=(await tx.query('SELECT 1 FROM users WHERE id=$1 AND deployment_admission_revoked',[identity.userId])).rows.length>0;
  // A returning account needs a new invitation to the root, even during a migration with a nested default.
  const root=revoked?(await tx.query<{id:string}>(`SELECT g.id FROM groups g
   WHERE g.parent_id IS NULL AND g.id IN (${groupReachSql('$1')})`,[s.default_group_id])).rows[0]?.id:null;
  return {groupId:root??s.default_group_id};
 });
 if(typeof decided==='boolean')return decided;
 // Joining the default group is the identity module's write, after this transaction (never inside it); the admission
 // row follows once it succeeded. A root removal racing this insert still wins through the identity revocation flag.
 const admitted=await services().identity.admitToGroup({userId:identity.userId,email:email!,groupId:decided.groupId,inviteOnly:policy.inviteOnly});
 if(!admitted.admitted)return false;
 await recordGroupChanges(admitted.changes);
 await db.query('INSERT INTO deployment_members(user_id) VALUES ($1) ON CONFLICT DO NOTHING',[identity.userId]);
 return true;
}
