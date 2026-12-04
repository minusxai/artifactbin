/**
 * EVERY CACHE POLICY this module answers with, decided here: what a browser and a shared cache may keep of a
 * document, its stored bytes, the runtime it loads and the app pages around it. A shared cache may hold only what
 * everyone may read; anything that depends on who asks, and every refusal, is never kept.
 */
import { REVALIDATE } from '@/lib/http';
import { accessOf, type ArtifactRow, type Led } from '@/lib/artifact-access';

/** Never kept: an answer that depends on who asks, a refusal, or a failure. */
export const NO_STORE = 'no-store';
/** Kept privately and asked again on every use with its validator (a document on its own origin, a node answer). */
export { REVALIDATE };
/** Kept, and asked again on every use (a hosted component entry, whose address carries no version). */
export const NO_CACHE = 'no-cache';
/**
 * A referenced file on the public assets host (`/assets/ref/<id>`): its address names the file, not its bytes, and any
 * reader may hold it. Kept a minute, then served while it is asked again (its tag answers 304), so a file made private
 * or replaced reaches every cache within a revalidation.
 */
export const PUBLIC_REVALIDATING = 'public, max-age=60, stale-while-revalidate=86400';
/** Public bytes whose address names them (a content-addressed chunk or retained runtime): they never change for it. */
export const PUBLIC_IMMUTABLE = 'public, max-age=31536000, immutable';

/**
 * The cache policy of a stored image or PDF's own bytes (/raw): a versioned address (`?v=<n>`) is immutable,
 * a bare one might be replaced under the same id and only gets a short freshness window; a shared cache may
 * hold only what everyone may read.
 */
export function storedBytesCacheControl(row: Pick<ArtifactRow, 'visibility'> & Led, versioned: boolean): string {
  // `versioned`: the address names the version these bytes are (raw.server `?v=` equal to the row's version). A
  // follower is public exactly when its leader is (lib/artifact-access `accessOf`): its own setting is not asked.
  const scope = accessOf(row).visibility === 'public' ? 'public' : 'private';
  return versioned ? `${scope}, max-age=31536000, immutable` : `${scope}, max-age=300`;
}
