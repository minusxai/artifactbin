/**
 * "Shared with me": the recipient-side listing of `artifact_shares`.
 *
 * A share used to grant DIRECT-LINK access only — lose the link and the
 * document was gone, because `artifact_shares` was consulted by nothing but
 * `canReadArtifact`. lib/workspace `workspaceSharedFor` (Home's "Shared with me" and
 * /api/me/workspace) is the rediscovery surface: every artifact whose share list names
 * the viewer's email, newest first, with the owner's handle so the row can say who shared it.
 *
 * Rules pinned here:
 *  - matching is by the invitee's EMAIL, case-insensitively (invites can
 *    predate the account, and canReadArtifact compares lowercased),
 *  - the viewer's own artifacts never appear (self-share is not a discovery),
 *  - unsharing removes the row (the dialog full-replaces the list),
 *  - a share whose artifact was deleted lists nothing (no dangling rows).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { DELETE as deleteArtifactRoute } from '@/app/api/artifacts/[id]/route';
import { POST as createArtifactRoute } from '@/app/api/artifacts/route';
import { PUT as putSharingRoute } from '@/app/api/my/artifacts/[id]/sharing/route';


import { mintAccountToken as mintToken, params } from '@/__tests__/harness';
import { ensureUsername } from '@/lib/accounts';
import { createUser, setUsername } from '@/lib/accounts/testing';
import { workspaceSharedFor } from '@/lib/workspace';
import { useAppHarness, request, useSessionUser } from '@/__tests__/harness';

useAppHarness();
const sessionUser = useSessionUser();


async function ownerFixture() {
  const owner = await ensureUsername(await createUser({ email: 'share-owner@example.com' }));
  await setUsername(owner.id, 'shareowner');
  const t = await mintToken('share', owner.id);
  return { owner, token: t.token };
}

const create = async (token: string, title: string) => {
  const res = await createArtifactRoute(
    request('/api/artifacts', { method: 'POST', token: token, json: { title, html: `<h1>${title}</h1>` } }),
  );
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; visibility: string };
};

const share = async (ownerId: string, id: string, emails: string[]) => {
  sessionUser.id = ownerId;
  sessionUser.email = 'share-owner@example.com';
  const res = await putSharingRoute(
    request(`/api/my/artifacts/${id}/sharing`, { method: 'PUT', json: { shares: emails.map(email => ({email, role: 'viewer'})) } }),
    params({ id }),
  );
  expect(res.status).toBe(200);
};

beforeEach(async () => {
  sessionUser.id = '';
  sessionUser.email = '';
});

/** A viewer with no artifacts of their own (an empty id owns nothing), unless `viewerId` is given. */
const sharedWith = (email: string, viewerId = '') => workspaceSharedFor(viewerId, email);

describe('workspaceSharedFor', () => {
  it('lists a shared private document with the owner handle; unshared docs stay absent', async () => {
    const { owner, token } = await ownerFixture();
    const doc = await create(token, 'quarterly plan');
    expect(doc.visibility).toBe('private');
    await create(token, 'not shared');
    await share(owner.id, doc.id, ['friend@example.com']);

    const rows = await sharedWith('friend@example.com');
    expect(rows.map((r) => r.id)).toEqual([doc.id]);
    expect(rows[0].title).toBe('quarterly plan');
    expect(rows[0].owner_username).toBe('shareowner');
  });

  it('matches case-insensitively — the invite can predate the account and its casing', async () => {
    const { owner, token } = await ownerFixture();
    const doc = await create(token, 'doc');
    await share(owner.id, doc.id, ['Friend@Example.com']);
    expect((await sharedWith('friend@example.com')).map((r) => r.id)).toEqual([doc.id]);
    expect((await sharedWith('FRIEND@example.com')).map((r) => r.id)).toEqual([doc.id]);
  });

  it('never lists the viewer\'s own artifacts, even when their email is on the share list', async () => {
    const { owner, token } = await ownerFixture();
    const doc = await create(token, 'mine');
    await share(owner.id, doc.id, ['share-owner@example.com']);
    expect(await sharedWith('share-owner@example.com', owner.id)).toEqual([]);
  });

  it('unsharing removes the row; deleting the artifact leaves nothing dangling', async () => {
    const { owner, token } = await ownerFixture();
    const a = await create(token, 'a');
    const b = await create(token, 'b');
    await share(owner.id, a.id, ['friend@example.com']);
    await share(owner.id, b.id, ['friend@example.com']);

    await share(owner.id, a.id, []); // full-replace: unshare a
    expect((await sharedWith('friend@example.com')).map((r) => r.id)).toEqual([b.id]);

    const del = await deleteArtifactRoute(request(`/api/artifacts/${b.id}`, { method: 'DELETE', token: token }), params({ id: b.id }));
    expect(del.status).toBe(200);
    expect(await sharedWith('friend@example.com')).toEqual([]);
  });
});
