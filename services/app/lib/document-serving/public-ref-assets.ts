import { readableArtifact } from '@/lib/artifacts';
import { ANONYMOUS_ACTOR } from '@/lib/accounts';
import { ID_RE } from '@/lib/platform';
import type { WebAssetKind } from '@/lib/publish';
import { serveStoredFile } from '@/lib/datasets';
import { etagOf, matchingTag, notModified } from '@/lib/http';
import { NO_STORE, PUBLIC_REVALIDATING } from './cache-control';

/** A read grant, login, token, or export key never widens a referenced file. */
export async function publicRefAsset(id: string, kind: WebAssetKind | 'binary' = 'binary') {
  if (!ID_RE.test(id)) return null;
  const row = (await readableArtifact(ANONYMOUS_ACTOR, id, { admission: 'account', formats: ['file', 'image', 'pdf'] }))?.row;
  if (!row) return null;
  const type = (row.meta as { contentType?: string })?.contentType ?? 'application/octet-stream';
  if (kind !== 'binary' && !(kind === 'image' ? type.startsWith('image/') : kind === 'font' ? type.startsWith('font/')
    : kind === 'pdf' ? type === 'application/pdf' : ['text/javascript', 'application/javascript'].includes(type))) return null;
  return row;
}

/**
 * Dedicated-host response; identity-addressed refs re-check visibility on every request that reaches the server. A cache
 * keeps an answer a minute and revalidates it with its tag (the file's version and stored object), so a 304 costs no
 * bytes and a file made private is refused at the next revalidation. A refusal is never kept.
 */
export async function publicRefAssetResponse(request: Request, id: string): Promise<Response> {
  const row = await publicRefAsset(id);
  if (!row) return new Response('not found', { status: 404, headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': NO_STORE } });
  const meta = row.meta as { objectKey?: unknown; sha256?: unknown };
  const etag = etagOf({ ref: row.id, version: row.version, object: meta.objectKey ?? null, sha256: meta.sha256 ?? null });
  const held = matchingTag(request.headers.get('if-none-match'), etag);
  if (held) {
    const answer = notModified(held);
    answer.headers.set('Cache-Control', PUBLIC_REVALIDATING);
    answer.headers.set('Access-Control-Allow-Origin', '*');
    return answer;
  }
  const response = await serveStoredFile(request, row, true);
  if (!response.ok) return response;
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', PUBLIC_REVALIDATING);
  headers.set('ETag', etag);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
