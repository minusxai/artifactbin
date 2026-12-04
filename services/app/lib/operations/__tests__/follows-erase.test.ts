/**
 * ERASING A TEST USER takes the followers of what it stored with it (lib/artifact-access leader): they are its work
 * through their leader, and a follower of a leader that is gone would otherwise stay behind as an unowned row.
 */
import { expect, it } from 'vitest';
import { useAppHarness, mintAccountToken as mintToken } from '@/__tests__/harness';
import { createTestUser, identityForUser } from '@/lib/accounts';
import { createUser } from '@/lib/accounts/testing';
import { createArtifact, setLeader } from '@/lib/artifacts';
import { getDb } from '@/lib/platform';
import { eraseTestUser } from '../testuser-erase';

useAppHarness();

it('erases a test user\'s leaders and their followers, and nothing of anyone else\'s', async () => {
  const acct = await createUser({ email: 'mxmx_test_follows@example.com' });
  const token = await mintToken('acct', acct.id);
  const minted = await createTestUser(identityForUser(acct.id, token.id));
  if (!minted.ok) throw new Error(minted.error);
  const tester = identityForUser(minted.userId, minted.tokenId);
  const page = await createArtifact(minted.tokenId, minted.userId, { format: 'html', source: '<p>p</p>', meta: {}, visibility: 'unlisted' });
  const file = await createArtifact(minted.tokenId, minted.userId, { format: 'html', source: '<p>f</p>', meta: {}, visibility: 'unlisted' });
  await setLeader(tester, file.id, page.id);
  // A follower stored under another account (an older upload) still goes with its erased leader.
  await (await getDb()).query('UPDATE artifacts SET user_id=$2 WHERE id=$1', [file.id, acct.id]);
  const theirs = await createArtifact(token.id, acct.id, { format: 'html', source: '<p>t</p>', meta: {} });
  expect((await eraseTestUser(minted.userId)).erased).toBe(true);
  const left = (await (await getDb()).query<{ id: string }>('SELECT id FROM artifacts WHERE id = ANY($1::text[])', [[page.id, file.id, theirs.id]])).rows.map((row) => row.id);
  expect(left).toEqual([theirs.id]);
});
