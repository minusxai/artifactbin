import { getArtifactById } from '@/lib/artifacts';
import { accessOf } from '@/lib/artifact-access';
import { canonicalArtifactPath } from '@/lib/http';
import { ownerUsername } from '@/lib/accounts';

/**
 * PROVENANCE, resolved per render and never written into the markup. A public source carries an href;
 * anything that is not public — unlisted, private, deleted — arrives with `href: null` and a label that says
 * only that there WAS a source, so the line can be neither an existence oracle nor a listing surface.
 */
export interface ReaderForkedFrom {
  label: string;
  href: string | null;
}

/**
 * WHERE THIS COPY CAME FROM, as the credit line may say it.
 *
 * The test is VISIBILITY — `public`, exactly — and deliberately NOT "may a
 * stranger read it". `unlisted` is stranger-readable, which is the whole tier,
 * but it exists to be listed NOWHERE: naming it here republishes its canonical
 * address in the credits of every public fork, and the person who forked is not
 * the person who chose the tier. Measured before this rule existed: an owner
 * who narrowed a source to `unlisted` after someone forked it kept handing the
 * full linked address to every stranger reading the copy.
 *
 * So there is ONE branch, and everything that is not public takes it —
 * unlisted, private, and gone alike, with no link and no id. That is also what
 * keeps the line from being an existence oracle: a reader has nothing here to
 * tell those three apart with.
 *
 * Resolved per render rather than per viewer, and never written into the
 * markup: an agent that rewrites the document cannot delete the attribution,
 * and nothing about the source is baked into bytes that outlive its ACL.
 */
const NOT_PUBLIC_SOURCE = { label: 'a document that is not public', href: null } as const;

export async function forkedFromCredit(sourceId: string | null): Promise<ReaderForkedFrom | null> {
  if (!sourceId) return null;
  const source = await getArtifactById(sourceId);
  // A source that follows a leader is as public as its leader, and its owner is the leader's (lib/artifact-access `accessOf`).
  if (!source || accessOf(source).visibility !== 'public') return NOT_PUBLIC_SOURCE;
  const href = canonicalArtifactPath(source, await ownerUsername(accessOf(source).user_id));
  return { label: href.replace(/^\//, ''), href };
}
