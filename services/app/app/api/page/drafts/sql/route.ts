/**
 * POST /api/page/drafts/sql — one statement of the reader's own draft (lib/page-drafts) that names one of its `default:`
 * links, run on the install's default connection as the signed-in reader, at the access the draft was shown with (a draft
 * shown acting at a lower role reads only with that same `X-Artifactbin-Acting`, and one shown without only without it:
 * 403 `forbidden` otherwise): `{draft, sql, params?}` in, the page SQL
 * door's answer out (`{columns, rows}` or `{error, message}`). Only when the embedding app allowed live reads for that
 * draft (`liveSql`); read-only (lib/connections pageConnectionSql, the code a published page's door runs); the same
 * time and output limits. A draft has no page group and no reader's selection: a link naming a group reads as that
 * group when the reader holds it (lib/connections, no `choice`). Same-origin only: it is the parent's relay, never the
 * draft's own origin, which is refused before it gets here (server/pages-host). Never cached.
 */
import { SQL_READ_LIMITS } from '@artifactbin/contracts/sql';
import { sqlReadFailure } from '@artifactbin/contracts/sql-failures';
import { browserActor } from '@/lib/authentication';
import { pageConnectionSql } from '@/lib/connections';
import { json, pagesSite, readJson } from '@/lib/http';
import { draftAwaitsConsent, draftConnections } from '@/lib/page-drafts';
import { SQL_READ_WALL_TIMEOUT_MS } from '@/lib/platform';

const NO_STORE = { 'Cache-Control': 'no-store' };

export async function POST(request: Request): Promise<Response> {
  const actor = await browserActor(request);
  if (actor instanceof Response) return actor;
  if (!actor.userId) return json({ error: 'permission_denied', message: 'sign in to read live data' }, 401, NO_STORE);
  if (request.headers.get('origin') !== pagesSite().app) return json({ error: 'forbidden', message: 'live data is read only through the app showing the draft' }, 403, NO_STORE);
  const body = await readJson(request);
  if (!body || typeof body.draft !== 'string' || typeof body.sql !== 'string') return json({ error: 'validation_failed', message: 'send {draft, sql, params?}' }, 400, NO_STORE);
  // The reader's own draft not yet allowed to read live is paused (consent_required); another reader's draft and a
  // forgotten one answer alike.
  const connections = draftConnections(actor.userId, body.draft, actor.acting ?? null);
  if (connections === 'other_access') return json({ error: 'forbidden', message: 'this draft reads live data only at the access it was shown with' }, 403, NO_STORE);
  if (!connections && draftAwaitsConsent(actor.userId, body.draft)) {
    const paused = sqlReadFailure('consent_required', 'this draft reads live data only once the reader allows it: show it again with live data allowed');
    return json(paused.body, paused.status, NO_STORE);
  }
  if (!connections) return json({ error: 'unavailable', message: 'this draft may not read live data: show it again with live data allowed' }, 404, NO_STORE);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(SQL_READ_WALL_TIMEOUT_MS)]);
  const reply = await pageConnectionSql(actor, connections, { sql: body.sql, params: body.params }, signal);
  if (!reply) return json({ error: 'validation_failed', message: `a draft's live statement names one of its default: links (${connections.map((c) => c.name).join(', ') || 'none'})` }, 400, NO_STORE);
  const text = JSON.stringify(reply.body);
  if (new TextEncoder().encode(text).length > SQL_READ_LIMITS.outputBytes) return json({ error: 'result_too_large', message: `an answer is at most ${SQL_READ_LIMITS.outputBytes} bytes; select fewer rows or columns` }, 413, NO_STORE);
  return new Response(text, { status: reply.status, headers: { 'content-type': 'application/json', ...NO_STORE } });
}
