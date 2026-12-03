/**
 * Trusted-issuer sign-in (`POST /api/auth/trusted-sign-in`): a signed token from a configured issuer, submitted from
 * its origin, signs the person in (by email address, or by a handle the issuer owns), creating the person, the group (with its fixed tenancy) and the membership; every
 * other token, origin or identity conflict is refused without a session.
 */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Pool } from 'pg';
import { signJWT } from 'better-auth/crypto';
import type { Queryable } from '@artifactbin/contracts/db';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assemble, ensureTable } from '@artifactbin/utils';
import type { TransactionalQueryable } from '@artifactbin/contracts/identity-module';
import { createHumanAuth, ensureAuthSchema, sessionStoreOf, type HumanAuth, type OutgoingMail } from '../src/index';
import { authParts } from '../src/parts';
import { createIdentityStore, identityDbOf } from '../src/identity-store';
import { identityViewStatements } from '../src/identity-store/views';
import { IDENTITY_TABLES } from '../src/identity-store/schema';
import { serviceAudiences, delegatedService, signInByOtp, testAuthOptions } from './helpers';

const BASE = 'http://localhost:4795';
const EMBEDDER = 'https://embedder.example';
const AUDIENCE = 'app-a';
const SECRET = 'trusted-sign-in-secret'.padEnd(32, '0');
const keys = generateKeyPairSync('ed25519');
const stranger = generateKeyPairSync('ed25519');
const otherKeys = generateKeyPairSync('ed25519');

let pg: Queryable;
let closeDatabase: () => Promise<void>;
let auth: HumanAuth;
const mail: OutgoingMail[] = [];
let db: TransactionalQueryable;
const rows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await pg.query<T>(sql, params)).rows;

const issuers = (extra: Record<string, unknown> = {}) => JSON.stringify([{
  issuer: 'issuer-a', audience: AUDIENCE, origins: [EMBEDDER], publicJwk: keys.publicKey.export({ format: 'jwk' }), parentGroup: 'parent_team', ...extra,
}]);
const twoIssuers = () => JSON.stringify([...JSON.parse(issuers()), {
  issuer: 'issuer-b', audience: AUDIENCE, origins: [EMBEDDER], publicJwk: otherKeys.publicKey.export({ format: 'jwk' }), parentGroup: 'parent_team',
}]);
const app = async (env: Record<string, string | undefined> = { TRUSTED_SIGNIN__ISSUERS: issuers() }) => assemble(authParts(await testAuthOptions({
  env, sessions: sessionStoreOf(auth), identityTransactions: db,
})));

let counter = 0;
const now = () => Math.floor(Date.now() / 1000);
// Short fixture options for single-group tests. wireToken accepts exact claim objects for wire-format assertions.
function token(options: Record<string, unknown> = {}, o?: { key?: KeyObject; header?: Record<string, unknown> }): string {
  const {group='group_1',group_name,tenancy_id='tenant-1',parent_groups=['parent_team'],...claims}=options;
  return wireToken({groups:[{handle:group,name:group_name,tenancy_id,parent_handles:parent_groups}],...claims},o);
}
function wireToken(claims: Record<string, unknown>, o: { key?: KeyObject; header?: Record<string, unknown> } = {}): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = part(o.header ?? { alg: 'EdDSA', typ: 'JWT' });
  const body = part({ iss: 'issuer-a', aud: AUDIENCE, iat: Date.now()/1000, exp: now() + 120, jti: `jti-${++counter}`, sub: 'user_1', ...claims });
  return `${head}.${body}.${sign(null, Buffer.from(`${head}.${body}`), o.key ?? keys.privateKey).toString('base64url')}`;
}
const post = async (target: Awaited<ReturnType<typeof app>>, form: Record<string, string>, headers: Record<string, string> = { origin: EMBEDDER }) =>
  target.request(`${BASE}/api/auth/trusted-sign-in`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(form).toString() });
const cookieOf = (response: Response) => response.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
async function refused(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ error });
  expect(response.headers.getSetCookie()).toEqual([]);
}

beforeAll(async () => {
  // TRUSTED_SIGNIN_TEST_POSTGRES=1 runs the same HTTP and session assertions over separate PostgreSQL connections.
  let driver;
  if (process.env.TRUSTED_SIGNIN_TEST_POSTGRES === '1') {
    const dir = mkdtempSync(join(tmpdir(),'signin-'));
    const data = join(dir,'data');
    execFileSync('initdb',['-D',data,'-U','postgres','-A','trust','--no-sync']);
    execFileSync('pg_ctl',['-D',data,'-l',join(dir,'server.log'),'-o',`-k '${dir}' -c listen_addresses=''`,'-w','start']);
    const pool = new Pool({host:dir,user:'postgres',database:'postgres',port:5432});
    pg = db = identityDbOf(pool);
    driver = {pool};
    closeDatabase = async () => {
      await pool.end();
      execFileSync('pg_ctl',['-D',data,'-m','fast','-w','stop']);
      rmSync(dir,{recursive:true,force:true});
    };
  } else {
    const local = new PGlite();
    pg = local;
    db = {query:local.query.bind(local),transaction:fn => local.transaction(tx => fn(tx))};
    driver = {pglite:local};
    closeDatabase = () => local.close();
  }
  auth = await createHumanAuth({ ...driver, schema: 'auth', secret: SECRET, baseURL: BASE, mail: { send: async message => { mail.push(message); } } });
  await ensureTable({ query: (sql: string, params?: unknown[]) => pg.query(sql, params) as never }, IDENTITY_TABLES, { schema: 'auth' });
  await ensureAuthSchema(pg, 'auth');
  await pg.query(`INSERT INTO auth.group_hierarchy(id,revision) VALUES('installation',0)`);
  await pg.query(`INSERT INTO auth.groups(id,handle,name,created_by) VALUES('grp_parent','parent_team','Parent','usr_admin'),('grp_plain','plain_team','Plain','usr_admin')`);
  await pg.query(`INSERT INTO auth.users(id,email,username) VALUES('usr_taken','taken@example.com','taken_user')`);
  const schemaSetup = `CREATE SCHEMA company_app;
    CREATE TABLE company_app.identity_settings(id text PRIMARY KEY, deployment_mode text);
    CREATE TABLE company_app.deployment_state(id text PRIMARY KEY, owner_user_id text, default_group_id text, setup_complete boolean);
    CREATE SCHEMA identity;
    CREATE TABLE company_app.deployment_members(user_id text PRIMARY KEY);
    CREATE TABLE public.identity_settings (LIKE company_app.identity_settings);
    CREATE TABLE public.deployment_state (LIKE company_app.deployment_state);
    INSERT INTO public.identity_settings VALUES('installation','public');
    INSERT INTO company_app.identity_settings VALUES('installation','company');`;
  for (const statement of schemaSetup.split(';').filter(s=>s.trim())) await pg.query(statement);
  const userView=identityViewStatements({auth:'auth',app:'company_app',read:'identity'}).find(sql=>sql.startsWith('CREATE OR REPLACE VIEW identity.users '))!;
  await pg.query(userView);
});
afterAll(async () => { await closeDatabase?.(); });

it('appends handle, tenancy and admission columns without breaking an existing username reader', async () => {
  await pg.query('CREATE SCHEMA identity_upgrade');
  const view = identityViewStatements({auth:'auth',app:'company_app',read:'identity_upgrade'})
    .find(sql=>sql.startsWith('CREATE OR REPLACE VIEW identity_upgrade.users '))!;
  const withTenancy = view.replace(', u.deployment_admission_revoked', '');
  const withHandle = withTenancy.replace(', u.tenancy_id', '');
  await pg.query(withHandle.replace(', u.username AS handle', ''));
  await pg.query('CREATE VIEW public.legacy_usernames AS SELECT id, username FROM identity_upgrade.users');
  await pg.query(withHandle);
  await pg.query(withTenancy);
  await pg.query(view);
  expect(await rows("SELECT id, username FROM public.legacy_usernames WHERE id='usr_taken'"))
    .toEqual([{id:'usr_taken',username:'taken_user'}]);
  const readPerson = (id: string) => rows('SELECT id, username, handle FROM identity_upgrade.users WHERE id=$1', [id]);
  expect(await readPerson('usr_taken')).toEqual([{id:'usr_taken',username:'taken_user',handle:'taken_user'}]);
  await pg.query("INSERT INTO auth.users(id) VALUES('usr_without_handle')");
  expect(await readPerson('usr_without_handle')).toEqual([{id:'usr_without_handle',username:null,handle:null}]);
});

