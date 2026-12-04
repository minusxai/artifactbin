/**
 * FOLLOWS (./leader): a follower takes every access from its leader in both languages, keeps its own settings for when
 * it stops following, stays flat, and the places that once decided on a follower's own columns (its own link, its
 * creating token, the dataset read path) decide on the leader's.
 */
import { describe, expect, it } from 'vitest';
import { useAppHarness } from '@/__tests__/harness';
import { identityForUser, mintToken } from '@/lib/accounts';
import { LeaderNotLoaded, accessOf, commentMonitorScope, effectiveRole, editorScope, linkRoleOf, ownerScope, ownsArtifact, policyReaderSql, reactionScope, sharingScope, annotationScope, writerFor, lockAuthorization, type Scope } from '@/lib/artifact-access';
import { FollowRefused, admitRead, canReadArtifact, createArtifact, getArtifactById, getArtifactHeaderById, getLinkReadableArtifact, readableArtifact, readableArtifactHeader, setLeader, updateSharingFor, accessMoved } from '@/lib/artifacts';
import { datasetReadAccess, datasetRole } from '@/lib/dataset-permissions';
import { getDb } from '@/lib/platform';
import { account, dataset, head, mine, readAllPolicy, sql } from '@/__tests__/artifact-fixtures';

useAppHarness();
const reaches = async (scope: Scope, id: string) => (await sql('SELECT id FROM artifacts WHERE id=$1 AND ' + scope.where('$2'), [id, scope.val])).length === 1;
const anon = identityForUser(null, null);
/** Make `follower` follow `leader` through the writer, as their owner. */
const follow = async (owner: Parameters<typeof setLeader>[0], follower: string, leader: string | null) => setLeader(owner, follower, leader);

