/**
 * THE ELEMENTS `collab.value` BINDS (./collab-value): how each control shows a typed cell value, reports a person's
 * change, and is locked while this reader may not write.
 *
 *  - Native: `<input type=checkbox>` (`checked`), a radio group (one of its radios, or an element holding them; the
 *    checked radio's `value`), a single `<select>`, a `<textarea>` and every other value input (text, number, range,
 *    date…). A change is reported on `change`, so typed text is written once it is committed (blur, Enter), never per
 *    keystroke; a focused text field someone is typing in is not redrawn under them.
 *  - Native components that emit `af-change` (`event.detail.value`): `af-switch` shows `checked`; `af-input`,
 *    `af-select`, `af-slider`, `af-segmented` and `af-date-picker` show `value`. `af-input` reports on its native
 *    `change` too (committed text), the others on each `af-change`.
 *  - Locked: checkboxes, radios, selects, ranges and components are `disabled`, text fields `readOnly`, and `title`
 *    says why. Destroying the binding restores the element's own `disabled`, `readOnly` and `title`.
 */
import type { CellValue } from './collab-value';

export interface ValueTarget {
  show(value: CellValue | undefined): void;
  /** Locked while this reader may not change the cell; `reason` becomes the element's title. */
  lock(locked: boolean, reason: string | null): void;
  destroy(): void;
}
type Commit = (raw: unknown) => void;
type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

const VALUE_COMPONENTS = new Set(['af-input', 'af-select', 'af-slider', 'af-segmented', 'af-date-picker']);
const NOT_VALUES = new Set(['button', 'submit', 'reset', 'file', 'image', 'hidden']);
const text = (value: CellValue | undefined) => (value === null || value === undefined ? '' : String(value));
const truthy = (value: CellValue | undefined) => value === true || value === 1;

/** The element's own lock and title, put back on release. */
function locker(element: HTMLElement, how: 'disabled' | 'readOnly' | 'attribute') {
  const own = { disabled: element.hasAttribute('disabled'), readOnly: (element as HTMLInputElement).readOnly, title: element.getAttribute('title') };
  const apply = (locked: boolean, title: string | null) => {
    if (how === 'readOnly') (element as HTMLInputElement).readOnly = locked || own.readOnly;
    else if (how === 'disabled') (element as HTMLInputElement).disabled = locked || own.disabled;
    else element.toggleAttribute('disabled', locked || own.disabled);
    if (title !== null) element.setAttribute('title', title);
    else if (own.title === null) element.removeAttribute('title');
    else element.setAttribute('title', own.title);
  };
  return { lock: (locked: boolean, reason: string | null) => apply(locked, locked ? reason : null), release: () => apply(false, null) };
}
const listen = (element: EventTarget, events: Record<string, (event: Event) => void>) => {
  for (const [name, handler] of Object.entries(events)) element.addEventListener(name, handler);
  return () => { for (const [name, handler] of Object.entries(events)) element.removeEventListener(name, handler); };
};

function radios(group: HTMLInputElement[], commit: Commit): ValueTarget {
  const locks = group.map((radio) => locker(radio, 'disabled'));
  const stops = group.map((radio) => listen(radio, { change: () => { if (radio.checked) commit(radio.value); } }));
  return {
    show(value) { for (const radio of group) radio.checked = value !== null && value !== undefined && radio.value === String(value); },
    lock(locked, reason) { for (const lock of locks) lock.lock(locked, reason); },
    destroy() { for (const stop of stops) stop(); for (const lock of locks) lock.release(); },
  };
}

/** A field whose text someone may be typing: not redrawn while it is focused and differs from what was drawn. */
function field(element: Field, commit: Commit, how: 'disabled' | 'readOnly'): ValueTarget {
  const lock = locker(element, how);
  let drawn = element.value;
  const typing = () => element.ownerDocument.activeElement === element && element.value !== drawn;
  const stop = listen(element, { change: () => { drawn = element.value; commit(element.value); } });
  return {
    show(value) { if (how === 'readOnly' && typing()) return; drawn = text(value); element.value = drawn; },
    lock: lock.lock,
    destroy() { stop(); lock.release(); },
  };
}

function component(element: HTMLElement & { value?: unknown; checked?: boolean }, commit: Commit): ValueTarget {
  const lock = locker(element, 'attribute');
  const name = element.localName;
  let typing = false;
  const stop = listen(element, name === 'af-input'
    ? { 'af-change': (event) => { typing = true; element.value = (event as CustomEvent<{ value: unknown }>).detail?.value; }, change: () => { typing = false; commit(element.value); } }
    : { 'af-change': (event) => commit((event as CustomEvent<{ value: unknown }>).detail?.value) });
  return {
    show(value) {
      if (name === 'af-switch') { element.checked = truthy(value); return; }
      if (typing && element.contains(element.ownerDocument.activeElement)) return;
      typing = false;
      element.value = value === undefined ? null : name === 'af-input' ? text(value) : value;
    },
    lock: lock.lock,
    destroy() { stop(); lock.release(); },
  };
}

/** The element as a value target, or a refusal naming what can be bound. */
export function bindValueElement(element: Element, commit: Commit): ValueTarget {
  const name = element.localName;
  if (name === 'input') {
    const input = element as HTMLInputElement, type = input.type;
    if (type === 'checkbox') {
      const lock = locker(input, 'disabled');
      const stop = listen(input, { change: () => commit(input.checked) });
      return { show(value) { input.checked = truthy(value); }, lock: lock.lock, destroy() { stop(); lock.release(); } };
    }
    if (type === 'radio') {
      const scope = input.form ?? input.getRootNode() as ParentNode;
      return radios([...scope.querySelectorAll<HTMLInputElement>('input[type=radio]')].filter((radio) => (input.name ? radio.name === input.name : radio === input)), commit);
    }
    if (!NOT_VALUES.has(type)) return field(input, commit, type === 'range' || type === 'color' ? 'disabled' : 'readOnly');
  }
  if (name === 'textarea') return field(element as HTMLTextAreaElement, commit, 'readOnly');
  if (name === 'select' && !(element as HTMLSelectElement).multiple) return field(element as HTMLSelectElement, commit, 'disabled');
  if (name === 'af-switch' || VALUE_COMPONENTS.has(name)) return component(element as HTMLElement, commit);
  const group = name === 'input' ? [] : [...element.querySelectorAll<HTMLInputElement>('input[type=radio]')];
  if (group.length) return radios(group, commit);
  throw new Error('@afbin/collab: collab.value binds a checkbox, a radio group, a single select, an input, a textarea or an af-change control');
}
