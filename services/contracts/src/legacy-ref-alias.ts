/**
 * DEPRECATED: the `ref:<id>` reference form, and the ONLY place it is understood.
 *
 * Artifacts are referenced by their own address: `/a/<id>` links a dataset, `/a/<id>/raw` names an artifact's bytes
 * (an image, a PDF, a file). `ref:<id>` was the older spelling of both. It is kept only so what already exists keeps
 * working: stored pages and their old versions, downloaded copies, older installed skill copies and agents that still
 * write it. Nothing new may produce `ref:` — no writer, reply, copy button, guide or skill text.
 *
 * Every reader goes through the one reference parser (@artifactbin/utils/artifact-reference), which rewrites a legacy
 * reference here first and then reads the address. The guard test
 * services/app/__tests__/legacy-ref-alias-guard.test.ts refuses `ref:` handling anywhere else in product code.
 */
const LEGACY_REFERENCE = /^ref:([A-Za-z0-9]{6,12})$/;

/** `ref:<id>` as the address it stands for: `/a/<id>` where a dataset is linked, `/a/<id>/raw` where bytes are named.
 * Null for anything else, so a caller reads the value as written. */
export function legacyRefAlias(value: string, use: 'dataset' | 'bytes'): string | null {
  const id = LEGACY_REFERENCE.exec(value)?.[1];
  return id ? `/a/${id}${use === 'bytes' ? '/raw' : ''}` : null;
}

/**
 * Finding legacy references in a value or inside stored text (a page's source, serialized metadata or policy), for
 * dependency scans that must still see what older content names. `idsIn` reads JSON or HTML text; `sqlPattern` is the
 * PostgreSQL regular expression for the same tokens naming any of `ids`, and `sqlNeedle` the literal a cheap
 * `strpos` checks before running it.
 */
export const legacyRefScan = {
  /** Written in the legacy form at all, well formed or not (a malformed one is still a reference, never a URL). */
  shaped(value: string): boolean {
    return value.startsWith('ref:');
  },
  idsIn(text: string): string[] {
    return [...text.matchAll(/ref:([A-Za-z0-9]{6,12})/g)].map(match => match[1]!);
  },
  /** The old greedy tokenizer captures a twelve-character prefix even if more letters follow. */
  sqlPattern(ids: readonly string[]): string {
    const alternatives = ids.filter(id => /^[A-Za-z0-9]{6,12}$/.test(id)).map(id => id.length === 12 ? id : `${id}(?=[^A-Za-z0-9]|$)`);
    return alternatives.length ? `ref:(${alternatives.join('|')})` : '$^';
  },
  sqlNeedle(ids: readonly string[]): string {
    return ids.length === 1 ? `ref:${ids[0]}` : 'ref:';
  },
};