describe('rule 0: a follower has no access of its own', () => {
  it('reads exactly as its leader does, in JavaScript and SQL; its own unlisted editor link grants nothing', async () => {
    const owner = await account('owner@example.test'), reader = await account('reader@example.test');
    const leader = await mine(owner, 'Leader'), follower = await mine(owner, 'Follower');
    await updateSharingFor(owner, leader.id, { visibility: 'private' });
    await updateSharingFor(owner, follower.id, { visibility: 'unlisted', linkRole: 'editor' });
    await follow(owner, follower.id, leader.id);
    const row = (await getArtifactById(follower.id))!;
    expect(row.leader_id).toBe(leader.id);
    expect(await canReadArtifact(row, reader)).toBe(false);
    expect(await canReadArtifact(row, anon)).toBe(false);
    expect(await effectiveRole(row, reader)).toBe('none');
    expect(linkRoleOf(row)).toBe('none');
    for (const scope of [reactionScope(reader), editorScope(reader), annotationScope(reader), sharingScope(reader)]) expect(await reaches(scope, follower.id)).toBe(false);
    expect(await readableArtifact(reader, follower.id)).toBeNull();
    expect(await readableArtifactHeader(reader, follower.id)).toBeNull();
    // Sharing the LEADER reaches the follower, at the leader's role.
    await updateSharingFor(owner, leader.id, { shares: [{ email: 'reader@example.test', role: 'commenter' }] });
    const now = (await getArtifactById(follower.id))!;
    expect(await canReadArtifact(now, reader)).toBe(true);
    expect(await effectiveRole(now, reader)).toBe('commenter');
    expect(await reaches(reactionScope(reader), follower.id)).toBe(true);
    expect(await reaches(annotationScope(reader), follower.id)).toBe(true);
    expect(await reaches(editorScope(reader), follower.id)).toBe(false);
    // Its own stored settings are kept, untouched.
    expect((await head(follower.id)).visibility).toBe('unlisted');
    expect((await head(follower.id)).link_role).toBe('editor');
  });

  it('its owner is the leader\'s: an uploader\'s follower belongs to the leader\'s owner, and writes resolve as them', async () => {
    const owner = await account('owner@example.test'), uploader = await account('uploader@example.test');
    const leader = await mine(owner, 'Leader'), upload = await mine(uploader, 'Upload');
    await sql('UPDATE artifacts SET leader_id=$2 WHERE id=$1', [upload.id, leader.id]);
    const row = (await getArtifactById(upload.id))!;
    expect(ownsArtifact(row, owner)).toBe(true);
    expect(ownsArtifact(row, uploader)).toBe(false);
    expect(await effectiveRole(row, owner)).toBe('owner');
    expect(await reaches(ownerScope(owner), upload.id)).toBe(true);
    expect(await reaches(ownerScope(uploader), upload.id)).toBe(false);
    expect(writerFor(row).userId).toBe(owner.userId);
  });

  it('a row decided without its leader fails closed rather than on its own columns', async () => {
    const owner = await account('owner@example.test');
    const leader = await mine(owner, 'Leader'), follower = await mine(owner, 'Follower');
    await follow(owner, follower.id, leader.id);
    const bare = (await sql<{ id: string; user_id: string; token_id: null; visibility: 'private'; link_role: null; leader_id: string }>('SELECT id,user_id,token_id,visibility,link_role,leader_id FROM artifacts WHERE id=$1', [follower.id]))[0]!;
    expect(() => ownsArtifact(bare, owner)).toThrow(LeaderNotLoaded);
    expect(() => accessOf({ id: 'x', user_id: owner.userId } as never)).toThrow(LeaderNotLoaded);
    // A trashed leader: the follower decides as a private row nobody owns.
    await sql('UPDATE artifacts SET deleted_at=now() WHERE id=$1', [leader.id]);
    const orphan = (await getArtifactById(follower.id))!;
    expect(orphan.leader).toBeNull();
    expect(ownsArtifact(orphan, owner)).toBe(false);
    expect(await reaches(ownerScope(owner), follower.id)).toBe(false);
  });

  it('a dataset following a page keeps its own rules and reads the page\'s audience', async () => {
    const owner = await account('owner@example.test'), stranger = await account('stranger@example.test');
    const leader = await mine(owner, 'Page');
    const data = await dataset(owner, readAllPolicy());
    await updateSharingFor(owner, data.id, { visibility: 'public' });
    await updateSharingFor(owner, leader.id, { visibility: 'private' });
    await follow(owner, data.id, leader.id);
    const row = (await getArtifactById(data.id))!;
    // Probe: the dataset read path decided on the dataset's own `public`; now both decisions agree.
    expect(await canReadArtifact(row, stranger)).toBe(false);
    expect(await readableArtifact(stranger, data.id)).toBeNull();
    expect((await datasetReadAccess(row, stranger)).allowed).toBe(false);
    expect(await datasetRole(row, owner)).toBe('owner');
    // The page made public: its audience reaches the dataset, through the dataset's own select rules.
    await updateSharingFor(owner, leader.id, { visibility: 'public' });
    const open = (await getArtifactById(data.id))!;
    expect(await canReadArtifact(open, stranger)).toBe(true);
    expect((await datasetReadAccess(open, stranger)).allowed).toBe(true);
    // The document-editor grant reaches html pages only: never this dataset, whatever its leader is.
    const admin = { ...stranger, documentEditor: true };
    expect(await effectiveRole(open, admin)).toBe('viewer');
  });

  it('a file following a dataset is read as the dataset is, by the dataset\'s own rule', async () => {
    const owner = await account('owner@example.test'), stranger = await account('stranger@example.test');
    const data = await dataset(owner, { version: 3, tables: [] });
    const file = await mine(owner, 'Upload');
    await updateSharingFor(owner, data.id, { visibility: 'unlisted' });
    await follow(owner, file.id, data.id);
    // No select rule: the dataset reads to no stranger, and nor does its file, whatever the link says.
    expect(await canReadArtifact((await getArtifactById(data.id))!, stranger)).toBe(false);
    expect(await canReadArtifact((await getArtifactById(file.id))!, stranger)).toBe(false);
    expect(await canReadArtifact((await getArtifactById(file.id))!, owner)).toBe(true);
    await sql('UPDATE artifacts SET dataset_policy=$2::jsonb, policy_revision=policy_revision+1 WHERE id=$1', [data.id, JSON.stringify(readAllPolicy())]);
    expect(await canReadArtifact((await getArtifactById(file.id))!, stranger)).toBe(true);
  });
});

