/* @jsxImportSource solid-js */
/**
 * Portalled surfaces follow the appearance of where they were opened (an editor's `data-app-appearance`
 * wrapper, not only the document root), and the non-modal FloatingPanel and the side Drawer.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { createSignal, Show } from 'solid-js';
import { screen, waitFor } from '@testing-library/dom';
import { fireEvent, render } from '@/solid/__tests__/helpers';
import { Select } from '../Select';
import { Menu } from '../Menu';
import { Tooltip } from '../Tooltip';
import { Dialog } from '../Dialog';
import { FloatingPanel } from '../FloatingPanel';
import { Drawer } from '../Drawer';
import MobileSheet from '../MobileSheet';
import { LAYER } from '../layers';

afterEach(() => { document.documentElement.removeAttribute('data-theme'); });

const appearance = (el: Element | null): string | null => el?.closest('[data-app-appearance]')?.getAttribute('data-app-appearance') ?? null;
const layer = (el: Element | null): number => {
  for (let node = el as HTMLElement | null; node; node = node.parentElement) if (node.style?.zIndex) return Number(node.style.zIndex);
  return 0;
};

it('opens a Select listbox, a Menu and a Tooltip in the dark appearance of an editor wrapper', async () => {
  render(() => <div data-app-appearance="dark">
    <Select ariaLabel="Role" value="a" options={[{ value: 'a', label: 'A' }]} onChange={vi.fn()} />
    <Menu label="Actions" items={[{ label: 'Rename', text: 'rename', onSelect: vi.fn() }]} trigger={(attrs) => <button {...attrs}>Actions</button>} />
    <Tooltip content="Tip text"><button>Hover me</button></Tooltip>
  </div>);
  fireEvent.click(screen.getByRole('button', { name: 'Role' }));
  const list = screen.getByRole('listbox');
  expect(appearance(list)).toBe('dark');
  expect(list.closest('[data-mx-theme-host]')).toHaveAttribute('data-app-appearance', 'dark');
  fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
  expect(screen.getByRole('menu').closest('[data-mx-theme-host]')).toHaveAttribute('data-app-appearance', 'dark');
  fireEvent.focus(screen.getByRole('button', { name: 'Hover me' }));
  await waitFor(() => expect(screen.getByRole('tooltip').closest('[data-mx-theme-host]')).toHaveAttribute('data-app-appearance', 'dark'));
});

it('keeps the light appearance of a light editor inside a dark document', () => {
  document.documentElement.setAttribute('data-theme', 'dark');
  render(() => <div data-app-appearance="light"><Select ariaLabel="Role" value="a" options={[{ value: 'a', label: 'A' }]} onChange={vi.fn()} /></div>);
  fireEvent.click(screen.getByRole('button', { name: 'Role' }));
  expect(screen.getByRole('listbox').closest('[data-mx-theme-host]')).toHaveAttribute('data-app-appearance', 'light');
});

it('follows a dark document root when nothing closer sets an appearance', () => {
  document.documentElement.setAttribute('data-theme', 'dark');
  render(() => <Select ariaLabel="Role" value="a" options={[{ value: 'a', label: 'A' }]} onChange={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Role' }));
  expect(screen.getByRole('listbox').closest('[data-mx-theme-host]')).toHaveAttribute('data-app-appearance', 'dark');
});

it('opens a Dialog in the appearance of the control that opened it', () => {
  const [open, setOpen] = createSignal(false);
  render(() => <div data-app-appearance="dark"><button onClick={() => setOpen(true)}>Open settings</button>
    <Show when={open()}><Dialog title="Settings" onClose={() => setOpen(false)}><button>inside</button></Dialog></Show></div>);
  const opener = screen.getByRole('button', { name: 'Open settings' });
  opener.focus();
  fireEvent.click(opener);
  const dialog = screen.getByRole('dialog', { name: 'Settings' });
  expect(dialog.parentElement).toHaveAttribute('data-app-appearance', 'dark');
});

it('floats a non-modal panel where the caller places it, at the popover layer, closing on Escape', () => {
  const onClose = vi.fn();
  render(() => <div data-app-appearance="dark"><FloatingPanel label="New comment" position={{ left: 40, top: 120 }} onClose={onClose}><textarea aria-label="Comment" /></FloatingPanel></div>);
  const panel = screen.getByRole('dialog', { name: 'New comment' });
  expect(panel).not.toHaveAttribute('aria-modal');
  expect(layer(panel)).toBe(LAYER.popover);
  expect(panel.style.left).toBe('40px');
  expect(panel.style.top).toBe('120px');
  expect(appearance(panel)).toBe('dark');
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'Comment' }), { key: 'Escape' });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('opens a Drawer over a scrim that closes it, at the dialog layer, returning focus', () => {
  const [open, setOpen] = createSignal(false);
  render(() => <><button onClick={() => setOpen(true)}>Open menu</button>
    <Show when={open()}><Drawer label="Menu" role="navigation" side="right" top={44} scrimLabel="Close panel" onClose={() => setOpen(false)}><a href="/">Artifacts</a></Drawer></Show></>);
  const opener = screen.getByRole('button', { name: 'Open menu' });
  opener.focus();
  fireEvent.click(opener);
  const nav = screen.getByRole('navigation', { name: 'Menu' });
  expect(layer(nav)).toBe(LAYER.dialog);
  expect(nav.style.top).toBe('44px');
  const scrim = screen.getByRole('button', { name: 'Close panel' });
  expect(scrim.style.top).toBe('44px');
  fireEvent.click(scrim);
  expect(screen.queryByRole('navigation', { name: 'Menu' })).toBeNull();
  expect(document.activeElement).toBe(opener);
  fireEvent.click(opener);
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('navigation', { name: 'Menu' })).toBeNull();
});

it.each(['tall', 'half'] as const)('keeps a %s sheet distinct from the bottom navigation drawer', (size) => {
  const [menu, setMenu] = createSignal(false);
  const [sheet, setSheet] = createSignal(false);
  render(() => <div data-app-appearance="dark">
    <button onClick={() => setMenu(true)}>Open menu</button>
    <Show when={menu()}>
      <Drawer label="Menu" role="navigation" side="bottom" top={44} onClose={() => setMenu(false)}>
        <button onClick={() => setSheet(true)}>Open sheet</button>
      </Drawer>
    </Show>
    <Show when={sheet()}>
      <MobileSheet label="Preferences" size={size} header={<h2>Preferences</h2>} onClose={() => setSheet(false)}>
        <button>First option</button><button>Last option</button>
      </MobileSheet>
    </Show>
  </div>);
  const opener = screen.getByRole('button', { name: 'Open menu' });
  opener.focus();
  fireEvent.click(opener);
  const nav = screen.getByRole('navigation', { name: 'Menu' });
  expect(nav.style.top).toBe('');
  expect(layer(nav)).toBe(LAYER.dialog);
  expect(screen.getByRole('button', { name: 'Close panel' }).style.top).toBe('44px');

  const sheetOpener = screen.getByRole('button', { name: 'Open sheet' });
  sheetOpener.focus();
  fireEvent.click(sheetOpener);
  const panel = screen.getByRole('dialog', { name: 'Preferences' });
  expect(panel).toHaveAttribute('aria-modal', 'true');
  expect(appearance(panel)).toBe('dark');
  expect(layer(panel)).toBe(LAYER.sheet);
  const backdrop = screen.queryByRole('button', { name: 'Close sheet' });
  if (size === 'half') expect(backdrop).toBeNull();
  else expect(layer(backdrop)).toBe(LAYER.sheetBackdrop);

  const last = screen.getByRole('button', { name: 'Last option' });
  last.focus();
  fireEvent.keyDown(last, { key: 'Tab' });
  const first = screen.getByRole('button', { name: 'First option' });
  expect(document.activeElement).toBe(first);
  fireEvent.keyDown(first, { key: 'Escape' });
  expect(panel).not.toBeInTheDocument();
  expect(nav).toBeInTheDocument();
  expect(document.activeElement).toBe(sheetOpener);

  fireEvent.keyDown(sheetOpener, { key: 'Escape' });
  expect(nav).not.toBeInTheDocument();
  expect(document.activeElement).toBe(opener);
});

it('wraps Tab past controls a Drawer does not render at this width', () => {
  render(() => <Drawer label="Menu" role="navigation" onClose={() => {}}>
    <div style={{ display: 'none' }}><button>Dismiss menu</button></div>
    <button>Artifacts</button><button>Sign out</button>
    <button hidden>Phone only</button>
  </Drawer>);
  const first = screen.getByRole('button', { name: 'Artifacts' });
  const last = screen.getByRole('button', { name: 'Sign out' });
  last.focus();
  fireEvent.keyDown(last, { key: 'Tab' });
  expect(document.activeElement).toBe(first);
  fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
  expect(document.activeElement).toBe(last);
});
