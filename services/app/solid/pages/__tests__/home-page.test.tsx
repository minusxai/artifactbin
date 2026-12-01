/* @jsxImportSource solid-js */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Route } from '@solidjs/router';
import { SessionProvider } from '@/solid/lib/session';
import { HomePage } from '@/solid/pages/Home';
import { REFRESH_EVENT } from '@/solid/lib/page-data-events';
import { withPersonalBootstrap } from './home-bootstrap-fetch';
import { fetchRoutes } from '@/test/helpers/fetch-stub';

const session = { kind: 'account', user: { id: 'one', name: 'Example Reader', email: 'one@example.com', username: 'one', image: null }, onboarded: true };
const core = { signedIn: true, accountId: 'one', artifacts: [{ id: 'ABC123', url: '/a/ABC123', title: 'Private document', format: 'html', version: 1, visibility: 'private', ancestor_ids: [], updated_at: '2026-09-09', views: 0 }], shared: [] };
const response = (value: unknown) => Response.json(value);
const open = () => render(() => <MemoryRouter><Route path="*" component={() => <SessionProvider><HomePage /></SessionProvider>} /></MemoryRouter>);
/** Stubs `fetch` with `handler` behind the personal bootstrap (home-bootstrap-fetch.ts) and returns the mock. */
const workspaceFetch = (handler: (...args: any[]) => any) => { const fetcher = vi.fn(withPersonalBootstrap(handler)); vi.stubGlobal('fetch', fetcher); return fetcher; };
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('starts the bootstrap request while identity is pending, then paints only after identity resolves', async () => {
  let resolveSession!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { resolveSession = resolve; });
  const fetcher = workspaceFetch(fetchRoutes({ '/api/page/session': () => pending, '/api/page/home?part=core': core }, { fallback: () => response({ signedIn: true, accountId: 'one', stats: { assets: 0 } }) }));
  open();
  expect(fetcher.mock.calls.map(([url]) => url)).toContain('/api/page/home?part=bootstrap');
  expect(screen.queryByLabelText('Open Private document')).toBeNull();
  resolveSession(response(session));
  expect(await screen.findByLabelText('Open Private document')).toBeInTheDocument();
});

it('paints the core shelf while insights load', async () => {
  let finish!: (value: Response) => void;
  const insights = new Promise<Response>(resolve => { finish = resolve; });
  workspaceFetch(fetchRoutes({ '/api/page/home?part=core': core }, { session, fallback: () => insights }));
  open();
  expect(await screen.findByLabelText('Open Private document')).toBeInTheDocument();
  expect(screen.getByLabelText('Loading workspace insights')).toBeInTheDocument();
  finish(response({ signedIn: true, accountId: 'one', stats: { artifacts: 1, assets: 0, views: 0 }, viewsOverTime: [], views: {}, likes: 0, likesOverTime: [], followers: 0, forks: 0 }));
  expect(await screen.findByLabelText('Dashboard metrics')).toBeInTheDocument();
});

it('offers retry on core failure and never paints another account', async () => {
  let fail = true;
  workspaceFetch(fetchRoutes({ '/api/page/home?part=core': () => fail ? response({ signedIn: true, accountId: 'other', artifacts: core.artifacts, shared: [] }) : response(core) }, { session, fallback: () => response({ signedIn: true, accountId: 'one' }) }));
  open();
  await screen.findByLabelText('Retry workspace');
  expect(screen.queryByLabelText('Open Private document')).toBeNull();
  fail = false;
  fireEvent.click(screen.getByLabelText('Retry workspace'));
  await screen.findByLabelText('Open Private document');
});

it('explains first creation on an empty account', async () => {
  workspaceFetch(fetchRoutes({ '/api/page/home?part=core': { ...core, artifacts: [] } }, { session, fallback: () => response({ signedIn: true, accountId: 'one', stats: { assets: 0 } }) }));
  open();
  expect(await screen.findByRole('heading', { name: /create your first artifact/i })).toBeInTheDocument();
  expect(screen.getByLabelText('Create dataset')).toHaveAttribute('href', '/datasets/new?personal=1');
  await waitFor(() => expect(screen.queryByRole('heading', { name: /activity/i })).toBeNull());
});

