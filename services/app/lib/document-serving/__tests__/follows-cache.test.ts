/** A follower's stored bytes are cached publicly only when its LEADER is public (lib/artifact-access leader). */
import { describe, expect, it } from 'vitest';
import { storedBytesCacheControl } from '../cache-control';

describe('the stored bytes\' cache policy is the leader\'s', () => {
  it('public only when the leader is public, whatever the follower\'s own setting', async () => {
    const leader = { id: 'L', token_id: null, user_id: 'u', group_id: null, visibility: 'private' as const, link_role: null, title: null, format: 'html' as const, sharing_revision: 0 };
    expect(storedBytesCacheControl({ visibility: 'public', leader_id: 'L', leader }, true)).toBe('private, max-age=31536000, immutable');
    expect(storedBytesCacheControl({ visibility: 'private', leader_id: 'L', leader: { ...leader, visibility: 'public' } }, false)).toBe('public, max-age=300');
    expect(storedBytesCacheControl({ visibility: 'public', leader_id: null }, false)).toBe('public, max-age=300');
  });
});
