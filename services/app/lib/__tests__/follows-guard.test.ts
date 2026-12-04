/**
 * FOLLOWS CANNOT BE BYPASSED BY A NEW READ (lib/artifact-access leader). A follower's own access columns are kept but
 * superseded by its leader's, so any code that reads `visibility`, `link_role` or the owner columns of `artifacts` rows
 * directly, decides as a row's author (`writerFor`) or creating token (`holdsCreatingToken`), or reads or writes
 * `leader_id`, must either go through the rule (accessOf, the scopes, the seams that load the leader), exclude
 * followers (a listing), or be about storage and attribution rather than access. This test pins every such use in the
 * app's server code, file by file and count by count, with why each is safe: a use added, moved or removed fails it
 * until it is reviewed for follows and the list below updated with its reason. Browser-only modules, which never hold
 * a row, are outside the scan.
 */
import {readFileSync} from 'node:fs';
import {relative} from 'node:path';
import {describe,expect,it} from 'vitest';
import {APP_ROOT,codeOf,sourceFiles} from '@/test/helpers/source-files';

/** Raw reads of a row's access, and every use of the column that says it follows another. */
const PRIMITIVES:Record<string,RegExp>={
 visibility:/\bvisibility\b/g,link_role:/\blink_role\b/g,artifactsSql:/\b(?:FROM|JOIN|UPDATE|INTO)\s+artifacts\b/g,
 writerFor:/\bwriterFor\(/g,holdsCreatingToken:/\bholdsCreatingToken\(/g,leader_id:/\bleader_id\b/g,
};
/** Browser-bundled modules: they hold no artifact row (`visibility` there is CSS or a prop). */
const BROWSER_ONLY=['lib/html-components/','lib/html-runtime/','lib/ui-runtime/','lib/build-assets/'];
type Uses=Partial<Record<keyof typeof PRIMITIVES,number>>;
/** Every file that uses one, what it uses, and why a follower cannot pass through it on its own columns. */
const REVIEWED:Record<string,{uses:Uses;why:string}>={
 'app/api/artifacts/route.ts':{uses:{visibility:3},why:'passes the visibility query parameter of a raw upload on to the create door'},
 'app/api/my/artifacts/[id]/leader/route.ts':{uses:{leader_id:6},why:'the follow/unfollow door: parses leader_id and calls lib/artifacts setLeader'},
 'app/api/my/artifacts/[id]/route.ts':{uses:{leader_id:1},why:'lists a leader\'s followers under it (followersOf); a follower lists none'},
 'app/api/my/artifacts/[id]/sharing/route.ts':{uses:{visibility:7},why:'parses a sharing patch; updateSharingFor refuses it on a follower (artifact_follows_leader)'},
 'app/api/page/profile/[user]/[[...path]]/route.ts':{uses:{visibility:3},why:'projects listing summaries, which exclude followers (lib/workspace listings)'},
 'lib/accounts/testusers.ts':{uses:{artifactsSql:1},why:'counts a test user\'s stored rows for its listing: attribution, not access'},
 'lib/accounts/users.ts':{uses:{artifactsSql:1},why:'asks whether an account ever created a page (creator_user_id): attribution'},
 'lib/annotations/comment-images.ts':{uses:{artifactsSql:2},why:'a scope (through the leader) and the commenter\'s own byte quota: quotas stay on stored owners'},
 'lib/annotations/store.ts':{uses:{artifactsSql:4},why:'scoped reads (through the leader) that select the leader beside the row'},
 'lib/artifact-access/access-facts.ts':{uses:{leader_id:3},why:'preloads a follower\'s facts by its leader\'s id'},
 'lib/artifact-access/access.ts':{uses:{visibility:6,link_role:3,holdsCreatingToken:2},why:'THE RULE in JavaScript: every function asks accessOf first'},
 'lib/artifact-access/capabilities.ts':{uses:{visibility:1},why:'the sandbox owner through accessOf'},
 'lib/artifact-access/grants.ts':{uses:{visibility:4,link_role:2,artifactsSql:1},why:'readThrough and grant owners through accessOf; the page read selects the leader'},
 'lib/artifact-access/leader.ts':{uses:{visibility:6,link_role:6,artifactsSql:1,leader_id:11},why:'defines accessOf and the leader projection'},
 'lib/artifact-access/locks.ts':{uses:{artifactsSql:4,leader_id:4},why:'locks each locked artifact\'s leader FOR SHARE, read again under the locks'},
 'lib/artifact-access/scopes.ts':{uses:{visibility:4,link_role:2,artifactsSql:1,leader_id:3},why:'THE RULE in SQL: every predicate is evaluated once over the effective row; listings use the follower-free owner predicate'},
 'lib/artifact-backend/http.ts':{uses:{visibility:1},why:'a client URL naming a visibility, no row'},
 'lib/artifact-wire/metadata-wire.ts':{uses:{visibility:10,link_role:1,writerFor:1},why:'parses a metadata patch; setMetadataFor refuses an audience change on a follower'},
 'lib/artifact-wire/wire.ts':{uses:{visibility:7,link_role:4,leader_id:5},why:'echoes the row\'s own settings and its leader (id and title only); ownership through accessOf'},
 'lib/artifacts/asset-quota.ts':{uses:{artifactsSql:3},why:'byte quotas by stored owner, unchanged by decision (embed-and-quota B.2)'},
 'lib/artifacts/creation-ledger.ts':{uses:{artifactsSql:1},why:'creation receipts join the created row by id'},
 'lib/artifacts/current-page.ts':{uses:{artifactsSql:4,leader_id:2},why:'page reads select the leader; the personal owner chip is the leader\'s owner'},
 'lib/artifacts/dataset-commit.ts':{uses:{artifactsSql:2},why:'policy readers through policyReaderSql (effective row) and scoped updates'},
 'lib/artifacts/dependents.ts':{uses:{artifactsSql:1},why:'a scoped read selecting the leader'},
 'lib/artifacts/follows.ts':{uses:{visibility:1,link_role:1,artifactsSql:11,leader_id:22},why:'THE WRITER of leader_id: ordered row locks, flat, re-pointing, creation seam, adoption'},
 'lib/artifacts/follows-migration.ts':{uses:{artifactsSql:6,writerFor:1,leader_id:8},why:'the operator migrations: receipts read in one pass, files follow their one same-owner live page under ordered row locks, a split page\'s copies are created as its followers under its owner (writerFor through accessOf)'},
 'lib/artifacts/identities.ts':{uses:{artifactsSql:2},why:'the id registry checks an id is unused'},
 'lib/artifacts/membership/membership.ts':{uses:{artifactsSql:3,leader_id:2},why:'reads the row with its leader; refuses giving access on a follower'},
 'lib/artifacts/ownership.ts':{uses:{visibility:3,artifactsSql:3},why:'placement parents read with their leader'},
 'lib/artifacts/page-files.ts':{uses:{visibility:3,link_role:2,artifactsSql:2,leader_id:2},why:'the page file door reads page and file with their leaders'},
 'lib/artifacts/placement.ts':{uses:{visibility:11,link_role:4,artifactsSql:5,leader_id:5},why:'folder children exclude followers; the shelf admission is through accessOf'},
 'lib/artifacts/read-access.ts':{uses:{visibility:1,link_role:1,holdsCreatingToken:1,leader_id:3},why:'the read decision: a follower of a dataset reads as the dataset, any other through accessOf'},
 'lib/artifacts/regions.ts':{uses:{artifactsSql:1},why:'a scoped read of a page head'},
 'lib/artifacts/rows.ts':{uses:{visibility:6,link_role:5,artifactsSql:7,leader_id:4},why:'THE ROW SEAMS: every row carries its leader; link readability and accessMoved through the leader'},
 'lib/artifacts/sharing.ts':{uses:{visibility:17,link_role:6,artifactsSql:12,leader_id:14},why:'sharing writes refuse a follower; notify fans out to followers; the state names the leader'},
 'lib/artifacts/slug-address.ts':{uses:{visibility:3,link_role:2,artifactsSql:3,leader_id:3},why:'a follower has no slug address'},
 'lib/artifacts/store.ts':{uses:{visibility:41,link_role:29,artifactsSql:26,writerFor:3,leader_id:8},why:'creation stores a follower under its leader\'s owner, private; listings exclude followers; audience writes refuse a follower and wake followers'},
 'lib/artifacts/transfer-dependencies.ts':{uses:{artifactsSql:4},why:'transfer closures by stored owner, read with their leaders'},
 'lib/artifacts/transfer.ts':{uses:{visibility:2,link_role:2,artifactsSql:5,leader_id:2},why:'a follower is not transferred alone; a leader carries its followers\' stored owner'},
 'lib/artifacts/trash.ts':{uses:{artifactsSql:8,leader_id:2},why:'the trash cascade takes and restores followers at their leader\'s stamp, compared in SQL (TRASH_STAMP_SQL)'},
 'lib/dataset-access/authority.ts':{uses:{writerFor:1},why:'archived reads as the dataset\'s owner (writerFor through accessOf) of a seam row'},
 'lib/dataset-access/policy.ts':{uses:{visibility:2},why:'reads a policy back at the effective visibility'},
 'lib/dataset-access/retained.ts':{uses:{artifactsSql:1},why:'reads the dataset with its leader'},
 'lib/dataset-access/write-reply.ts':{uses:{artifactsSql:1},why:'reads the dataset with its leader'},
 'lib/dataset-permissions/read.ts':{uses:{visibility:1},why:'the private ceiling at the effective visibility'},
 'lib/dataset-permissions/role.ts':{uses:{visibility:3,link_role:1},why:'the dataset role over accessOf: its own rules, its leader\'s audience'},
 'lib/dataset-permissions/write.ts':{uses:{visibility:2,artifactsSql:1},why:'the private ceiling at the effective visibility; the commit re-read selects the leader'},
 'lib/datasets/user-fields.ts':{uses:{artifactsSql:3,leader_id:1},why:'memberOf people of a document through its leader\'s owner and shares'},
 'lib/document-data/dataflow.ts':{uses:{writerFor:1},why:'resolves references as the document\'s owner (writerFor through accessOf) of a seam row'},
 'lib/document-data/dataset-files/followers.ts':{uses:{artifactsSql:1},why:'creates a dataset file as a follower of its dataset through the creation seam; the migration skips a dataset that is gone or in the trash (existence, not access)'},
 'lib/document-data/dataset-files/feedback-images.ts':{uses:{artifactsSql:5},why:'reads datasets with their leaders'},
 'lib/document-data/dataset-mutate.ts':{uses:{artifactsSql:2},why:'reads datasets with their leaders'},
 'lib/document-serving/artifact-page.ts':{uses:{visibility:2},why:'shows the effective visibility in the chrome'},
 'lib/document-serving/cache-control.ts':{uses:{visibility:2},why:'public cache headers only when the effective visibility is public'},
 'lib/document-serving/fork-credit.server.ts':{uses:{visibility:1},why:'credits a source by its effective visibility and owner'},
 'lib/document-serving/open-document.server.ts':{uses:{holdsCreatingToken:1},why:'the creating token through accessOf (the leader\'s)'},
 'lib/document-serving/shell-cache.server.ts':{uses:{visibility:2},why:'keys the shell by the effective visibility and the leader\'s sharing revision'},
 'lib/event-feed/index.ts':{uses:{artifactsSql:2},why:'scoped reads (through the leader)'},
 'lib/export/exporter.ts':{uses:{writerFor:1},why:'archived page reads as its owner (writerFor through accessOf) of a seam row'},
 'lib/groups/index.ts':{uses:{artifactsSql:1},why:'a group with stored rows is not empty: storage, not access'},
 'lib/groups/mutations.ts':{uses:{artifactsSql:2,leader_id:1},why:'wakes the readers of a group\'s rows and of their followers'},
 'lib/html-publication/index.ts':{uses:{artifactsSql:1},why:'joins a page version to its live row'},
 'lib/html-publication/live.ts':{uses:{visibility:1,link_role:1,artifactsSql:2,leader_id:2},why:'a dataset\'s authority marker includes its leader\'s access'},
 'lib/html-publication-bundle/assets.ts':{uses:{writerFor:2},why:'the page\'s delegator through accessOf (page-files rows carry the leader)'},
 'lib/live-datasets/index.ts':{uses:{visibility:2,link_role:2,artifactsSql:2,leader_id:1},why:'declaring pages and the commit row read with their leaders'},
 'lib/local-publication/contracts.ts':{uses:{visibility:1},why:'the local publish plan\'s visibility field, no row'},
 'lib/local-publication/selection.ts':{uses:{visibility:1},why:'the local publish plan\'s visibility field, no row'},
 'lib/notifications/events.ts':{uses:{artifactsSql:4,leader_id:2},why:'notifies the effective owner and the leader\'s editors'},
 'lib/notifications/inbox.ts':{uses:{visibility:2,link_role:2,artifactsSql:2,leader_id:1},why:'notifications are admitted through rows read with their leaders'},
 'lib/operations/registry.ts':{uses:{visibility:20,holdsCreatingToken:1},why:'tool inputs naming a visibility; the creating token through accessOf; restore refusal by name'},
 'lib/operations/testuser-erase.ts':{uses:{artifactsSql:3,leader_id:1},why:'erases a test user\'s rows and their followers'},
 'lib/page-doors/index.ts':{uses:{artifactsSql:1},why:'reads the page with its leader'},
 'lib/page-doors/site-files.ts':{uses:{visibility:1,artifactsSql:1,leader_id:1},why:'a follower is never a site file'},
 'lib/platform/schema.ts':{uses:{visibility:2,link_role:1,leader_id:3},why:'declares the columns'},
 'lib/publish/publish/bundle.ts':{uses:{visibility:2,leader_id:1},why:'bundle files are created as followers of an existing page, or take the new page\'s access until it adopts them'},
 'lib/publish/publish/fork.ts':{uses:{visibility:6,link_role:1,writerFor:1,holdsCreatingToken:1},why:'see lib/publish fork: the copy is a leader; its files are its followers'},
 'lib/publish/publish/requests.ts':{uses:{visibility:26,link_role:1,writerFor:4,leader_id:7},why:'create with leader_id (private, under the leader\'s owner: the leader row\'s own owner is its destination and its bundle files\' destination, a leader never follows); a new page adopts its bundle files; refusals by name'},
 'lib/publish/publish/split-files.ts':{uses:{writerFor:1,leader_id:2},why:'plans the split: a file that follows a leader is never split; ids are reserved in the page owner\'s namespace (writerFor through accessOf)'},
 'lib/publish/realtime/dataset-marks.ts':{uses:{visibility:2,link_role:2,artifactsSql:2,leader_id:2},why:'a dataset\'s mark includes its leader\'s access'},
 'lib/query-approvals/index.ts':{uses:{visibility:5,link_role:5,artifactsSql:6},why:'approvals key on a page\'s stored group; audience changes on a follower are refused before they reach it'},
 'lib/query-results/index.ts':{uses:{artifactsSql:1},why:'joins a live dataset\'s connection'},
 'lib/region-sessions/cells.ts':{uses:{artifactsSql:1},why:'locks a dataset row for its version'},
 'lib/shelf/index.ts':{uses:{visibility:1},why:'the visibility vocabulary, types only'},
 'lib/trust/document-trust.ts':{uses:{artifactsSql:1},why:'reads a page\'s writers by version'},
 'lib/user-pages/navigation.ts':{uses:{visibility:4,artifactsSql:1,leader_id:1},why:'a site folder never follows'},
 'lib/user-pages/serving.ts':{uses:{visibility:11,artifactsSql:4,leader_id:7},why:'a follower is never a site document; site listings exclude followers'},
 'lib/user-pages/site-roots.ts':{uses:{visibility:3,artifactsSql:5,leader_id:3},why:'site folders and pages never follow'},
 'lib/user-pages/title-path.ts':{uses:{visibility:3,artifactsSql:4,leader_id:3},why:'site title paths count only rows that follow nothing'},
 'lib/workspace/analytics.ts':{uses:{artifactsSql:3},why:'an owner\'s view counts over stored owners: attribution'},
 'lib/workspace/artifact-starters.ts':{uses:{visibility:2},why:'a starter\'s visibility field, no row'},
 'lib/workspace/dashboard.ts':{uses:{visibility:1},why:'listing types'},
 'lib/workspace/folders.ts':{uses:{visibility:4,link_role:2,artifactsSql:1,leader_id:1},why:'breadcrumb rows read with their leaders'},
 'lib/workspace/group-artifacts.ts':{uses:{artifactsSql:1,leader_id:3},why:'a group\'s page listing excludes followers'},
 'lib/workspace/group-collection.ts':{uses:{visibility:2,link_role:2,artifactsSql:3,leader_id:2},why:'a group\'s collection excludes followers; folders read with their leaders'},
 'lib/workspace/index.ts':{uses:{visibility:1},why:'re-exports a type'},
 'lib/workspace/inventory.ts':{uses:{visibility:9,artifactsSql:8,leader_id:4},why:'inventories exclude followers; likes through reactionScope'},
 'lib/workspace/listings.ts':{uses:{visibility:2,artifactsSql:2,leader_id:2},why:'owner and profile listings exclude followers'},
 'lib/workspace/trash.ts':{uses:{artifactsSql:11,leader_id:8},why:'lists followers under their leader; refuses restoring one alone'},
 'lib/workspace/visibility-icons.ts':{uses:{visibility:4},why:'draws a listing row\'s own visibility; listings hold no followers'},
 'server/acting-admission.ts':{uses:{visibility:1,link_role:1,artifactsSql:1},why:'compares roles on rows read with their leaders'},
 'server/user-host.ts':{uses:{visibility:3},why:'serves only eligible documents (never a follower); the unlisted header from that row'},
};

const sources=():string[]=>['app','lib','server'].flatMap(dir=>sourceFiles(`${APP_ROOT}/${dir}`,{extensions:/\.(ts|tsx|mjs)$/}));

describe('every raw read of an artifact\'s access is reviewed for follows',()=>{
 it('matches the reviewed list exactly',()=>{
  const found:Record<string,Uses>={};
  const scanned=sources().filter(path=>!BROWSER_ONLY.some(prefix=>relative(APP_ROOT,path).startsWith(prefix)));
  // The walk found what it judges: the rule's own module is in it.
  expect(scanned.map(file=>relative(APP_ROOT,file))).toContain('lib/artifact-access/scopes.ts');
  for(const path of scanned){
   const file=relative(APP_ROOT,path),text=codeOf(readFileSync(path,'utf8'));
   for(const [name,pattern] of Object.entries(PRIMITIVES)){
    const count=text.match(pattern)?.length??0;
    if(count)(found[file]??={})[name as keyof typeof PRIMITIVES]=count;
   }
  }
  expect(found,'a new or changed raw read of artifact access: decide it through the leader (or exclude followers), then list it with why').toEqual(Object.fromEntries(Object.entries(REVIEWED).map(([file,{uses}])=>[file,uses])));
 });
});
