/**
 * FOLLOWS IN THE TRASH AND ON TRANSFER (rule 4, lib/artifact-access leader): deleting a leader takes its followers to
 * the trash at its stamp and restoring it brings them back; a follower never comes back alone into a trash its access
 * lives in; the trash lists followers under their leader; transferring a leader carries its followers, and a follower
 * is never transferred on its own.
 */
import { describe, expect, it } from 'vitest';
import { useAppHarness } from '@/__tests__/harness';
import { FollowsLeader, createArtifact, setLeader, transferArtifact } from '@/lib/artifacts';
import { createGroup } from '@/lib/groups';
import { listTrashFor, restoreArtifactFor, trashArtifactFor } from '@/lib/workspace';
import { account, head, mine, sql } from '@/__tests__/artifact-fixtures';

useAppHarness();

describe('rule 4: a leader\'s followers go to the trash with it and come back together', () => {
  it('cascades the stamp, lists them under the leader, restores them together and never one alone', async () => {
    const owner = await account('owner@example.test');
    const page = await mine(owner, 'Page'), a = await mine(owner, 'A'), b = await mine(owner, 'B'), other = await mine(owner, 'Other');
    await setLeader(owner, a.id, page.id);
    await setLeader(owner, b.id, page.id);
    // An uploader-stored follower is the leader's owner's too, and goes with it.
    await sql('UPDATE artifacts SET user_id=$2 WHERE id=$1', [b.id, (await account('uploader@example.test')).userId]);
    const trashed = await trashArtifactFor(owner, page.id);
    expect(new Set(trashed)).toEqual(new Set([page.id, a.id, b.id]));
    const stamp = (await head(page.id)).deleted_at;
    expect((await head(a.id)).deleted_at).toEqual(stamp);
    expect((await head(b.id)).deleted_at).toEqual(stamp);
    expect((await head(other.id)).deleted_at).toBeNull();
    const listed = await listTrashFor(owner);
    expect(listed.map((entry) => entry.id)).toEqual([page.id]);
    expect(listed[0]!.followers).toBe(2);
    // A follower alone: refused by name while its leader is in the trash.
    await expect(restoreArtifactFor(owner, a.id)).rejects.toBeInstanceOf(FollowsLeader);
    expect((await head(a.id)).deleted_at).not.toBeNull();
    await restoreArtifactFor(owner, page.id);
    for (const id of [page.id, a.id, b.id]) expect((await head(id)).deleted_at).toBeNull();
  });

  it('a follower trashed on its own is listed and restored on its own', async () => {
    const owner = await account('owner@example.test');
    const page = await mine(owner, 'Page'), a = await mine(owner, 'A');
    await setLeader(owner, a.id, page.id);
    await trashArtifactFor(owner, a.id);
    expect((await head(page.id)).deleted_at).toBeNull();
    expect((await listTrashFor(owner)).map((entry) => entry.id)).toEqual([a.id]);
    expect(await restoreArtifactFor(owner, a.id)).toMatchObject({ id: a.id });
  });

  it('a follower trashed before its leader stays in the trash when the leader comes back', async () => {
    const owner = await account('owner@example.test');
    const page = await mine(owner, 'Page'), a = await mine(owner, 'A');
    await setLeader(owner, a.id, page.id);
    await trashArtifactFor(owner, a.id);
    await sql("UPDATE artifacts SET deleted_at = deleted_at - interval '1 minute' WHERE id=$1", [a.id]);
    await trashArtifactFor(owner, page.id);
    await restoreArtifactFor(owner, page.id);
    expect((await head(a.id)).deleted_at).not.toBeNull();
  });
});

describe('transfer', () => {
  it('a leader carries its followers to the new owner; a follower alone is refused', async () => {
    const owner = await account('owner@example.test');
    const root = await createGroup(owner.userId, { handle: 'follow_xfer', name: 'Company' });
    const team = await createGroup(owner.userId, { handle: 'follow_xfer_team', name: 'Team', parent_id: root.id });
    const page = await mine(owner, 'Page'), file = await mine(owner, 'File');
    await setLeader(owner, file.id, page.id);
    await expect(transferArtifact(owner, file.id, { type: 'group', id: team.id })).rejects.toMatchObject({ status: 409 });
    const moved = await transferArtifact(owner, page.id, { type: 'group', id: team.id });
    expect(moved?.group_id).toBe(team.id);
    const follower = await head(file.id);
    expect(follower.group_id).toBe(team.id);
    expect(follower.user_id).toBeNull();
    expect(follower.leader_id).toBe(page.id);
  });

  it('a creation stored under a group leader\'s owner is the group\'s', async () => {
    const owner = await account('owner@example.test');
    const root = await createGroup(owner.userId, { handle: 'follow_group', name: 'Company' });
    const group = await createGroup(owner.userId, { handle: 'follow_group_team', name: 'Team', parent_id: root.id });
    const page = await createArtifact(null, owner.userId, { format: 'html', source: '<p>x</p>', meta: {}, title: 'Group page', destination: { type: 'group', id: group.id } });
    const born = await createArtifact(null, owner.userId, { format: 'html', source: '<p>y</p>', meta: {}, title: 'F' }, { leader: { id: page.id, may: 'edit' } });
    expect(await head(born.id)).toMatchObject({ group_id: group.id, user_id: null, leader_id: page.id, visibility: 'private' });
  });
});
