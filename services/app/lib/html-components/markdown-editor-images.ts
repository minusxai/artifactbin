/**
 * Internal: how af-markdown-editor draws its images. images="off" draws none (each shows its
 * alt text; the Markdown keeps the image); the host's imageAddress rule picks each src (a
 * string, null for none, or a Promise of either: a host fetching at another access); else the
 * source as written. A change redraws every image the field shows.
 * Used by: markdown-editor.ts (lib/markdown extensions' imageAddress and watchImages).
 */
import type { FieldImages } from './markdown-editor-model';

/** An image's src as the host decides it: null, a rejection or a throw draw no image. */
export type ImageRule = (src: string) => string | null | Promise<string | null>;

export function fieldImages(host: Element) {
  let rule: ImageRule | null = null, off = false;
  const views = new Set<() => void>();
  const redraw = () => { for (const view of views) view(); };
  const field: FieldImages = {
    imageAddress: src => (off ? null : rule ? rule(src) : src),
    watchImages: view => { views.add(view); return () => { views.delete(view); }; },
  };
  return {
    field,
    get rule(): ImageRule | null { return rule; },
    set rule(next: ImageRule | null) { rule = typeof next === 'function' ? next : null; redraw(); },
    /** The images attribute as it is now: redrawn when it turned on or off. */
    sync(): void {
      const now = host.getAttribute('images') === 'off';
      if (now !== off) { off = now; redraw(); }
    },
  };
}