describe('the raw SQL fragments decide over the leader too', () => {
  it('policyReaderSql and commentMonitorScope reach a follower exactly as its leader', async () => {
    const owner = await account('owner@example.test'), stranger = await account('stranger@example.test');
    const leader = await mine(owner, 'Leader'), data = await dataset(owner);
    await updateSharingFor(owner, leader.id, { visibility: 'private' });
    await updateSharingFor(owner, data.id, { visibility: 'public' });
    await follow(owner, data.id, leader.id);
    const policyReads = async () => (await sql(`SELECT id FROM artifacts WHERE id=$1 AND ${policyReaderSql('$2', '$3')}`, [data.id, stranger.userId, null])).length === 1;
    expect(await policyReads()).toBe(false);
    expect(await reaches(commentMonitorScope(stranger), data.id)).toBe(false);
    await updateSharingFor(owner, leader.id, { shares: [{ email: 'stranger@example.test', role: 'commenter' }] });
    expect(await policyReads()).toBe(true);
    expect(await reaches(commentMonitorScope(stranger), data.id)).toBe(true);
  });
});

describe('the four fail-open probes', () => {
  it('its own unlisted link: getLinkReadableArtifact refuses a follower of a private leader', async () => {
    const owner = await account('owner@example.test');
    const leader = await mine(owner, 'Leader'), file = await mine(owner, 'File');
    await updateSharingFor(owner, leader.id, { visibility: 'private' });
    await updateSharingFor(owner, file.id, { visibility: 'unlisted' });
    await follow(owner, file.id, leader.id);
    expect(await getLinkReadableArtifact(file.id)).toBeNull();
    await updateSharingFor(owner, leader.id, { visibility: 'unlisted' });
    expect((await getLinkReadableArtifact(file.id))?.id).toBe(file.id);
  });

  it('its creating token: admitRead admits the leader\'s creating token, never the follower\'s own', async () => {
    const owner = await account('owner@example.test');
    const own = await mintToken('own', null), other = await mintToken('other', null);
    const leader = await createArtifact(other.id, null, { format: 'html', source: '<p>L</p>', meta: {}, title: 'L', visibility: 'unlisted' });
    const file = await createArtifact(own.id, null, { format: 'html', source: '<p>F</p>', meta: {}, title: 'F', visibility: 'unlisted' });
    await sql('UPDATE artifacts SET visibility=$2 WHERE id=$1', [leader.id, 'private']);
    await sql('UPDATE artifacts SET leader_id=$2 WHERE id=$1', [file.id, leader.id]);
    const row = (await getArtifactById(file.id))!;
    expect(await admitRead(row, identityForUser(null, own.id))).toBe(false);
    expect(await admitRead(row, identityForUser(null, other.id))).toBe(true);
    expect(await admitRead(row, owner)).toBe(false);
  });

});