describe('trusted-issuer sign-in', () => {
  it('upserts every listed group atomically, preserving existing seats and group identities', async () => {
    const target = await app();
    const north = {handle:'list_north',name:'North',tenancy_id:'101',parent_handles:['parent_team']};
    const south = {...north,handle:'list_south',name:'South',tenancy_id:'202'};
    const sub='listed@example.com';
    const send = (groups:unknown, extra: Record<string,unknown> = {}) => post(target,{token:wireToken({
      sub,groups,...extra,
    })});
    const groups = () => rows(`SELECT g.handle,g.name,g.tenancy_id,g.parent_id FROM auth.group_members m
      JOIN auth.groups g ON g.id=m.group_id JOIN auth.users u ON u.id=m.user_id WHERE u.email=$1 ORDER BY g.handle`,[sub]);
    const first=await send([north,south],{active_group:south.handle});
    expect(first.status).toBe(303);
    const southId = new URL(first.headers.get('location')!,BASE).searchParams.get('group');
    expect(await rows('SELECT handle FROM auth.groups WHERE id=$1',[southId])).toEqual([{handle:south.handle}]);
    expect((await groups()).map(g=>g.handle)).toEqual([north.handle,south.handle]);
    await pg.query("INSERT INTO auth.group_members(group_id,user_id,role) SELECT 'grp_plain',id,'admin' FROM auth.users WHERE email=$1",[sub]);
    const before=await groups();
    await refused(await send([{...north,tenancy_id:'changed'}, {...south,parent_handles:['plain_team']}]),403,'group_conflict');
    expect(await groups()).toEqual(before);
    const later=await send([{...south,tenancy_id:'new-202',name:'South team'}]);
    expect(later.status).toBe(303);
    expect(new URL(later.headers.get('location')!,BASE).searchParams.get('group')).toBe(southId);
    expect(await groups()).toEqual([
      {handle:north.handle,name:'North',tenancy_id:'101',parent_id:'grp_parent'},
      {handle:south.handle,name:'South team',tenancy_id:'new-202',parent_id:'grp_parent'},
      {handle:'plain_team',name:'Plain',tenancy_id:null,parent_id:null},
    ]);
    for (const [list, extra] of [[[south,south],{}], [[south],{active_group:north.handle}], [[{...south,parent_handles:[]}],{}],
      [[south],{group:south.handle}], [[],{active_group:south.handle}]] as const) {
      await refused(await send(list,extra),401,'invalid_token');
    }
    const empty=await send([]);
    expect(empty.status).toBe(303);
    expect(empty.headers.get('location')).toBe('/');
    expect(await rows('SELECT trusted_sign_in_group FROM auth.users WHERE email=$1',[sub])).toEqual([{trusted_sign_in_group:southId}]);
    expect((await groups()).map(g=>g.handle)).toEqual([north.handle,south.handle,'plain_team']);
  });

  it('rolls back a new person, earlier group creation and handle reservations when a later group conflicts', async () => {
    const target=await app();
    const created={handle:'atomic_first',name:'First team',tenancy_id:'101',parent_handles:['parent_team']};
    const conflict={...created,handle:'plain_team'};
    const response=await post(target,{token:wireToken({sub:'atomic_reader',groups:[created,conflict]})});
    await refused(response,403,'group_conflict');
    expect(await rows("SELECT id FROM auth.users WHERE username='atomic_reader'")).toEqual([]);
    expect(await rows("SELECT id FROM auth.groups WHERE handle='atomic_first'")).toEqual([]);
    expect(await rows("SELECT handle FROM auth.handle_reservations WHERE handle IN ('atomic_first','atomic_reader')")).toEqual([]);
  });

  it('refuses scalar and mixed tokens and rolls back an empty list when deployment admission is denied', async () => {
    const target=await app();
    const group={handle:'format_group',tenancy_id:'101',parent_handles:['parent_team']};
    for (const claims of [{group:group.handle,tenancy_id:'101'}, {groups:[group],group:group.handle},
      {groups:[group],parent_groups:group.parent_handles}, {groups:new Array(257).fill(group)}]) {
      await refused(await post(target,{token:wireToken(claims)}),401,'invalid_token');
    }
    const receipts=()=>rows("SELECT count(*) FROM auth.credentials WHERE kind='trusted_sign_in'");
    const before=await receipts();
    const denied = assemble(authParts(await testAuthOptions({env:{TRUSTED_SIGNIN__ISSUERS:issuers()},
      sessions:sessionStoreOf(auth),identityTransactions:db,admitIdentity:async()=>false})));
    await refused(await post(denied,{token:wireToken({sub:'unadmitted@example.com',groups:[]})}),403,'deployment_admission_required');
    expect(await receipts()).toEqual(before);
    expect(await rows("SELECT id FROM auth.users WHERE email='unadmitted@example.com'")).toEqual([]);
    expect(await rows(`SELECT id FROM auth."user" WHERE email='unadmitted@example.com'`)).toEqual([]);
  });

  it('resolves signed parent handles consecutively within the configured hierarchy', async () => {
    const target = await app();
    await pg.query(`INSERT INTO auth.groups(id,handle,name,created_by,parent_id) VALUES
      ('grp_branch','path_branch','Branch','usr_admin','grp_parent'),
      ('grp_leaf','path_leaf','Leaf','usr_admin','grp_branch')`);
    const signIn = (parent_groups: unknown, group = 'path_team', sub = 'path_reader') =>
      post(target, {token:token({group,sub,parent_groups})});
    expect((await signIn(['path_branch','path_leaf'])).status).toBe(303);
    expect((await signIn(['parent_team','path_branch','path_leaf'])).status).toBe(303);
    await refused(await signIn(['path_branch'],'path_team','path_refused'),403,'group_conflict');
    for (const path of [['path_leaf','path_branch'], ['parent_team','path_leaf'], ['missing_parent'], ['plain_team']]) {
      await refused(await signIn(path,'path_denied','path_refused'),403,'group_conflict');
    }
    expect(await rows("SELECT parent_id FROM auth.groups WHERE handle='path_team'")).toEqual([{parent_id:'grp_leaf'}]);
    expect(await rows("SELECT id FROM auth.users WHERE username='path_refused'")).toEqual([]);
    await expect(app({TRUSTED_SIGNIN__ISSUERS:issuers({parentGroup:undefined})})).rejects.toThrow(/parentGroup/);
    for (const malformed of [[], 'path_leaf', [null], ['path_leaf','path_leaf']]) {
      await refused(await signIn(malformed,'path_denied'),401,'invalid_token');
    }
    expect(await rows("SELECT id FROM auth.groups WHERE handle='path_denied'")).toEqual([]);
  });
  it('resolves signed email ahead of legacy handles and keeps account data separate during concurrent logins', async () => {
    const target = await app({TRUSTED_SIGNIN__ISSUERS:twoIssuers()});
    const group = 'convert_group', handle = 'convert_reader', email = 'converted@example.com';
    const send = (fields:Record<string,unknown>, key = keys.privateKey) => post(target,{token:token({group,...fields},{key})});
    const session = async (r:Response) => {
      expect(r.status).toBe(303);
      return (await auth.sessions.resolve(new Request(BASE,{headers:{cookie:cookieOf(r)}})))!;
    };
    const originalResponse = await send({sub:handle,name:'Personal name'});
    const original = await session(originalResponse.clone());
    await pg.query("INSERT INTO auth.group_members(group_id,user_id,role) VALUES('grp_plain',$1,'editor')",[original.userId]);
    const claims = {sub:email,previous_handle:handle,name:'New person'};
    const existing = await session(await send({sub:'existing-reader@example.com',username:'existing_reader'}));
    expect(await session(await send({sub:existing.email,previous_handle:handle}))).toMatchObject({userId:existing.userId});
    expect(await session(await send({sub:existing.email,previous_handle:handle,iss:'issuer-b',group:'other_team'},otherKeys.privateKey)))
      .toMatchObject({userId:existing.userId});
    await refused(await send({...claims,group:'plain_team'}),403,'group_conflict');
    expect(await rows('SELECT id FROM auth.users WHERE email=$1',[email])).toEqual([]);
    const replica = await app();
    const [first, again, different] = await Promise.all([
      send(claims).then(session),
      post(replica,{token:token({group,...claims,sub:email.toUpperCase()})}).then(session),
      send({...claims,sub:'different@example.com'}).then(session),
    ]);
    expect(again.userId).toBe(first.userId);
    expect(new Set([original.userId,first.userId,different.userId]).size).toBe(3);
    expect(await rows('SELECT id FROM auth.users WHERE email=$1',[email])).toEqual([{id:first.userId}]);
    expect(await rows('SELECT username,name FROM auth.users WHERE id=$1',[first.userId]))
      .toEqual([{username:expect.stringMatching(/^converted_[a-z0-9]{4}$/),name:'New person'}]);
    expect(await session(originalResponse)).toMatchObject(original);
    expect(await session(await send({sub:handle}))).toMatchObject({userId:original.userId,email:original.email});
    expect(await rows("SELECT user_id,role FROM auth.group_members WHERE group_id='grp_plain' AND user_id IN ($1,$2,$3)",
      [original.userId,first.userId,different.userId])).toEqual([{user_id:original.userId,role:'editor'}]);

    const contenders = await Promise.all(['first-claim@example.com','second-claim@example.com'].map(sub =>
      send({sub,username:'free_reader'}).then(session)));
    const assigned = await rows<{username:string}>('SELECT username FROM auth.users WHERE id IN ($1,$2)',contenders.map(person=>person.userId));
    expect(assigned.map(person=>person.username)).toEqual(expect.arrayContaining(['free_reader']));
    expect(new Set(assigned.map(person=>person.username)).size).toBe(2);
  });

  it('preserves existing issuer aliases while treating the signed handle as a username suggestion', async () => {
    const target = await app();
    const handle = 'external_reader', email = 'otp.first@example.com', group = 'alias_team';
    const send = async (fields:Record<string,unknown>) => {
      const response = await post(target,{token:token({group,...fields})});
      expect(response.status).toBe(303);
      return (await auth.sessions.resolve(new Request(BASE,{headers:{cookie:cookieOf(response)}})))!;
    };
    const original = await send({sub:email,username:'chosen_handle',previous_handle:'ignored_handle'});
    await pg.query("INSERT INTO auth.handle_reservations(handle,kind,subject_id) VALUES($1,'trusted:issuer-a',$2)",[handle,original.userId]);
    const next = await send({sub:'new.reader@example.com',previous_handle:handle});
    expect(next.userId).not.toBe(original.userId);
    expect(await send({sub:handle,username:'Display value from a legacy caller'})).toMatchObject({userId:original.userId,email});
    expect(await send({sub:email,previous_handle:'other_handle'})).toMatchObject({userId:original.userId,email});
    expect(await rows('SELECT username FROM auth.users WHERE id=$1',[original.userId])).toEqual([{username:'chosen_handle'}]);
    await refused(await post(target,{token:token({group,sub:'chosen_handle'})}),403,'handle_unavailable');
  });

  it('shares a person, group and replay record across two issuer sites with their own keys', async () => {
    const second = 'https://second.example';
    const [first] = JSON.parse(issuers());
    const site = {...first, origins:[second], publicJwk:otherKeys.publicKey.export({format:'jwk'})};
    const configured = (overrides = {}) => app({TRUSTED_SIGNIN__ISSUERS:JSON.stringify([first, {...site, ...overrides}])});
    const target = await configured();
    const claims = {sub:'shared_reader', group:'shared_group'};
    const a = await post(target, {token:token({...claims,jti:'shared-once'})});
    expect(a.status).toBe(303);
    await refused(await post(target,{token:token(claims)}, {origin:second}),401,'invalid_token');
    await refused(await post(target,{token:token({...claims,jti:'shared-once'},{key:otherKeys.privateKey})},{origin:second}),401,'replayed_token');
    const b = await post(target,{token:token(claims,{key:otherKeys.privateKey})},{origin:second});
    expect(b.status).toBe(303);
    expect(b.headers.get('location')).toBe(a.headers.get('location'));
    const person = async (response:Response) => (await auth.sessions.resolve(new Request(BASE,{headers:{cookie:cookieOf(response)}})))!.userId;
    expect(await person(b)).toBe(await person(a));
    await expect(configured({parentGroup:'other_parent'})).rejects.toThrow(/parentGroup/);
    await expect(configured({audience:'other-audience'})).rejects.toThrow(/audience/);
    await expect(configured({tokens:true})).rejects.toThrow(/tokens/);
  });
  it('keeps the browser door on its Origins for an issuer whose backend may take tokens', async () => {
    await expect(app({TRUSTED_SIGNIN__ISSUERS:issuers({tokens:'yes'})})).rejects.toThrow(/tokens must be true or false/);
    const target = await app({TRUSTED_SIGNIN__ISSUERS:issuers({tokens:true})});
    const claims = {sub:'backend_enabled_reader', group:'backend_enabled_group'};
    await refused(await post(target,{token:token(claims)},{}),403,'forbidden_origin');
    await refused(await post(target,{token:token(claims)},{origin:'https://elsewhere.example'}),403,'forbidden_origin');
    expect((await post(target,{token:token(claims)})).status).toBe(303);
  });
  it('restores a renamed legacy handle only to its bound issuer and person', async () => {
    const target = await app({TRUSTED_SIGNIN__ISSUERS:twoIssuers()});
    const claims = {sub:'legacy_reader',group:'legacy_team'};
    const first = await post(target,{token:token(claims)});
    const person = (await auth.sessions.resolve(new Request(BASE,{headers:{cookie:cookieOf(first)}})))!;
    await pg.query("UPDATE auth.users SET username='past_rename' WHERE id=$1",[person.userId]);
    await pg.query("UPDATE auth.handle_reservations SET handle='past_rename' WHERE subject_id=$1",[person.userId]);
    await pg.query("INSERT INTO auth.users(id,username) VALUES('usr_holder','legacy_reader')");
    await refused(await post(target,{token:token(claims)}),403,'handle_unavailable');
    await pg.query("DELETE FROM auth.users WHERE id='usr_holder'");
    await refused(await post(target,{token:token({...claims,iss:'issuer-b'},{key:otherKeys.privateKey})}),403,'handle_unavailable');
    const returning = await post(target,{token:token(claims)});
    expect(returning.status).toBe(303);
    expect((await auth.sessions.resolve(new Request(BASE,{headers:{cookie:cookieOf(returning)}})))?.userId).toBe(person.userId);
    expect(await rows('SELECT username FROM auth.users WHERE id=$1',[person.userId])).toEqual([{username:claims.sub}]);
  });
  it('allows the company owner to bootstrap one root, then requires a parent; public groups may detach', async () => {
    const store = createIdentityStore({db, authSchema:'auth', appSchema:'company_app'});
    await pg.query("INSERT INTO auth.users(id,email) VALUES ('usr_head','head@example.com')");
    await pg.query("INSERT INTO company_app.deployment_state VALUES('company','usr_head',null,false)");
    const create=(handle:string,parentId?:string)=>store.createGroup({actorId:'usr_head',handle,name:handle,parentId});
    const root=(await create('bootstrap_root')).group;
    await expect(create('extra_root')).rejects.toMatchObject({code:'company_parent_required'});
    await pg.query("UPDATE company_app.deployment_state SET default_group_id=$1,setup_complete=true WHERE id='company'",[root.id]);
    const child=(await create('company_child',root.id)).group;
    await expect(store.setGroupParent({actorId:'usr_head',groupId:child.id,parentId:null})).rejects.toMatchObject({code:'company_parent_required'});
    await expect(create('extra_root')).rejects.toMatchObject({code:'company_parent_required'});
    await pg.query("UPDATE company_app.identity_settings SET deployment_mode='public'");
    await expect(create('public_root')).resolves.toMatchObject({group:{parent_id:null}});
    await expect(store.setGroupParent({actorId:'usr_head',groupId:child.id,parentId:null})).resolves.toMatchObject({changed:true,parent_id:null});
    await pg.query("UPDATE company_app.identity_settings SET deployment_mode='company'");
    await pg.query("DELETE FROM company_app.deployment_state");
  });
  it('uses the signed parent even when the deployment default changes', async () => {
    const target = await app({TRUSTED_SIGNIN__ISSUERS:issuers(), APP__SCHEMA:'company_app'});
    await pg.query("INSERT INTO auth.groups(id,handle,name,created_by,parent_id) VALUES('grp_default','default_team','Default','usr_admin','grp_parent')");
    await pg.query("INSERT INTO company_app.deployment_state VALUES('company','usr_admin','grp_parent',true)");
    const expected: string[]=[];
    for (const [group, defaultGroup] of [['root_default','grp_parent'],['nested_default','grp_default']] as const) {
      expected.push(group);
      await pg.query("UPDATE company_app.deployment_state SET default_group_id=$1 WHERE id='company'", [defaultGroup]);
      const response=await post(target,{token:token({sub:'company_reader',group})});
      expect(response.status).toBe(303);
      expect(await rows(`SELECT g.handle FROM identity.users u JOIN auth.groups g ON g.id=u.default_group_id
        WHERE u.username='company_reader'`)).toEqual([{handle:'root_default'}]);
      expect(await rows('SELECT parent_id FROM auth.groups WHERE handle=$1',[group])).toEqual([{parent_id:'grp_parent'}]);
      expect(await rows(`SELECT g.handle FROM auth.group_members m JOIN auth.groups g ON g.id=m.group_id
        JOIN auth.users u ON u.id=m.user_id WHERE u.username='company_reader' ORDER BY g.handle`)).toEqual([...expected].sort().map(handle=>({handle})));
    }
  });
  it('starts a personal session with zero groups, even with company root enrollment enabled', async () => {
    const env = {TRUSTED_SIGNIN__ISSUERS:issuers(),APP__SCHEMA:'company_app',TRUSTED_SIGNIN__JOIN_COMPANY_ROOT:'true'};
    const sub = 'no-seats@example.com', signed = wireToken({sub,groups:[]});
    const target = await app(env);
    const response = await post(target,{token:signed,callbackUrl:'/workspace?notice=directory#home'});
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/workspace?notice=directory#home');
    const session = await auth.sessions.resolve(new Request(BASE,{headers:{cookie:cookieOf(response)}}));
    expect(session?.email).toBe(sub);
    expect(await rows('SELECT group_id FROM auth.group_members WHERE user_id=$1',[session!.userId])).toEqual([]);
    expect(await rows('SELECT trusted_root_granted,trusted_sign_in_group FROM auth.users WHERE id=$1',[session!.userId]))
      .toEqual([{trusted_root_granted:null,trusted_sign_in_group:null}]);
    await refused(await post(await app(env),{token:signed}),401,'replayed_token');
  });
  it('does not let a fresh issuer assertion restore admission after removal from the designated root', async () => {
    await pg.query("INSERT INTO auth.groups(id,handle,name,created_by,parent_id) VALUES ('grp_nested_removal','nested_removal','Nested default','usr_admin','grp_parent')");
    await pg.query("INSERT INTO company_app.deployment_state VALUES('company','usr_admin','grp_nested_removal',true) ON CONFLICT (id) DO UPDATE SET default_group_id=EXCLUDED.default_group_id,setup_complete=true");
    const store = createIdentityStore({db,authSchema:'auth',appSchema:'company_app'});
    await pg.query("INSERT INTO auth.group_members(group_id,user_id,role) VALUES ('grp_parent','usr_admin','admin')");
    const target = await app({TRUSTED_SIGNIN__ISSUERS:issuers(),APP__SCHEMA:'company_app',TRUSTED_SIGNIN__JOIN_COMPANY_ROOT:'true'});
    const claims = {sub:'removed_reader',group:'removed_readers'};
    try {
      const first = await post(target,{token:token(claims)});
      expect(first.status).toBe(303);
      const person = await auth.sessions.resolve(new Request(BASE,{headers:{cookie:cookieOf(first)}}));
      const userId = person!.userId;
      await pg.query("INSERT INTO company_app.deployment_members(user_id) VALUES ($1)",[userId]);
      expect(await rows("SELECT active FROM identity.users WHERE id=$1",[userId])).toEqual([{active:true}]);
      await store.removeGroupMember({actorId:'usr_admin',groupId:'grp_parent',userId});
      expect(await rows("SELECT active FROM identity.users WHERE id=$1",[userId])).toEqual([{active:false}]);
      await refused(await post(target,{token:token({...claims,group:'replacement_readers'})}),403,'deployment_admission_required');
      await refused(await post(target,{token:wireToken({sub:claims.sub,groups:[]})}),403,'deployment_admission_required');
      expect(await rows(`SELECT g.handle FROM auth.group_members m JOIN auth.groups g ON g.id=m.group_id WHERE m.user_id=$1`,[userId]))
        .toEqual([{handle:claims.group}]);
      expect(await rows("SELECT id FROM auth.groups WHERE handle='replacement_readers'")).toEqual([]);
    } finally {
      await pg.query("DELETE FROM auth.group_members WHERE group_id='grp_parent' AND user_id='usr_admin'");
    }
  });

  it('uses the configured issuer parent when the company default belongs to a different root', async () => {
    await pg.query(`INSERT INTO company_app.deployment_state VALUES('company','usr_admin','grp_plain',true)
      ON CONFLICT (id) DO UPDATE SET default_group_id=EXCLUDED.default_group_id,setup_complete=true`);
    const target = await app({TRUSTED_SIGNIN__ISSUERS:issuers({parentGroup:'parent_team'}), APP__SCHEMA:'company_app',TRUSTED_SIGNIN__JOIN_COMPANY_ROOT:'true'});
    const claims = {sub:'partner_reader',group:'partner_group'};
    const first = await post(target,{token:token(claims)});
    expect(first.status).toBe(303);
    expect(await rows('SELECT parent_id FROM auth.groups WHERE handle=$1',[claims.group])).toEqual([{parent_id:'grp_parent'}]);
    const memberships = () => rows(`SELECT g.handle,m.role FROM auth.group_members m JOIN auth.groups g ON g.id=m.group_id
      JOIN auth.users u ON u.id=m.user_id WHERE u.username=$1 ORDER BY g.handle`,[claims.sub]);
    expect(await memberships()).toEqual([{handle:'partner_group',role:'member'},{handle:'plain_team',role:'member'}]);
    await pg.query("UPDATE auth.group_members SET role='editor' WHERE group_id='grp_plain' AND user_id=(SELECT id FROM auth.users WHERE username=$1)",[claims.sub]);
    const denied = assemble(authParts(await testAuthOptions({env:{TRUSTED_SIGNIN__ISSUERS:issuers(),APP__SCHEMA:'company_app',TRUSTED_SIGNIN__JOIN_COMPANY_ROOT:'true'},
      sessions:sessionStoreOf(auth),identityTransactions:db,admitIdentity:async()=>false})));
    await refused(await post(denied,{token:token({...claims,group:'refused_group'})}),403,'deployment_admission_required');
    expect(await rows("SELECT id FROM auth.groups WHERE handle='refused_group'")).toEqual([]);
    expect(await memberships()).toEqual([{handle:'partner_group',role:'member'},{handle:'plain_team',role:'editor'}]);
    const returning = await post(target,{token:token({...claims,group:'replacement_group'})});
    expect(returning.status).toBe(303);
    expect(await memberships()).toEqual([{handle:'partner_group',role:'member'},{handle:'plain_team',role:'editor'},{handle:'replacement_group',role:'member'}]);
  });
  it('signs the person in, creating the person, the group under its parent with its tenancy, and the membership', async () => {
    const target = await app({TRUSTED_SIGNIN__ISSUERS:issuers(),TRUSTED_SIGNIN__JOIN_COMPANY_ROOT:'true'});
    const response = await post(target, { token: token(), callbackUrl: '/conversations?embed=1' });
    expect(response.status).toBe(303);
    const session = await auth.sessions.resolve(new Request(BASE, { headers: { cookie: cookieOf(response) } }));
    expect(session).toMatchObject({ email: 'user_1@issuer-a.trusted-issuer.invalid', emailVerified: true });
    // Remembered, as any other sign-in: a seven-day cookie and server expiry, rolled forward while in use.
    const sessionCookie = response.headers.getSetCookie().find((c) => /session_token=/.test(c))!;
    expect(sessionCookie).toMatch(/Max-Age=604800/);
    const [stored] = await rows<{ expiresAt: Date }>(`SELECT "expiresAt" FROM auth.session WHERE "userId"=$1`, [session!.userId]);
    expect(new Date(stored!.expiresAt).getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    const [person] = await rows<{ id: string; username: string; welcome_pending: boolean; name: string }>(`SELECT id,username,welcome_pending,name FROM auth.users WHERE id=$1`, [session!.userId]);
    // Without a name claim, a new handle person is named by their handle.
    expect(person).toMatchObject({ username: 'user_1', welcome_pending: false, name: 'user_1' });
    expect(await rows(`SELECT name FROM auth."user" WHERE id=$1`, [person!.id])).toEqual([{ name: 'user_1' }]);
    expect(await rows(`SELECT "providerId","accountId" FROM auth.account WHERE "userId"=$1`, [person!.id])).toEqual([{ providerId: 'trusted:issuer-a', accountId: 'user_1' }]);
    const [group] = await rows<{ id: string }>(`SELECT id,parent_id,trusted_issuer,tenancy_id FROM auth.groups WHERE handle='group_1'`);
    expect(group).toMatchObject({ parent_id: 'grp_parent', trusted_issuer: 'issuer-a', tenancy_id: 'tenant-1' });
    expect(response.headers.get('location')).toBe(`/conversations?embed=1&group=${group!.id}`);
    expect(await rows('SELECT group_id FROM auth.group_members WHERE user_id=$1',[person!.id])).toEqual([{group_id:group!.id}]);
    expect(await rows(`SELECT user_id,role FROM auth.group_members WHERE group_id=$1`, [group!.id])).toEqual([{ user_id: person!.id, role: 'member' }]);
    // The same person again (a new token): the same account and group, no second row.
    const again = await post(target, { token: token() });
    expect(again.status).toBe(303);
    expect(again.headers.get('location')).toBe(`/?group=${group!.id}`);
    expect((await auth.sessions.resolve(new Request(BASE, { headers: { cookie: cookieOf(again) } })))?.userId).toBe(person!.id);
    expect(await rows(`SELECT 1 FROM auth.users WHERE username='user_1'`)).toHaveLength(1);
    // A second person of the same group joins it.
    expect((await post(target, { token: token({ sub: 'user_2' }) })).status).toBe(303);
    expect(await rows(`SELECT 1 FROM auth.group_members WHERE group_id=$1`, [group!.id])).toHaveLength(2);
  });

  it('adds the latest group without withdrawing earlier or independent memberships', async () => {
    const target = await app();
    const first = await post(target, { token: token({ sub: 'user_9', group: 'group_9a', tenancy_id: 'tenant-9a' }) });
    const [person] = await rows<{ id: string }>(`SELECT id FROM auth.users WHERE username='user_9'`);
    await pg.query(`INSERT INTO auth.group_members(group_id,user_id,role) VALUES('grp_plain',$1,'member')`, [person!.id]);
    const second = await post(target, { token: token({ sub: 'user_9', group: 'group_9b', tenancy_id: 'tenant-9b' }) });
    expect([first.status, second.status]).toEqual([303, 303]);
    const held = await rows<{ handle: string }>(`SELECT g.handle FROM auth.group_members m JOIN auth.groups g ON g.id=m.group_id WHERE m.user_id=$1 ORDER BY 1`, [person!.id]);
    expect(held.map(r => r.handle)).toEqual(['group_9a', 'group_9b', 'plain_team']);
    const [b] = await rows<{ id: string }>(`SELECT id FROM auth.groups WHERE handle='group_9b'`);
    expect(second.headers.get('location')).toBe(`/?group=${b!.id}`);
  });

  it('refuses a bad signature, another algorithm, the wrong audience, an expired or too long-lived token, and a replay', async () => {
    const target = await app();
    await refused(await post(target, { token: token({}, { key: stranger.privateKey }) }), 401, 'invalid_token');
    await refused(await post(target, { token: token({}, { header: { alg: 'HS256' } }) }), 401, 'invalid_token');
    await refused(await post(target, { token: token({ aud: 'another-app' }) }), 401, 'invalid_token');
    await refused(await post(target, { token: token({ iat: now() - 3700, exp: now() - 3610 }) }), 401, 'invalid_token');
    await refused(await post(target, { token: token({ exp: now() + 3700 }) }), 401, 'invalid_token');
    await refused(await post(target, { token: token({ iat: undefined }) }), 401, 'invalid_token');
    await refused(await post(target, { token: token({ iss: 'issuer-b' }) }), 401, 'unknown_issuer');
    await refused(await post(target, { token: 'not.a.token' }), 401, 'invalid_token');
    const once = token({ sub: 'user_3' });
    expect((await post(target, { token: once })).status).toBe(303);
    await refused(await post(target, { token: once }), 401, 'replayed_token');
  });

  it('logs which check refused a token, with its times against this clock, and never a value from it', async () => {
    const target = await app();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const logged = () => warn.mock.calls.map(([line]) => String(line)).filter(line => line.includes('trusted sign-in refused'));
      await refused(await post(target, { token: token({ sub: 'secret_person', iat: now() - 3700, exp: now() - 3610 }) }), 401, 'invalid_token');
      await refused(await post(target, { token: token({}, { key: stranger.privateKey }) }), 401, 'invalid_token');
      await refused(await post(target, { token: token({ group: 'Not A Handle' }) }), 401, 'invalid_token');
      const [expired, signature, handle] = logged().map(line => JSON.parse(line.slice(line.indexOf('{'))));
      expect(expired).toMatchObject({ refusal: 'invalid_token', reason: 'expired', issuer: 'issuer-a' });
      expect(expired.expiresIn).toBeGreaterThanOrEqual(-3612); expect(expired.expiresIn).toBeLessThanOrEqual(-3609);
      expect(expired.issuedAgo).toBeGreaterThanOrEqual(3699); expect(expired.issuedAgo).toBeLessThanOrEqual(3702);
      expect(signature).toEqual({ refusal: 'invalid_token', reason: 'signature', issuer: 'issuer-a' });
      expect(handle).toMatchObject({ reason: 'group_0:handle' });
      expect(logged().join('\n')).not.toMatch(/secret_person|Not A Handle/);
    } finally { warn.mockRestore(); }
  });

  it('shows a browser a page it can act on for a refusal, and other callers the JSON', async () => {
    const target = await app();
    const page = await post(target, { token: 'not.a.token' }, { origin: EMBEDDER, accept: 'text/html,application/xhtml+xml,*/*;q=0.8' });
    expect(page.status).toBe(401);
    expect(page.headers.get('content-type')).toMatch(/^text\/html/);
    const text = await page.text();
    expect(text).toContain('Reload this page to try again');
    expect(text).toContain('Code: invalid_token');
    expect(page.headers.getSetCookie()).toEqual([]);
  });

  it('accepts a token used late, issued by a clock minutes ahead, or claiming an hour, and still only once', async () => {
    const target = await app();
    const late = token({ sub: 'late_user', iat: now() - 1500, exp: now() - 1200 });
    expect((await post(target, { token: late })).status).toBe(303);
    await refused(await post(target, { token: late }), 401, 'replayed_token');
    expect((await post(target, { token: token({ sub: 'ahead_user', iat: now() + 240, exp: now() + 400 }) })).status).toBe(303);
    expect((await post(target, { token: token({ sub: 'long_user', iat: now(), exp: now() + 3500 }) })).status).toBe(303);
  });

  it('signs in with a group whose name is no usable label, carrying no name for it', async () => {
    const target = await app();
    for (const [sub, group_name] of [['blank_name', ''], ['long_name', 'x'.repeat(201)], ['spaces_name', '   ']] as const) {
      const response = await post(target, { token: token({ sub, group: `group_${sub}`, group_name }) });
      expect(response.status).toBe(303);
    }
  });

  it('refuses another origin or none, and burns no token id doing so', async () => {
    const target = await app();
    const valid = token({ sub: 'user_4' });
    await refused(await post(target, { token: valid }, { origin: 'https://elsewhere.example' }), 403, 'forbidden_origin');
    await refused(await post(target, { token: valid }, { origin: BASE }), 403, 'forbidden_origin');
    await refused(await post(target, { token: valid }, {}), 403, 'forbidden_origin');
    expect((await post(target, { token: valid })).status).toBe(303);
  });

  it('refreshes only the bound group tenancy on each successful sign-in', async () => {
    const target = await app({ TRUSTED_SIGNIN__ISSUERS: twoIssuers() });
    const claims = { sub: 'reader_one', group: 'host_team', tenancy_id: 'first' };
    const sign = (tenancy_id: string) => post(target, { token: token({ ...claims, tenancy_id }) });
    expect((await sign('first')).status).toBe(303);
    await pg.query("UPDATE auth.groups SET name='Custom', description='Existing settings' WHERE handle='host_team'");
    const snapshot = () => rows("SELECT * FROM auth.groups WHERE handle='host_team'");
    const [before] = await snapshot();
    const secondToken = token({...claims, sub:'another_reader', tenancy_id:'second'});
    expect((await post(target, {token:secondToken})).status).toBe(303);
    expect((await sign('second')).status).toBe(303);
    await refused(await post(target, { token: token({ ...claims, sub:'other_reader', iss:'issuer-b' }, { key:otherKeys.privateKey }) }), 403, 'group_conflict');
    await refused(await post(target, { token: token(claims, { key:stranger.privateKey }) }), 401, 'invalid_token');
    await refused(await post(target, { token: token({ ...claims, sub:'taken_user' }) }), 403, 'handle_unavailable');
    const denied = assemble(authParts(await testAuthOptions({ env:{TRUSTED_SIGNIN__ISSUERS:issuers()},
      sessions:sessionStoreOf(auth), identityTransactions:db, admitIdentity:async()=>false })));
    await refused(await post(denied, { token:token(claims) }), 403, 'deployment_admission_required');
    expect(await snapshot()).toEqual([{ ...before, tenancy_id: 'second' }]);
    const concurrent = await Promise.all([sign('third'), sign('fourth')]);
    expect(concurrent.map(response => response.status)).toEqual([303,303]);
    const [after] = await snapshot();
    expect(['third','fourth']).toContain(after!.tenancy_id);
    expect(after).toEqual({ ...before, tenancy_id: after!.tenancy_id });
    await refused(await post(await app(), {token:secondToken}), 401, 'replayed_token');
    const transitions = await rows(`SELECT u.username, c.issuer, c.previous_tenancy_id, c.tenancy_id
      FROM auth.host_tenancy_changes c JOIN auth.users u ON u.id=c.person_id WHERE c.group_id=$1 ORDER BY c.seq`, [before!.id]);
    const middle = after!.tenancy_id === 'third' ? 'fourth' : 'third';
    expect(transitions).toEqual([
      {username:'another_reader',issuer:'issuer-a',previous_tenancy_id:'first',tenancy_id:'second'},
      {username:'reader_one',issuer:'issuer-a',previous_tenancy_id:'second',tenancy_id:middle},
      {username:'reader_one',issuer:'issuer-a',previous_tenancy_id:middle,tenancy_id:after!.tenancy_id},
    ]);
  });

  it('collapses underscore runs in signed handles, and never moves a collapsed group to another tenant', async () => {
    const target = await app();
    const session = async (r:Response) => {
      expect(r.status).toBe(303);
      return (await auth.sessions.resolve(new Request(BASE,{headers:{cookie:cookieOf(r)}})))!;
    };
    // An issuer that hashes ids into `prefix__<hash>`, as subject, previous handle and group.
    const handleOnly = await session(await post(target,{token:token({sub:'user__h4sh',group:'group__t3nant',tenancy_id:'T1'})}));
    expect(await rows("SELECT username FROM auth.users WHERE id=$1",[handleOnly.userId])).toEqual([{username:'user_h4sh'}]);
    const [group] = await rows<{id:string}>("SELECT id FROM auth.groups WHERE handle='group_t3nant' AND tenancy_id='T1'");
    expect(group).toBeDefined();
    expect(await rows("SELECT 1 FROM auth.groups WHERE handle LIKE '%\\_\\_%'")).toEqual([]);
    const moved = await session(await post(target,{token:token({sub:'hashed@example.com',previous_handle:'user__h4sh',group:'group__t3nant',tenancy_id:'T1'})}));
    expect(moved.email).toBe('hashed@example.com');
    expect(moved.userId).not.toBe(handleOnly.userId);
    const sameGroup = await session(await post(target,{token:wireToken({sub:'user__h4sh',groups:[{handle:'group___t3nant',tenancy_id:'T1',
      parent_handles:['parent__team']}],active_group:'group__t3nant'})}));
    expect(sameGroup.userId).toBe(handleOnly.userId);
    await refused(await post(target,{token:token({sub:'user__other',group:'group__t3nant',tenancy_id:'T2'})}),403,'group_conflict');
    expect(await rows("SELECT id,tenancy_id FROM auth.groups WHERE handle='group_t3nant'")).toEqual([{id:group!.id,tenancy_id:'T1'}]);
    expect(await rows("SELECT 1 FROM auth.users WHERE username='user_other'")).toEqual([]);
  });

  it('refuses handles it did not create', async () => {
    const target = await app();
    await refused(await post(target, { token: token({ sub: 'user_5', group: 'plain_team' }) }), 403, 'group_conflict');
    await refused(await post(target, { token: token({ sub: 'user_5', group: 'parent_team' }) }), 401, 'invalid_token');
    await refused(await post(target, { token: token({ sub: 'taken_user', group: 'group_9' }) }), 403, 'handle_unavailable');
    // A group handle that is a person's handle is not a group to join.
    await refused(await post(target, { token: token({ sub: 'user_5', group: 'taken_user' }) }), 403, 'group_conflict');
    await refused(await post(target, { token: token({ sub: 'Not A Handle' }) }), 401, 'invalid_claims');
    // Nothing of the refused sign-ins was written.
    expect(await rows(`SELECT 1 FROM auth.users WHERE username='user_5'`)).toEqual([]);
    expect(await rows(`SELECT 1 FROM auth.groups WHERE handle='group_9'`)).toEqual([]);
  });

  it('signs an email subject in as the person with that address, created as an email sign-in would', async () => {
    const target = await app();
    const response = await post(target, { token: token({ sub: ' Ada.Person@Example.COM ', group: 'group_e1', tenancy_id: 'tenant-e1' }) });
    expect(response.status).toBe(303);
    const session = await auth.sessions.resolve(new Request(BASE, { headers: { cookie: cookieOf(response) } }));
    expect(session).toMatchObject({ email: 'ada.person@example.com', emailVerified: true });
    const [person] = await rows<{ id: string; username: string; email: string; name: string | null; welcome_pending: boolean }>(
      `SELECT id,username,email,name,welcome_pending FROM auth.users WHERE id=$1`, [session!.userId]);
    expect(person).toMatchObject({ email: 'ada.person@example.com', name: null, welcome_pending: false });
    expect(person!.username).toMatch(/^ada_person_[a-z0-9]{4}$/);
    expect(await rows(`SELECT email,"emailVerified" FROM auth."user" WHERE id=$1`, [person!.id])).toEqual([{ email: 'ada.person@example.com', emailVerified: true }]);
    // Keyed by the address alone: no issuer account row, and the handle's reservation is the email-derived one.
    expect(await rows(`SELECT 1 FROM auth.account WHERE "userId"=$1`, [person!.id])).toEqual([]);
    expect(await rows(`SELECT handle FROM auth.handle_reservations WHERE subject_id=$1`, [person!.id])).toEqual([{ handle: person!.username }]);
    const [group] = await rows<{ id: string }>(`SELECT id,trusted_issuer,tenancy_id FROM auth.groups WHERE handle='group_e1'`);
    expect(group).toMatchObject({ trusted_issuer: 'issuer-a', tenancy_id: 'tenant-e1' });
    expect(await rows(`SELECT user_id,role FROM auth.group_members WHERE group_id=$1`, [group!.id])).toEqual([{ user_id: person!.id, role: 'member' }]);
    // Again: the same person, no second row, the handle kept.
    const again = await post(target, { token: token({ sub: 'ada.person@example.com', group: 'group_e1', tenancy_id: 'tenant-e1' }) });
    expect((await auth.sessions.resolve(new Request(BASE, { headers: { cookie: cookieOf(again) } })))?.userId).toBe(person!.id);
    expect(await rows(`SELECT username FROM auth.users WHERE email='ada.person@example.com'`)).toEqual([{ username: person!.username }]);
  });

  it('reuses the account of an address that signed up by email, and an app row with no sign-in yet', async () => {
    const target = await app();
    await pg.query(`INSERT INTO auth."user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES('usr_signed','','signed@example.com',true,now(),now())`);
    await pg.query(`INSERT INTO auth.users(id,email,username,welcome_pending) VALUES('usr_signed','signed@example.com','signed_ab12',true)`);
    const response = await post(target, { token: token({ sub: 'Signed@Example.com', group: 'group_e2', tenancy_id: 'tenant-e2' }) });
    expect(response.status).toBe(303);
    expect((await auth.sessions.resolve(new Request(BASE, { headers: { cookie: cookieOf(response) } })))?.userId).toBe('usr_signed');
    // The existing person is joined, not changed.
    expect(await rows(`SELECT username,welcome_pending FROM auth.users WHERE email='signed@example.com'`)).toEqual([{ username: 'signed_ab12', welcome_pending: true }]);
    expect(await rows(`SELECT 1 FROM auth."user" WHERE email='signed@example.com'`)).toHaveLength(1);
    const [group] = await rows<{ id: string }>(`SELECT id FROM auth.groups WHERE handle='group_e2'`);
    expect(await rows(`SELECT user_id FROM auth.group_members WHERE group_id=$1`, [group!.id])).toEqual([{ user_id: 'usr_signed' }]);
    // An app row without a Better Auth row (`taken@example.com`): the sign-in row is written under the same id.
    await pg.query("UPDATE auth.users SET name='Existing name' WHERE id='usr_taken'");
    const taken = await post(target, { token: token({ name: 'From host', sub: 'taken@example.com', group: 'group_e2', tenancy_id: 'tenant-e2' }) });
    expect((await auth.sessions.resolve(new Request(BASE, { headers: { cookie: cookieOf(taken) } })))?.userId).toBe('usr_taken');
    expect(await rows(`SELECT u.username,u.name,a.name AS auth_name FROM auth.users u JOIN auth."user" a USING (id) WHERE id='usr_taken'`))
      .toEqual([{ username: 'taken_user', name: 'Existing name', auth_name: 'Existing name' }]);
  });

  it('reconciles a split across concurrent browser and backend requests without moving credentials or seats', async () => {
    const address = 'split@example.com';
    const env = {TRUSTED_SIGNIN__ISSUERS:issuers({tokens:true}),
      IDENTITY__SERVICE_AUDIENCES:serviceAudiences({...delegatedService('fixture','http://fixture.localhost:7444','test-secret'),group_principals:true}),
      APP__PUBLIC_BASE_URL:BASE, IDENTITY__SCHEMA:'split_identity'};
    await pg.query('CREATE SCHEMA split_identity');
    await pg.query('CREATE TABLE public.deployment_members (LIKE company_app.deployment_members)');
    await pg.query("ALTER TABLE public.identity_settings ADD COLUMN api_audiences text[] DEFAULT '{}', ADD COLUMN service_audiences text[] DEFAULT '{}'");
    await pg.query('UPDATE public.identity_settings SET api_audiences=ARRAY[$1], service_audiences=ARRAY[$2]', [BASE+'/api','http://fixture.localhost:7444']);
    for (const statement of identityViewStatements({auth:'auth',app:'public',read:'split_identity'})) await pg.query(statement);
    const options = await testAuthOptions({env, sessions:sessionStoreOf(auth), identityTransactions:db, identityDb:db});
    const target = await assemble(authParts(options));
    const replica = await assemble(authParts({...options}));
    await pg.query(`INSERT INTO auth."user"(id,name,email,"emailVerified","createdAt","updatedAt")
      VALUES('usr_split_auth','Other name',$1,true,now(),now())`, [address]);
    await pg.query(`INSERT INTO auth.users(id,email,name,username)
      VALUES('usr_split_app',upper($1),'Canonical name','canonical_user'),('usr_split_auth',NULL,'Other name','other_user')`, [address]);
    await pg.query(`INSERT INTO auth.account(id,"accountId","providerId","userId","createdAt","updatedAt")
      VALUES('acc_split','fixture-subject','fixture-provider','usr_split_auth',now(),now())`);
    await pg.query(`INSERT INTO auth.groups(id,handle,name,created_by,parent_id,trusted_issuer,tenancy_id)
      VALUES('grp_split_team','split_team','Split team','usr_split_auth','grp_parent','issuer-a','split_team')`);
    await pg.query(`INSERT INTO auth.group_members(group_id,user_id,role) VALUES
      ('grp_plain','usr_split_auth','admin'),('grp_parent','usr_split_app','member'),('grp_split_team','usr_split_auth','admin')`);
    await pg.query(`INSERT INTO auth.tokens(id,token_hash,user_id) VALUES('tok_split',$1,'usr_split_auth')`, ['a'.repeat(64)]);
    const oldCookie = (await auth.sessions.start('usr_split_auth')).map(c => c.split(';')[0]).join('; ');
    const oldSession = (await auth.sessions.resolve(new Request(BASE,{headers:{cookie:oldCookie}})))!;
    const change = await auth.handler(new Request(BASE+'/api/auth/change-email',{
      method:'POST', headers:{cookie:oldCookie,'content-type':'application/json',origin:BASE},
      body:JSON.stringify({newEmail:'change-target@example.com',callbackURL:'/'}),
    }));
    expect(change.status).toBe(200);
    const confirm = mail.find(m => m.kind==='change-email' && m.to===address)!;
    expect((await auth.handler(new Request(confirm.url!,{headers:{cookie:oldCookie}}))).status).toBeLessThan(400);
    const oldVerification = mail.find(m => m.kind==='verify-email' && m.to==='change-target@example.com')!;
    const legacyLink = new URL(oldVerification.url!);
    legacyLink.searchParams.set('token', await signJWT({
      email:address, updateTo:'change-target@example.com', requestType:'change-email-verification',
    }, SECRET));

    await refused(await post(target,{token:token({sub:address,group:'plain_team'})}),403,'group_conflict');
    expect(await auth.sessions.resolve(new Request(BASE,{headers:{cookie:oldCookie}}))).toMatchObject(oldSession);
    expect(await rows(`SELECT id FROM auth."user" WHERE lower(email)=$1`, [address])).toEqual([{id:'usr_split_auth'}]);

    const backend = (sub: string, role = 'member') => replica.request(BASE+'/api/auth/trusted-token',{
      method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({token:token({sub,group:'split_team'}),audience:'fixture',role}),
    });
    const [browser, issued] = await Promise.all([
      post(target,{token:token({sub:address.toUpperCase(),group:'split_team'})}), backend(address),
    ]);
    expect(browser.status).toBe(303);
    expect(issued.status, await issued.clone().text()).toBe(200);
    expect(await auth.sessions.resolve(new Request(BASE,{headers:{cookie:cookieOf(browser)}})))
      .toMatchObject({userId:'usr_split_app',email:address,emailVerified:true});
    expect(await rows(`SELECT id,email,name,username FROM auth.users WHERE id LIKE 'usr_split_%' ORDER BY id`))
      .toEqual([{id:'usr_split_app',email:address,name:'Canonical name',username:'canonical_user'},
        {id:'usr_split_auth',email:null,name:'Other name',username:'other_user'}]);
    expect(await auth.sessions.resolve(new Request(BASE,{headers:{cookie:oldCookie}})))
      .toMatchObject({userId:'usr_split_auth',sessionId:oldSession.sessionId,email:expect.stringMatching(/\.invalid$/),emailVerified:false});
    expect(await rows(`SELECT "userId" FROM auth.account WHERE id='acc_split'`)).toEqual([{userId:'usr_split_auth'}]);
    expect(await rows(`SELECT user_id FROM auth.tokens WHERE id='tok_split'`)).toEqual([{user_id:'usr_split_auth'}]);
    expect(await rows(`SELECT g.handle,m.user_id,m.role FROM auth.group_members m JOIN auth.groups g ON g.id=m.group_id
      WHERE m.user_id LIKE 'usr_split_%' ORDER BY g.handle,m.user_id`)).toEqual([
      {handle:'parent_team',user_id:'usr_split_app',role:'member'}, {handle:'plain_team',user_id:'usr_split_auth',role:'admin'},
      {handle:'split_team',user_id:'usr_split_app',role:'member'}, {handle:'split_team',user_id:'usr_split_auth',role:'admin'},
    ]);
    expect(await rows(`SELECT t.issued_by FROM auth.tokens t JOIN auth.groups g ON g.id=t.group_id WHERE g.handle='split_team'`))
      .toEqual([{issued_by:'usr_split_app'}]);
    for (const link of [oldVerification.url!,legacyLink]) {
      expect((await auth.handler(new Request(link))).headers.getSetCookie()).toEqual([]);
    }
    expect(await rows(`SELECT email FROM auth."user" WHERE id='usr_split_app'`)).toEqual([{email:address}]);
    const otpCookie = await signInByOtp(auth,BASE,address,() => mail.findLast(m => m.kind==='otp' && m.to===address)!.otp!);
    expect(await auth.sessions.resolve(new Request(BASE,{headers:{cookie:otpCookie}})))
      .toMatchObject({userId:'usr_split_app',email:address,emailVerified:true});
    const editor = await backend(address,'editor');
    expect(editor.status).toBe(403);
    expect(await editor.json()).toMatchObject({error:'group_level_not_held'});
    expect((await backend('bad@@example.com')).status).toBe(401);
  });

  it('restores a displaced handle account to its issuer-proven synthetic address', async () => {
    const target = await app();
    const group = 'restored_split_team', handle = 'restored_split_handle', address = 'restored-split@example.com';
    const send = (sub:string) => post(target,{token:token({sub,group})});
    const identity = (response:Response) => auth.sessions.resolve(new Request(BASE,{headers:{cookie:cookieOf(response)}}));
    const before = await identity(await send(handle));
    expect(before).toMatchObject({email:handle+'@issuer-a.trusted-issuer.invalid'});
    await pg.query(`UPDATE auth."user" SET email=$2 WHERE id=$1`, [before!.userId,address]);
    await pg.query("INSERT INTO auth.users(id,email) VALUES('usr_restored_split',$1)", [address]);
    expect(await identity(await send(address))).toMatchObject({userId:'usr_restored_split',email:address});
    expect(await identity(await send(handle))).toMatchObject({userId:before!.userId,email:before!.email,emailVerified:true});
    expect(await rows('SELECT "userId" FROM auth.account WHERE "accountId"=$1',[handle])).toEqual([{userId:before!.userId}]);
  });

  it('keeps ambiguous alternate addresses and unproven canonical credentials isolated', async () => {
    const target = await app();
    await pg.query(`INSERT INTO auth."user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES
      ('usr_ambiguous_auth','','ambiguous@example.com',true,now(),now()),
      ('usr_unproven','','unproven@example.com',false,now(),now()),
      ('usr_alternate_auth','','alternate@example.com',true,now(),now())`);
    await pg.query(`INSERT INTO auth.users(id,email) VALUES
      ('usr_ambiguous_app','ambiguous@example.com'),('usr_ambiguous_auth','independent@example.com'),
      ('usr_unproven','unproven@example.com'),('usr_ambiguous_case_a','case@example.com'),
      ('usr_ambiguous_case_b','CASE@example.com'),('usr_alternate_app','alternate@example.com'),
      ('usr_alternate_auth','unverified-alternate@example.com')`);
    await pg.query(`INSERT INTO auth.account(id,"accountId","providerId","userId","createdAt","updatedAt")
      VALUES('acc_unproven','fixture-unproven','fixture-provider','usr_unproven',now(),now()),
            ('acc_ambiguous','fixture-ambiguous','fixture-provider','usr_ambiguous_auth',now(),now())`);
    for (const sub of ['ambiguous@example.com','unproven@example.com','case@example.com'])
      await refused(await post(target,{token:token({sub,group:'ambiguous_team'})}),403,'identity_projection_conflict');
    expect(await rows(`SELECT id,email,"emailVerified" FROM auth."user"
      WHERE id IN ('usr_ambiguous_app','usr_ambiguous_auth','usr_unproven') ORDER BY id`)).toEqual([
      {id:'usr_ambiguous_auth',email:'ambiguous@example.com',emailVerified:true},
      {id:'usr_unproven',email:'unproven@example.com',emailVerified:false},
    ]);
    expect(await rows(`SELECT 1 FROM auth.groups WHERE handle='ambiguous_team'`)).toEqual([]);
  });

  it('repairs missing projections and fails closed when a matching ID has a different email', async () => {
    const target = await app();
    await pg.query(`INSERT INTO auth."user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES
      ('usr_auth_only','','auth-only@example.com',false,now(),now()),
      ('usr_placeholder','','placeholder@example.com',true,now(),now()),
      ('usr_mismatch_a','','auth-address@example.com',true,now(),now()),
      ('usr_mismatch_b','','other-address@example.com',true,now(),now())`);
    await pg.query(`INSERT INTO auth.users(id,email,username) VALUES
      ('usr_placeholder',NULL,'existing_handle'),
      ('usr_mismatch_a','separate-address@example.com',NULL),
      ('usr_mismatch_b','app-address@example.com',NULL)`);
    const send = (sub:string) => post(target,{token:token({sub,previous_handle:'taken_user',group:'projection_team'})});
    for (const [sub,userId] of [['auth-only@example.com','usr_auth_only'],['placeholder@example.com','usr_placeholder']]) {
      const response = await send(sub!);
      expect(response.status).toBe(303);
      expect(await auth.sessions.resolve(new Request(BASE,{headers:{cookie:cookieOf(response)}})))
        .toMatchObject({userId,email:sub,emailVerified:true});
    }
    for (const sub of ['auth-address@example.com','app-address@example.com'])
      await refused(await send(sub),403,'identity_projection_conflict');
    expect(await rows("SELECT id,email,username FROM auth.users WHERE id='usr_placeholder'"))
      .toEqual([{id:'usr_placeholder',email:'placeholder@example.com',username:'existing_handle'}]);
    expect(await rows("SELECT 1 FROM auth.group_members WHERE user_id LIKE 'usr_mismatch_%'")).toEqual([]);
  });

  it('lets two issuers sign the same address in, each adding the person only to its own groups', async () => {
    const target = await app({ TRUSTED_SIGNIN__ISSUERS: twoIssuers() });
    const sub = 'both@example.com';
    expect((await post(target, { token: token({ sub, group: 'group_a1', tenancy_id: 'tenant-a1' }) })).status).toBe(303);
    expect((await post(target, { token: token({ iss: 'issuer-b', sub, group: 'group_b1', tenancy_id: 'tenant-b1' }, { key: otherKeys.privateKey }) })).status).toBe(303);
    const people = await rows<{ id: string }>(`SELECT id FROM auth.users WHERE email=$1`, [sub]);
    expect(people).toHaveLength(1);
    const held = async () => (await rows<{ handle: string }>(`SELECT g.handle FROM auth.group_members m JOIN auth.groups g ON g.id=m.group_id WHERE m.user_id=$1 ORDER BY 1`, [people[0]!.id])).map(r => r.handle);
    expect(await held()).toEqual(['group_a1', 'group_b1']);
    // Issuer A adds another group. Both earlier memberships survive.
    expect((await post(target, { token: token({ sub, group: 'group_a2', tenancy_id: 'tenant-a2' }) })).status).toBe(303);
    expect(await held()).toEqual(['group_a1', 'group_a2', 'group_b1']);
    // A group stays its creator's: issuer B may not join issuer A's.
    await refused(await post(target, { token: token({ iss: 'issuer-b', sub, group: 'group_a2', tenancy_id: 'tenant-a2' }, { key: otherKeys.privateKey }) }), 403, 'group_conflict');
  });

  it('refuses a malformed or reserved address, so no subject names an issuer\'s handle person', async () => {
    const target = await app();
    for (const sub of ['user_1@issuer-a.trusted-issuer.invalid', 'x@example.invalid', 'not@an@address', '@example.com', 'a b@example.com', 'x@localhost', `${'a'.repeat(65)}@example.com`])
      await refused(await post(target, { token: token({ sub, group: 'group_e3' }) }), 401, 'invalid_claims');
    expect(await rows(`SELECT 1 FROM auth.groups WHERE handle='group_e3'`)).toEqual([]);
  });

  it.each(['named_reader', 'named@example.com'])('refreshes only supplied names for %s after admission', async sub => {
    const target = await app();
    const group = sub.includes('@') ? 'named_email_team' : 'named_handle_team';
    const claims = { sub, group };
    const names = () => rows(`SELECT u.id, u.username, u.email, u.name, a.name AS auth_name, g.id AS group_id, g.name AS group_name
      FROM auth.groups g JOIN auth.group_members m ON m.group_id=g.id JOIN auth.users u ON u.id=m.user_id
      JOIN auth."user" a ON a.id=u.id WHERE g.handle=$1`, [group]);
    const first = {name:'River', group_name:'Sample team'};
    expect((await post(target, {token:token({...claims, ...first})})).status).toBe(303);
    const [before] = await names();
    expect(before).toMatchObject({...first, auth_name:'River'});
    for (const patch of [{name:'Robin'}, {group_name:'Renamed team'}, {}])
      expect((await post(target, {token:token({...claims, ...patch})})).status).toBe(303);
    const denied = assemble(authParts(await testAuthOptions({env:{TRUSTED_SIGNIN__ISSUERS:issuers()},
      sessions:sessionStoreOf(auth), identityTransactions:db, admitIdentity:async()=>false})));
    await refused(await post(denied, {token:token({...claims, ...first})}), 403, 'deployment_admission_required');
    const expected = sub.includes('@') ? 'River' : 'Robin';
    expect(await names()).toEqual([{...before, name:expected, auth_name:expected, group_name:'Renamed team'}]);
  });

  it('preserves a personal name across both hosts and fills an empty email name once', async () => {
    const target = await app({ TRUSTED_SIGNIN__ISSUERS: twoIssuers() });
    for (const [id, initial] of [['named_account', 'Chosen Self'], ['empty_account', '']] as const) {
      const sub = id + '@example.com';
      await pg.query(`INSERT INTO auth."user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,true,now(),now())`,[id,initial,sub]);
      await pg.query('INSERT INTO auth.users(id,email,name) VALUES($1,$2,$3)',[id,sub,initial]);
      const names = () => rows('SELECT u.name, a.name AS auth_name FROM auth.users u JOIN auth."user" a ON a.id=u.id WHERE u.id=$1',[id]);
      expect((await post(target,{token:token({sub, group:'name_group_a', name:'From A'})})).status).toBe(303);
      expect(await names()).toEqual([{name:initial || 'From A',auth_name:initial || 'From A'}]);
      expect((await post(target,{token:token({iss:'issuer-b',sub,group:'name_group_b',name:'From B'},{key:otherKeys.privateKey})})).status).toBe(303);
      expect(await names()).toEqual([{name:initial || 'From A',auth_name:initial || 'From A'}]);
    }
  });

  it('keeps callbackUrl on this origin', async () => {
    const target = await app();
    for (const callbackUrl of ['//elsewhere.example/x', 'https://elsewhere.example/x', '/\\elsewhere.example', 'javascript:alert(1)', '/a/..//elsewhere.example', '/.//elsewhere.example'])
      expect((await post(target, { token: token(), callbackUrl })).headers.get('location')).toMatch(/^\/\?group=grp_\w+$/);
    expect((await post(target, { token: token(), callbackUrl: '/a/b?c=1#d' })).headers.get('location')).toMatch(/^\/a\/b\?c=1&group=grp_\w+#d$/);
  });

  it('refuses a missing parent group, and is off without a configured issuer', async () => {
    await refused(await post(await app({ TRUSTED_SIGNIN__ISSUERS: issuers({ parentGroup: 'no_such_team' }) }), { token: token({ sub: 'user_6', group: 'group_6' }) }), 503, 'parent_group_missing');
    expect(await rows(`SELECT 1 FROM auth.users WHERE username='user_6'`)).toEqual([]);
    await refused(await post(await app({}), { token: token() }), 404, 'not_found');
  });

  it('never routes the server-only session door', async () => {
    const target = await app();
    const [person] = await rows<{ id: string }>(`SELECT id FROM auth.users WHERE username='user_1'`);
    for (const path of ['/api/auth/trusted-session', '/api/auth/trustedSession']) {
      const response = await target.request(`${BASE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ userId: person!.id }) });
      expect(response.status).toBe(404);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
  });

  it('refuses a malformed issuer setting at mount, naming the setting', async () => {
    await expect(app({ TRUSTED_SIGNIN__ISSUERS: '{' })).rejects.toThrow(/TRUSTED_SIGNIN__ISSUERS/);
    await expect(app({ TRUSTED_SIGNIN__ISSUERS: issuers({ publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'AA', d: 'secret' } }) })).rejects.toThrow(/publicJwk/);
  });
});
