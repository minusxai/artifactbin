/* @jsxImportSource solid-js */
/**
 * FOLLOWS in the sharing panel and the delete confirmation: a follower says whose access it takes and offers nothing
 * to change but "Stop following" (with what it reverts to); a leader lists its followers and warns that they go to
 * the trash with it.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/dom';
import { fireEvent, render } from '../../__tests__/helpers';
import { DocumentSharing } from '../DocumentSharing';
import { DeleteAction } from '../DeleteAction';

afterEach(() => vi.unstubAllGlobals());

const follower = { visibility: 'unlisted', linkRole: 'editor', shares: [{ email: 'friend@example.com', role: 'commenter' }], canPrivate: true,
  leader_id: 'Lead01', leader: { id: 'Lead01', title: 'Quarterly page' }, canStopFollowing: true, followers: 0 };

it('a follower names its leader, disables every control, and stops following after previewing what it reverts to', async () => {
  let state: Record<string, unknown> = follower;
  const fetcher = vi.fn(async (url: unknown, _init?: RequestInit) => {
    if (String(url).endsWith('/leader')) { state = { ...follower, leader_id: null, leader: null, canStopFollowing: undefined }; return Response.json({ id: 'abc123', leader_id: null, leader: null }); }
    return Response.json(state);
  });
  vi.stubGlobal('fetch', fetcher);
  const view = render(() => <DocumentSharing id="abc123" title="Chart" owner />);
  fireEvent.click(view.getByRole('button', { name: 'Share' }));
  const note = await screen.findByRole('note', { name: 'Access follows' });
  expect(note).toHaveTextContent('Access follows Quarterly page');
  expect(screen.getByRole('link', { name: 'Quarterly page' })).toHaveAttribute('href', '/a/Lead01');
  expect(screen.getByRole('button', { name: 'Make public' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Make private' })).toBeDisabled();
  expect(screen.getByRole('textbox', { name: 'Invite email' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Add email' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Remove friend@example.com' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Stop following' }));
  const confirm = await screen.findByRole('dialog', { name: 'Stop following “Quarterly page”?' });
  expect(confirm).toHaveTextContent('unlisted');
  expect(confirm).toHaveTextContent('can edit');
  expect(confirm).toHaveTextContent('friend@example.com');
  expect(fetcher).not.toHaveBeenCalledWith('/api/my/artifacts/abc123/leader', expect.anything());
  fireEvent.click(screen.getByRole('button', { name: 'Confirm stop following' }));
  await waitFor(() => expect(fetcher).toHaveBeenCalledWith('/api/my/artifacts/abc123/leader', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ leader_id: null }) })));
  await waitFor(() => expect(screen.queryByRole('note', { name: 'Access follows' })).toBeNull());
  expect(screen.getByRole('button', { name: 'Make public' })).not.toBeDisabled();
});

it('offers no "Stop following" to someone who may not', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...follower, canStopFollowing: false })));
  const view = render(() => <DocumentSharing id="abc123" title="Chart" owner />);
  fireEvent.click(view.getByRole('button', { name: 'Share' }));
  await screen.findByRole('note', { name: 'Access follows' });
  expect(screen.queryByRole('button', { name: 'Stop following' })).toBeNull();
});

it('a leader lists its followers in its sharing panel', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: unknown) => String(url).endsWith('/sharing')
    ? Response.json({ visibility: 'private', linkRole: 'viewer', shares: [], canPrivate: true, leader_id: null, leader: null, followers: 2 })
    : Response.json({ id: 'abc123', followers: [{ id: 'F1aaaa', title: 'chart.png', format: 'image' }, { id: 'F2bbbb', title: null, format: 'file' }] })));
  const view = render(() => <DocumentSharing id="abc123" title="Page" owner />);
  fireEvent.click(view.getByRole('button', { name: 'Share' }));
  const list = await screen.findByRole('list', { name: 'Followers' });
  expect(list).toHaveTextContent('chart.png');
  expect(screen.getByRole('link', { name: 'chart.png' })).toHaveAttribute('href', '/a/F1aaaa');
  expect(screen.getByRole('link', { name: 'Untitled' })).toHaveAttribute('href', '/a/F2bbbb');
});

it('the delete confirmation says how many followers go to the trash with a leader', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ visibility: 'private', linkRole: 'viewer', shares: [], leader_id: null, leader: null, followers: 3 })));
  const view = render(() => <DeleteAction id="abc" title="Report" onDeleted={() => {}} />);
  fireEvent.click(view.getByRole('button', { name: 'Delete Report' }));
  await waitFor(() => expect(screen.getByRole('dialog', { name: 'Delete “Report”?' })).toHaveTextContent('3 followers go to the trash with it'));
});
