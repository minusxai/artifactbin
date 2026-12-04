/* @jsxImportSource solid-js */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@solidjs/testing-library';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Route } from '@solidjs/router';
import { TrashPage } from '@/solid/pages/Trash';
import { stubFetch } from '@/test/helpers/fetch-stub';

vi.mock('@/solid/lib/session', () => ({ useSession: () => ({ session: () => ({ user: { id: 'usr_1', email: 'owner@example.com' } }) }) }));
beforeEach(() => { stubFetch({}, { fallback: () => Response.json({ files: [
  { id: 'page_1', title: 'Quarterly page', format: 'html', version: 2, deleted_at: '2026-12-01T06:00:00.000Z', followers: 2 },
  { id: 'file_1', title: 'Lone file', format: 'image', version: 1, deleted_at: '2026-12-01T05:00:00.000Z', followers: 0 },
] }) }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('shows a trashed leader with the followers that come back with it', async () => {
  render(() => <MemoryRouter><Route path="*" component={TrashPage} /></MemoryRouter>);
  expect(await screen.findByLabelText('2 followers restore with Quarterly page')).toHaveTextContent('+2 followers');
  expect(screen.getByRole('table')).toHaveTextContent('Lone file');
  expect(screen.queryByLabelText(/followers restore with Lone file/)).toBeNull();
});
