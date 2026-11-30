/**
 * `@afbin/collab`: shared dataset cells for a page. Built as its own lazy module (build.server), importing the page
 * reader (`@afbin/reader`) for the frame's cell port and its configuration, and `@afbin/apollo` (by dynamic import,
 * only once a page asks for a value) for `sql`.
 *
 *   import {collab} from '@afbin/collab';
 *   const text = collab.text('tasks', row._id, 'description');  // the page's dataset link name, the row's _id, the field
 *   const binding = text.bind(textarea);                          // two-way, caret kept, IME-safe
 *   text.on('change', (value) => …); text.status;                 // 'synced' | 'pending' | 'offline' | 'readonly'
 *   text.on('error', ({reason, message, unsaved}) => …);          // why editing ended (text not saved in `unsaved`)
 *   binding.destroy(); text.destroy();
 *
 *   const done = collab.value('tasks', row._id, 'done');          // the table as the page's SQL names it, _id, column
 *   done.bind(checkbox);                                          // checkbox, radios, select, inputs, af-change controls
 *   done.value; await done.set(true); done.reason;                // typed; true once stored; why it is read-only
 *
 * `text` is one Y.Text per cell, typed in together (./collab-binding); `value` is the whole value, last write wins,
 * through the page's `sql` (./collab-value). One object per cell: asking again answers the same one until destroyed.
 */
import { cellKey } from '@artifactbin/contracts/region-sessions';
import { collabPort, config } from './browser-reader';
import { createCollabText, type CollabText } from './collab-binding';
import { createValueCells, type CollabValue, type ValuePort } from './collab-value';

export type { CollabText, CollabBinding, CollabError } from './collab-binding';
export type { CollabValue, CollabValueError, CellValue } from './collab-value';
export type { CollabStatus } from '@artifactbin/contracts/region-sessions';

const texts = new Map<string, CollabText>();
/** `@afbin/apollo` by its import-map name, never bundled: one `sql` per page, and an older core's page still links. */
const APOLLO = '@afbin/apollo';

/** Why this page cannot change dataset rows at all, whoever reads it; null in a page the app frames. */
function readOnlyReason(): string | null {
  if (config.offline) return 'This copy is offline: it shows the values it was saved with.';
  if (config.localPreview || config.draft) return 'A preview shows these values; they are changed on the published page.';
  if (window.parent === window) return config.domainReads ? 'This site shows pages read-only to everyone: open the page in the app and sign in to change this.' : 'This page changes data only when the app shows it.';
  return null;
}
let values: ReturnType<typeof createValueCells> | undefined;
const valueCells = () => values ??= createValueCells((import(/* @vite-ignore */ APOLLO) as Promise<typeof import('./browser-client')>).then(({ sql, onResolverChange }): ValuePort => ({
  sql: sql as unknown as ValuePort['sql'],
  writeAccess: sql.writeAccess,
  subscribe: (listener) => { const subscription = onResolverChange(listener); return () => subscription.unsubscribe(); },
  readOnly: readOnlyReason(),
})));

export const collab = {
  text(dataset: string, rowId: string, column: string): CollabText {
    const key = cellKey({ dataset, rowId, column });
    let text = texts.get(key);
    if (!text) texts.set(key, text = createCollabText(collabPort, key, () => { if (texts.get(key) === text) texts.delete(key); }));
    return text;
  },
  value(dataset: string, rowId: string, column: string): CollabValue {
    return valueCells().cell(dataset, rowId, column);
  },
};