describe('rules 1–3: one leader, flat, re-pointed', () => {
  it('following another leader moves the row; self, a follower as leader, and a stranger\'s rows are refused', async () => {
    const owner = await account('owner@example.test'), other = await account('other@example.test');
    const a = await mine(owner, 'A'), b = await mine(owner, 'B'), x = await mine(owner, 'X'), theirs = await mine(other, 'Theirs');
    await follow(owner, x.id, a.id);
    await follow(owner, x.id, b.id);
    expect((await head(x.id)).leader_id).toBe(b.id);
    await expect(follow(owner, a.id, a.id)).rejects.toMatchObject({ code: 'self' });
    await expect(follow(owner, a.id, x.id)).rejects.toMatchObject({ code: 'leader_follows' });
    await expect(follow(owner, theirs.id, a.id)).rejects.toBeInstanceOf(FollowRefused);
    await expect(follow(owner, a.id, theirs.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(follow(other, x.id, null)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('a leader with followers that starts following takes its followers with it (rule 3); no chain remains', async () => {
    const owner = await account('owner@example.test');
    const l = await mine(owner, 'L'), m = await mine(owner, 'M'), f1 = await mine(owner, 'F1'), f2 = await mine(owner, 'F2');
    await follow(owner, f1.id, l.id);
    await follow(owner, f2.id, l.id);
    const before = (await head(f1.id)).sharing_revision ?? 0;
    const { changed } = await follow(owner, l.id, m.id);
    expect(new Set(changed)).toEqual(new Set([l.id, f1.id, f2.id]));
    for (const id of [l.id, f1.id, f2.id]) expect((await head(id)).leader_id).toBe(m.id);
    expect((await head(f1.id)).sharing_revision).toBe(before + 1);
    expect(await sql('SELECT 1 FROM artifacts f JOIN artifacts l ON l.id=f.leader_id WHERE l.leader_id IS NOT NULL')).toEqual([]);
  });

  it('a creation naming a follower as its leader follows that follower\'s leader, private, under the leader\'s owner', async () => {
    const owner = await account('owner@example.test'), editor = await account('editor@example.test');
    const leader = await mine(owner, 'Page'), mid = await mine(owner, 'Mid');
    await follow(owner, mid.id, leader.id);
    await updateSharingFor(owner, leader.id, { shares: [{ email: 'editor@example.test', role: 'editor' }] });
    const born = await createArtifact(null, editor.userId, { format: 'html', source: '<p>x</p>', meta: {}, title: 'Born', visibility: 'public' }, { leader: { id: mid.id, may: 'edit' } });
    const row = await head(born.id);
    expect(row.leader_id).toBe(leader.id);
    expect(row.visibility).toBe('private');
    expect(row.user_id).toBe(owner.userId);
    expect(row.creator_user_id).toBe(editor.userId);
    // Someone who may not edit the leader cannot create a follower of it.
    const stranger = await account('stranger@example.test');
    await expect(createArtifact(null, stranger.userId, { format: 'html', source: '<p>y</p>', meta: {}, title: 'No' }, { leader: { id: leader.id, may: 'edit' } })).rejects.toBeInstanceOf(FollowRefused);
  });
});

describe('rule 5: stopping following', () => {
  it('restores the row\'s own settings exactly, in JavaScript and SQL', async () => {
    const owner = await account('owner@example.test'), reader = await account('reader@example.test');
    const leader = await mine(owner, 'Leader'), follower = await mine(owner, 'Follower');
    await updateSharingFor(owner, leader.id, { visibility: 'private' });
    await updateSharingFor(owner, follower.id, { visibility: 'unlisted', shares: [{ email: 'reader@example.test', role: 'editor' }] });
    await follow(owner, follower.id, leader.id);
    expect(await effectiveRole((await getArtifactById(follower.id))!, reader)).toBe('none');
    await follow(owner, follower.id, null);
    const row = (await getArtifactById(follower.id))!;
    expect(row.leader_id).toBeNull();
    expect(await effectiveRole(row, reader)).toBe('editor');
    expect(await reaches(editorScope(reader), follower.id)).toBe(true);
  });
});

describe('locks and invalidation', () => {
  it('lockAuthorization holds a follower\'s leader, and accessMoved sees the leader\'s change', async () => {
    const owner = await account('owner@example.test');
    const leader = await mine(owner, 'Leader'), data = await dataset(owner);
    await follow(owner, data.id, leader.id);
    const db = await getDb();
    const seen: string[] = [];
    await db.transaction(async (tx) => {
      const spy = { query: async (text: string, params?: unknown[]) => { seen.push(`${text} ${JSON.stringify(params ?? [])}`); return tx.query(text, params as never); } };
      await lockAuthorization(spy as never, { write: data.id });
    });
    expect(seen.some((line) => line.includes('FOR SHARE') && line.includes(leader.id))).toBe(true);
    const decided = (await getArtifactHeaderById(data.id))!;
    await updateSharingFor(owner, leader.id, { visibility: 'public' });
    expect(accessMoved(decided, (await getArtifactHeaderById(data.id))!)).toBe(true);
  });
});