it('renders a populated folder workspace without recursive updates', async () => {
  const folderRow = { ...core.artifacts[0], id: 'fold01', url: '/a/fold01', title: 'Reports', format: 'folder', ancestor_ids: [] };
  const childRow = { ...core.artifacts[0], id: 'child', title: 'Child', ancestor_ids: ['fold01'] };
  workspaceFetch(fetchRoutes({ '/api/page/home?part=core': { ...core, artifacts: [folderRow, childRow] } }, { session, fallback: () => response({ signedIn: true, accountId: 'one', stats: { artifacts: 1, assets: 0, views: 0 }, views: {}, viewsOverTime: [], likes: 0, likesOverTime: [], followers: 0, forks: 0 }) }));
  open();
  expect(await screen.findByLabelText('Open folder Reports')).toBeInTheDocument();
  expect(screen.queryByLabelText('Open Child')).toBeNull();
});

it('keeps the working shelf before the account dashboard and links to assets, trash, and dataset creation', async () => {
  const insights = { signedIn: true, accountId: 'one', stats: { artifacts: 1004, assets: 204, views: 1234 }, views: {}, viewsOverTime: [0, 2, 5], likes: 3, likesOverTime: [0, 1, 2], followers: 4, forks: 2 };
  workspaceFetch(fetchRoutes({ '/api/page/home?part=core': core }, { session, fallback: () => response(insights) }));
  const view = open();
  const shelf = await screen.findByLabelText('Shelf');
  const dashboard = await screen.findByLabelText('Dashboard');
  expect(view.container.querySelector('main')?.className).toContain('workspace-home');
  expect(shelf.compareDocumentPosition(dashboard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByLabelText('Artifact grid')).toBeInTheDocument();
  expect(screen.getByLabelText('Assets')).toHaveAttribute('href', '/assets');
  expect(screen.getByLabelText('Trash')).toHaveAttribute('href', '/trash');
  fireEvent.click(screen.getByLabelText('Create'));
  expect(screen.getByRole('menuitem', { name: 'Dataset' })).toHaveAttribute('href', '/datasets/new?personal=1');
});

it('waits for identity without showing a public marketing page', () => {
  workspaceFetch(() => new Promise<Response>(() => {}));
  open();
  expect(screen.getByLabelText('Loading workspace')).toBeInTheDocument();
  expect(screen.queryByRole('region', { name: 'About Artifactbin' })).toBeNull();
});

it.each(['none', 'anon'])('redirects %s sessions with held drafts to login', async kind => {
  workspaceFetch(fetchRoutes({}, { session: { kind, user: null }, fallback: () => response({ signedIn: false, drafts: [{ id: 'AbC123', title: 'Private draft' }] }) }));
  render(() => <MemoryRouter><Route path="/" component={() => <SessionProvider><HomePage /></SessionProvider>} /><Route path="/login" component={() => <h1>Log in</h1>} /></MemoryRouter>);
  await screen.findByRole('heading', { name: 'Log in' });
  expect(screen.queryByText('Private draft')).toBeNull();
});

const doc = (id: string) => ({ id, url: `/a/${id}`, title: `Doc ${id}`, description: null, format: 'html', version: 1, visibility: 'public', parent_id: null, ancestor_ids: [], updated_at: '2026-08-20T00:00:00.000Z', views: 0 });
const richInsights = { signedIn: true, accountId: 'one', stats: { artifacts: 1004, assets: 204, views: 1234 }, views: {}, viewsOverTime: [0, 2, 5], likes: 3, likesOverTime: [0, 1, 2], followers: 4, forks: 2 };
function homeFetch(home: unknown, insights: unknown = richInsights) {
  workspaceFetch(fetchRoutes({ '/api/page/home?part=core': () => response(home) }, { session, fallback: () => response(insights) }));
}

it('leads a populated workspace with its shelf and shows all account metrics in the rail', async () => {
  homeFetch({ signedIn: true, accountId: 'one', artifacts: [doc('a'), { ...doc('data'), title: 'Dataset', format: 'dataset' }], shared: [] });
  open(); const shelf = await screen.findByLabelText('Shelf'); const dashboard = await screen.findByLabelText('Dashboard');
  expect(screen.getByLabelText('Dashboard rail')).toContainElement(dashboard);
  const metrics = screen.getByLabelText('Dashboard metrics');
  expect(metrics).toHaveTextContent('1k'); expect(metrics).toHaveTextContent('204'); expect(metrics).toHaveTextContent('1.2k');
  expect(metrics).toHaveTextContent('likes'); expect(metrics).toHaveTextContent('followers'); expect(metrics).toHaveTextContent('forks');
  expect(screen.getByRole('group', { name: 'Interactive engagement chart: 7 views and 3 likes in the last 30 days' })).toBeInTheDocument();
  expect(shelf.compareDocumentPosition(dashboard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Assets' })).toBeNull();
  expect(screen.queryByLabelText('Get started')).toBeNull();
});

it('counts native HTML pages in the personal Home subtitle, excluding folders and supporting files', async () => {
  const pages = ['one', 'two', 'three', 'four'].map(id => ({ ...doc(id), format: 'html' }));
  const folder = { ...doc('folder'), title: 'Research', format: 'folder' };
  const dataset = { ...doc('data'), title: 'Rows', format: 'dataset' };
  homeFetch(
    { signedIn: true, accountId: 'one', artifacts: [...pages, folder, dataset], shared: [] },
    { ...richInsights, stats: { ...richInsights.stats, artifacts: 4, assets: 1 } },
  );
  open();
  for (const page of pages) await screen.findByLabelText(`Open ${page.title}`);
  expect(screen.getByText('4 artifacts', { exact: true })).toBeInTheDocument();
  expect(await screen.findByLabelText('Dashboard metrics')).toHaveTextContent('4');
});

it('shows only root rows while retaining whole-account dashboard totals', async () => {
  homeFetch({ signedIn: true, accountId: 'one', artifacts: [doc('root'), { ...doc('folder'), title: 'Research', format: 'folder' }, { ...doc('filed'), parent_id: 'folder', ancestor_ids: ['folder'] }], shared: [] }, { ...richInsights, stats: { ...richInsights.stats, artifacts: 2 } });
  open(); await screen.findByLabelText('Open Doc root');
  expect(screen.getByLabelText('Open folder Research')).toBeInTheDocument(); expect(screen.queryByLabelText('Open Doc filed')).toBeNull();
  expect(await screen.findByLabelText('Dashboard metrics')).toHaveTextContent('2');
});

it('offers one trash link only to an account', async () => {
  homeFetch({ signedIn: true, accountId: 'one', artifacts: [doc('a')], shared: [] }); open();
  await screen.findByLabelText('Open Doc a'); expect(screen.getAllByLabelText('Trash')).toHaveLength(1);
});

it('names first creation and shows the setup panel on an empty account', async () => {
  homeFetch({ signedIn: true, accountId: 'one', artifacts: [], shared: [] }, { ...richInsights, stats: { ...richInsights.stats, assets: 0 } }); open();
  const heading = await screen.findByRole('heading', { name: /create your first artifact/i });
  expect(heading).toHaveTextContent('hi Example Reader, let’s create your first artifact!');
  const panel = screen.getByLabelText('Get started');
  expect(screen.getByLabelText('Create a live document for my agent')).toBeInTheDocument();
  expect(heading.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByLabelText('What you can use it for')).toBeNull();
});

it('keeps shared work primary when the account owns no artifacts', async () => {
  homeFetch({ signedIn: true, accountId: 'one', artifacts: [], shared: [{ ...doc('shared'), role: 'viewer', owner_username: 'alice' }] }, { ...richInsights, stats: { ...richInsights.stats, artifacts: 0 } });
  open(); const shared = await screen.findByLabelText('Open shared artifact shared'); const dashboard = await screen.findByLabelText('Dashboard');
  expect(shared.compareDocumentPosition(dashboard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByLabelText('Create your first artifact')).toBeNull();
});

it('filters "Shared with you" too, from "My artifacts"\' own search box', async () => {
  homeFetch({ signedIn: true, accountId: 'one', artifacts: [{ ...doc('own'), title: 'QA shell own doc' }], shared: [{ ...doc('shared'), title: 'QA shell shared doc', role: 'viewer', owner_username: 'alice' }] });
  open();
  await screen.findByLabelText('Open QA shell own doc');
  expect(await screen.findByLabelText('Open shared artifact shared')).toBeInTheDocument();
  fireEvent.input(screen.getByLabelText('Search artifacts'), { target: { value: 'own' } });
  expect(screen.getByLabelText('Open QA shell own doc')).toBeInTheDocument();
  expect(screen.queryByLabelText('Open shared artifact shared')).toBeNull();
  fireEvent.input(screen.getByLabelText('Search artifacts'), { target: { value: 'shared' } });
  expect(screen.queryByLabelText('Open QA shell own doc')).toBeNull();
  expect(screen.getByLabelText('Open shared artifact shared')).toBeInTheDocument();
});

it('refreshes an empty account into its populated library', async () => {
  let current = { signedIn: true, accountId: 'one', artifacts: [] as ReturnType<typeof doc>[], shared: [] };
  workspaceFetch(fetchRoutes({ '/api/page/home?part=core': () => response(current) }, { session, fallback: () => response({ ...richInsights, stats: { ...richInsights.stats, assets: 0 } }) }));
  open(); await screen.findByRole('heading', {name:/create your first artifact/i});
  current = { ...current, artifacts: [doc('a')] };
  window.dispatchEvent(new Event(REFRESH_EVENT)); await screen.findByLabelText('Open Doc a');
  expect(screen.queryByRole('heading', {name:/create your first artifact/i})).toBeNull();
});

it('puts creation and all workspace destinations in the left navigation, separate from stats', async () => {
  homeFetch({ ...core }); open();
  const nav = await screen.findByRole('navigation', { name: 'Workspace' });
  expect(within(nav).getByRole('button', { name: 'Create' })).toBeInTheDocument();
  for (const [name, href] of Object.entries({ Artifacts: '/', Groups: '/groups', Personal: '/?personal=1', Assets: '/assets', Trash: '/trash', Notifications: '/notifications' })) {
    expect(within(nav).getByRole('link', { name })).toHaveAttribute('href', href);
  }
  expect(within(nav).queryByRole('link', { name: 'Schedules' })).toBeNull();
  expect(within(nav).queryByRole('link', { name: 'Connected Agents' })).toBeNull();
  expect(within(nav).getByRole('link', { name: 'Artifacts' })).toHaveAttribute('aria-current', 'page');
  expect(screen.getByLabelText('Dashboard rail')).not.toContainElement(nav);
  expect(screen.getByLabelText('Dashboard rail')).not.toContainElement(screen.getByRole('button', { name: 'Create' }));
});

it('shows liked artifacts above folders, then switches collections with the keyboard picker', async () => {
  const own = core.artifacts[0];
  const folder = { ...doc('folder'), format: 'folder' };
  const external = { ...doc('external'), visibility: 'unlisted' };
  const liked = [own, ...Array.from({ length: 11 }, (_, i) => doc('prior' + i)), external];
  workspaceFetch(fetchRoutes({
    '/api/page/home?part=core': { ...core, artifacts: [own, folder, doc('regular')] },
    '/api/page/home?part=liked': { accountId: 'one', artifacts: liked },
  }, { session, fallback: () => response(richInsights) }));
  open();

  const likedSection = await screen.findByRole('region', { name: 'Liked' });
  const folders = screen.getByRole('region', { name: 'Folders' });
  expect(likedSection.compareDocumentPosition(folders) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(likedSection).getByRole('link', { name: 'Open Doc external' })).toBeInTheDocument();
  expect(within(likedSection).getByRole('button', { name: 'More actions for Private document' })).toBeInTheDocument();
  expect(screen.getAllByRole('link', { name: 'Open Private document' })).toHaveLength(1);
  expect(screen.queryByRole('button', { name: 'Liked by me' })).toBeNull();

  const picker = screen.getByRole('button', { name: /Filter artifacts/ });
  for (const key of ['ArrowDown', 'End', 'Enter']) fireEvent.keyDown(picker, { key });
  expect(picker).toHaveTextContent('Liked');
  expect(screen.queryByRole('region', { name: 'Folders' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'Open Doc regular' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'List view' }));
  expect(screen.queryByRole('link', { name: 'Open Doc external' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  expect(screen.getByRole('link', { name: 'Open Doc external' })).toBeInTheDocument();
  const search = screen.getByRole('searchbox', { name: 'Search artifacts' });
  fireEvent.input(search, { target: { value: 'external' } });
  expect(screen.getByRole('link', { name: 'Open Doc external' })).toBeInTheDocument();
  fireEvent.input(search, { target: { value: '' } });

  for (const key of ['ArrowDown', 'ArrowUp', 'Enter']) fireEvent.keyDown(picker, { key });
  expect(picker).toHaveTextContent('Private');
  expect(screen.queryByRole('region', { name: 'Liked' })).toBeNull();
  expect(screen.getByRole('link', { name: 'Open Private document' })).toBeInTheDocument();

  for (const key of ['ArrowDown', 'Home', 'Enter']) fireEvent.keyDown(picker, { key });
  expect(picker).toHaveTextContent('All');
  expect(within(screen.getByRole('region', { name: 'Liked' })).getByRole('list', { name: 'Liked artifact list' })).toBeInTheDocument();
});
