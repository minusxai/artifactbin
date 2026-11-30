import { readableArtifact } from '@/lib/artifacts';
import { ANONYMOUS_ACTOR } from '@/lib/accounts';
import { ID_RE } from '@/lib/platform';
import { serveStoredFile } from '@/lib/datasets';
import { parseArtifactReference } from '@artifactbin/utils/artifact-reference';

/**
 * Anonymous byte access, scoped by path so each document's CSP stays narrow.
 * The containing id is only a transport namespace: it grants no access to any
 * document or asset. Cookies, bearer tokens and document export keys never
 * grant private asset access here. Both HEAD and GET recheck visibility.
 */
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  // `?ref=` names the bytes (`/a/<id>/raw`, the one reference parser).
  const target = parseArtifactReference(new URL(request.url).searchParams.get('ref') ?? '', 'bytes')?.id ?? '';
  const missing = () => new Response('not found', { status: 404, headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' } });
  if (!ID_RE.test(id) || !ID_RE.test(target)) return missing();
  const row = (await readableArtifact(ANONYMOUS_ACTOR, target, { admission: 'account', formats: ['file', 'image', 'pdf'] }))?.row;
  if (!row) return missing();
  return serveStoredFile(request, row, true);
}
export const HEAD = GET;
