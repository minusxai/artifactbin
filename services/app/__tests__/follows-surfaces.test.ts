/**
 * FOLLOWS AT THE DOORS (lib/artifact-access leader, rules 0, 5 and 7): creating a follower with `leader_id`, following
 * and unfollowing through PUT /api/my/artifacts/:id/leader, the sharing door refusing a follower by name and showing
 * what it reverts to, the editor read naming the leader and listing a leader's followers, and listings hiding followers.
 */
import { describe, expect, it } from 'vitest';
import { request, params, useAppHarness, mintAccountToken } from '@/__tests__/harness';
import { PUT as putSharing, GET as getSharing } from '@/app/api/my/artifacts/[id]/sharing/route';
import { PUT as putLeader } from '@/app/api/my/artifacts/[id]/leader/route';
import { GET as getMine } from '@/app/api/my/artifacts/[id]/route';
import { createUser } from '@/lib/accounts/testing';
import { listArtifactPageFor, selectChildren, updateSharingFor, createArtifact } from '@/lib/artifacts';
import { listOwnedArtifacts } from '@/lib/workspace';
import { account, head, mine, postArtifact, sql } from '@/__tests__/artifact-fixtures';

useAppHarness();
const session = (user: { userId: string; email?: string | null }) => ({ credential: 'session' as const, userId: user.userId, email: user.email ?? 'x@example.test', emailVerified: true });
const body = async (response: Response) => ({ status: response.status, json: (await response.json()) as Record<string, any> });

describe('creating and changing a follower', () => {
  it('POST /api/artifacts with leader_id creates a private follower under the leader\'s owner, for an editor only', async () => {
    const owner = await createUser({ email: 'owner@example.test' }), editor = await createUser({ email: 'editor@example.test' }), stranger = await createUser({ email: 'stranger@example.test' });
    const ownerToken = await mintAccountToken('o', owner.id), editorToken = await mintAccountToken('e', editor.id), strangerToken = await mintAccountToken('s', stranger.id);
    const page = await body(await postArtifact(ownerToken.token, { html: '<p>Page</p>', title: 'Page', visibility: 'unlisted' }));
    await updateSharingFor({ ...session({ userId: owner.id }), tokenId: null, documentEditor: false } as never, page.json.id, { shares: [{ email: 'editor@example.test', role: 'editor' }] });
    const created = await body(await postArtifact(editorToken.token, { html: '<p>F</p>', title: 'F', leader_id: page.json.id }));
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ leader_id: page.json.id, leader: { id: page.json.id, title: 'Page' }, visibility: 'private' });
    expect(await head(created.json.id)).toMatchObject({ user_id: owner.id, creator_user_id: editor.id, leader_id: page.json.id });
    expect((await body(await postArtifact(strangerToken.token, { html: '<p>x</p>', leader_id: page.json.id }))).json).toMatchObject({ error: 'leader_not_found' });
    expect((await body(await postArtifact(editorToken.token, { html: '<p>x</p>', leader_id: page.json.id, visibility: 'public' }))).json).toMatchObject({ error: 'leader_owns_access' });
  });

  it('PUT .../leader follows and unfollows; sharing on a follower is refused by name; the state shows what it reverts to', async () => {
    const owner = await account('owner@example.test');
    const leader = await mine(owner, 'Leader'), file = await mine(owner, 'File');
    await updateSharingFor(owner, file.id, { visibility: 'unlisted', shares: [{ email: 'friend@example.test', role: 'viewer' }] });
    const followed = await body(await putLeader(request(`/api/my/artifacts/${file.id}/leader`, { method: 'PUT', origin: 'same', actor: session(owner), json: { leader_id: leader.id } }), params(file.id)));
    expect(followed).toMatchObject({ status: 200, json: { leader_id: leader.id, leader: { id: leader.id, title: 'Leader' } } });
    expect((await body(await putLeader(request(`/api/my/artifacts/${leader.id}/leader`, { method: 'PUT', origin: 'same', actor: session(owner), json: { leader_id: file.id } }), params(leader.id)))).json).toMatchObject({ error: 'follow_refused', reason: 'leader_follows' });
    const refused = await body(await putSharing(request(`/api/my/artifacts/${file.id}/sharing`, { method: 'PUT', origin: 'same', actor: session(owner), json: { visibility: 'public' } }), params(file.id)));
    expect(refused).toMatchObject({ status: 409, json: { error: 'artifact_follows_leader', leader: { id: leader.id, title: 'Leader' } } });
    // A person reads one plain sentence; the code field alone is for machines (no route, no JSON in the words).
    expect(refused.json.message).toBe('This follows Leader: its access is that page\'s. Stop following to set its own.');
    expect(JSON.stringify([refused.json.message, refused.json.hint])).not.toMatch(/\/api\/|leader_id|PUT/);
    const state = (await body(await getSharing(request(`/api/my/artifacts/${file.id}/sharing`, { actor: session(owner) }), params(file.id)))).json;
    // Its own settings, superseded: exactly what stopping following gives back.
    expect(state).toMatchObject({ leader_id: leader.id, canStopFollowing: true, visibility: 'unlisted', shares: [{ email: 'friend@example.test', role: 'viewer' }] });
    const editorRead = (await body(await getMine(request(`/api/my/artifacts/${leader.id}`, { actor: session(owner) }), params(leader.id)))).json;
    expect(editorRead.followers).toEqual([{ id: file.id, title: 'File', format: 'html' }]);
    expect((await body(await getSharing(request(`/api/my/artifacts/${leader.id}/sharing`, { actor: session(owner) }), params(leader.id)))).json.followers).toBe(1);
    const back = await body(await putLeader(request(`/api/my/artifacts/${file.id}/leader`, { method: 'PUT', origin: 'same', actor: session(owner), json: { leader_id: null } }), params(file.id)));
    expect(back.json).toMatchObject({ leader_id: null, leader: null });
    expect((await head(file.id)).visibility).toBe('unlisted');
  });
});

describe('rule 7: listings hold no followers', () => {
  it('the owner\'s collection, owned listing and a folder\'s shelf leave a follower out', async () => {
    const owner = await account('owner@example.test');
    const folder = await createArtifact(null, owner.userId, { format: 'folder', source: null, meta: {}, title: 'Box' });
    const leader = await mine(owner, 'Leader'), file = await mine(owner, 'File', { ancestor_ids: [folder.id] });
    await sql('UPDATE artifacts SET leader_id=$2 WHERE id=$1', [file.id, leader.id]);
    const ids = (await listArtifactPageFor(owner, 50)).rows.map((row) => row.id);
    expect(ids).toContain(leader.id);
    expect(ids).not.toContain(file.id);
    expect((await listOwnedArtifacts('user_id', owner.userId)).map((row) => row.id)).not.toContain(file.id);
    expect((await selectChildren((await head(folder.id)) as never, owner)).children.map((row) => row.id)).not.toContain(file.id);
  });
});
