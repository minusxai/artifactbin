/**
 * ACTING CANNOT BE BYPASSED BY A NEW CALL (contracts acting). The person's REAL group role is read by a handful of
 * helpers and SQL fragments; a request acting in one group (as a Member or an Admin) must reach each of them only where its acting
 * rule has been applied (lib/groups `actorGroupRole`, lib/artifact-access acting facts and scopes) or where acting has
 * already been refused (group writes: lib/groups `actingGroupWriteRefusal`). This test pins every use in the app, file
 * by file and count by count, with why each is safe: a use added, moved or removed fails it until it is reviewed for
 * acting and the list below updated with its reason.
 */
import {readFileSync} from 'node:fs';
import {relative} from 'node:path';
import {describe,expect,it} from 'vitest';
import {APP_ROOT,codeOf,sourceFiles} from '@/test/helpers/source-files';

/** Reads of a person's real group standing: role helpers and the SQL that spells it. */
const PRIMITIVES:Record<string,RegExp>={
 groupAdminSql:/\bgroupAdminSql\(/g,effectiveRoleSql:/\beffectiveRoleSql\(/g,group_admins:/\bgroup_admins\b/g,reachedGroupsSql:/\breachedGroupsSql\(/g,
 getGroupRole:/\bgetGroupRole\(/g,EDITOR_GROUPS_SQL:/\bEDITOR_GROUPS_SQL\b/g,group_members:/\bgroup_members\b/g,groupMemberPredicate:/\bgroupMemberPredicate\(/g,
 SHARE_PREDICATE:/\bSHARE_PREDICATE\(/g,GROUP_SHARE_PREDICATE:/\bGROUP_SHARE_PREDICATE\(/g,
 // Acting-aware only when the caller passes the acting grant on.
 listGroups:/\blistGroups\(/g,getGroupDetail:/\bgetGroupDetail\(/g,searchGroupMembers:/\bsearchGroupMembers\(/g,
};
type Uses=Partial<Record<keyof typeof PRIMITIVES,number>>;
/** Every file that uses one, what it uses, and why acting cannot pass through it. */
const REVIEWED:Record<string,{uses:Uses;why:string}>={
 'lib/groups/hierarchy.ts':{uses:{group_admins:1,group_members:2},why:'defines the fragments'},
 'lib/groups/index.ts':{uses:{groupAdminSql:1,effectiveRoleSql:3,group_admins:2,getGroupRole:9,group_members:6,listGroups:1,getGroupDetail:1,searchGroupMembers:1},
  why:'defines the role helpers; readers take the acting grant (`readerRoleSql`, `actorGroupRole`, `actingRoleOn`); group writes and Admin reads are decided for the acting seat before they run, the real role read only to say whether acting refused them'},
 'lib/artifact-access/access-facts.ts':{uses:{group_admins:2,reachedGroupsSql:5,getGroupRole:2,EDITOR_GROUPS_SQL:3,group_members:3},why:'the person facts; acting replaces every group fact (`actingFacts`), its group shares bounded by the person\'s own reach'},
 'lib/artifact-access/scopes.ts':{uses:{groupAdminSql:2,reachedGroupsSql:3,groupMemberPredicate:5,SHARE_PREDICATE:1,GROUP_SHARE_PREDICATE:3},why:'the person scopes; acting takes `actingScope` and the acting predicates, bounded by the person\'s own reach'},
 'lib/artifact-access/grants.ts':{uses:{EDITOR_GROUPS_SQL:2},why:'acting reads its editor groups from its facts'},
 'lib/artifacts/store.ts':{uses:{groupAdminSql:1,group_members:1,groupMemberPredicate:1,SHARE_PREDICATE:1},why:'the listing takes the acting predicates when acting'},
 'lib/artifacts/sharing.ts':{uses:{group_admins:1,group_members:1},why:'acting: no query approvals, roles shown for the acting group alone'},
 'lib/artifacts/transfer.ts':{uses:{group_members:1},why:'mail recipients of a group, not the reader'},
 'lib/connections/index.ts':{uses:{group_admins:1,group_members:1,listGroups:1},why:'acting viewers take the acting group alone'},
 'lib/operations/groups.ts':{uses:{listGroups:1,getGroupDetail:2,searchGroupMembers:1},why:'each passes the acting grant on'},
 'lib/query-approvals/index.ts':{uses:{group_admins:4,group_members:3},why:'the approver\'s standing (never the reader\'s), or Admin decisions that refuse acting'},
 'lib/trust/group-trust.ts':{uses:{group_admins:1,reachedGroupsSql:1,getGroupRole:1},why:'reads take the acting grant; writes are refused while acting by their route'},
 'lib/workspace/home.ts':{uses:{getGroupDetail:1},why:'passes the acting grant on'},
 'app/api/page/profile/[user]/[[...path]]/route.ts':{uses:{getGroupDetail:1},why:'passes the acting grant on'},
 'lib/authentication/request-identity.ts':{uses:{getGroupRole:1},why:'the acting reach check itself'},
 'server/acting-admission.ts':{uses:{getGroupRole:1},why:'the counterfactual a refusal is compared with'},
 'lib/platform/identity-host.ts':{uses:{group_admins:1},why:'the boot check that the view exists'},
};

/** The app's server-side source (its routes, libraries and server), comments removed: prose is not a read. */
const sources=():string[]=>['app','lib','server'].flatMap(dir=>sourceFiles(`${APP_ROOT}/${dir}`,{extensions:/\.(ts|tsx|mjs)$/}));

describe('every read of a person\'s real group role is reviewed for acting',()=>{
 it('matches the reviewed list exactly',()=>{
  const found:Record<string,Uses>={};
  const scanned=sources();
  // The walk found what it judges: the module that defines the helpers is in it.
  expect(scanned.map(file=>relative(APP_ROOT,file))).toContain('lib/groups/index.ts');
  for(const path of scanned){
   const file=relative(APP_ROOT,path),text=codeOf(readFileSync(path,'utf8'));
   for(const [name,pattern] of Object.entries(PRIMITIVES)){
    const count=text.match(pattern)?.length??0;
    if(count)(found[file]??={})[name]=count;
   }
  }
  expect(found,'a new or changed read of a real group role: apply acting there (or refuse it), then list it with why').toEqual(Object.fromEntries(Object.entries(REVIEWED).map(([file,{uses}])=>[file,uses])));
 });
});
