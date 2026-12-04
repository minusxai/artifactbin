/**
 * Internal: the pure half of af-embed: which page an href names, the guest embed origin it is
 * shown on, the bounds of a reported height and the component's styles.
 * Used by: embed.ts.
 */

/** The ids an href may name (contracts artifact-reference ARTIFACT_ID_PATTERN). */
const ID = /^[A-Za-z0-9]{6,12}$/;
/** A reported height is clamped to this range, in px. */
const EMBED_MIN_HEIGHT = 24;
const EMBED_MAX_HEIGHT = 20000;
/** Embeds a page frames at most; the rest are drawn as cards. */
export const EMBED_LIMIT = 20;
/** How long after the frame's load a page that never said it was ready is taken as unavailable. */
export const EMBED_READY_MS = 3000;

/** The page an `href` names: `/a/ID` (or that address on `app`), else null. */
export function embeddedId(href: string | null, app: string): string | null {
  if (!href) return null;
  let url: URL;
  try { url = new URL(href.trim(), app); } catch { return null; }
  if (url.origin !== new URL(app).origin || url.search || url.hash) return null;
  const id = /^\/a\/([^/]+)\/?$/.exec(url.pathname)?.[1] ?? '';
  return ID.test(id) ? id : null;
}

/** A document id's DNS label (lib/http pages-origin pagesLabel): its UTF-8 bytes as hex. */
const label = (id: string): string =>
  [...new TextEncoder().encode(id)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

type Where = Pick<Location, 'protocol' | 'hostname' | 'port'>;
/**
 * The guest embed origin of `id` beside the document at `self` (one label under the pages host):
 * `<hex(id)>-embed.<pages host>`, where the page reads as nobody (lib/http pages-origin).
 */
export function embedOrigin(id: string, self: Where): string {
  const host = self.hostname.split('.').slice(1).join('.');
  return `${self.protocol}//${label(id)}-embed.${host}${self.port ? `:${self.port}` : ''}`;
}

/** The id of the document at `self`, from its label (null for a draft or another host). */
export function ownId(self: Pick<Location, 'hostname'>): string | null {
  const hex = /^((?:[0-9a-f]{2})+)(?:-[0-9a-f]{16})?$/.exec(self.hostname.split('.')[0] ?? '')?.[1];
  if (!hex) return null;
  try {
    const bytes = new Uint8Array(hex.match(/../g)!.map((byte) => parseInt(byte, 16)));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { return null; }
}

/** A reported height in px, bounded; null for anything that is not a finite number. */
export function embedHeight(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(Math.min(EMBED_MAX_HEIGHT, Math.max(EMBED_MIN_HEIGHT, value)));
}

/** Semantic-token styles for af-embed only. */
export const embedStyles = `
af-embed{display:block;position:relative;box-sizing:border-box;width:100%;min-height:4.5rem}
af-embed>[data-slot=embed-frame]{display:block;box-sizing:border-box;width:100%;height:150px;` +
  `border:0;background:transparent;color-scheme:normal}
af-embed[data-state=loading]>[data-slot=embed-frame]{position:absolute;inset:0;` +
  `height:100%;visibility:hidden}
af-embed[data-state=ready]>[data-slot=embed-card]{display:none}
af-embed>[data-slot=embed-card]{display:flex;flex-wrap:wrap;align-items:center;gap:.25rem .75rem;` +
  `box-sizing:border-box;min-height:4.5rem;padding:.875rem 1rem;` +
  `border:1px solid var(--border,#d4d4d8);border-radius:var(--radius-lg,var(--radius,.5rem));` +
  `background:var(--card,transparent);color:var(--card-foreground,inherit);font:inherit}
af-embed [data-slot=embed-title]{flex:1 1 12rem;min-width:0;font-weight:600;` +
  `overflow-wrap:anywhere}
af-embed [data-slot=embed-note]{flex:1 1 100%;order:3;font-size:.875em;` +
  `color:var(--muted-foreground,#71717a)}
af-embed [data-slot=embed-open]{flex:none;color:var(--primary,inherit);font-weight:500}
`;
