import {parseCommentViewState} from '@artifactbin/contracts/comment-view-state';
import {createHash} from 'node:crypto';
import {parseAnnotationRange, isAreaRange, refinementRange} from '@/lib/document';
import {durableMutation,type MutationReceipt} from '@/lib/artifacts';
import {readableArtifact} from '@/lib/artifacts';
import { canAnnotate } from '@artifactbin/contracts/sharing';
import { parseHtmlNodeAnchor } from '@artifactbin/contracts/html-annotation';
/**
 * GET /api/artifacts/:id/annotations — the annotation list, anchors in
 * CURRENT coordinates. `?status=open` (default) | `resolved` | `all`.
 *
 * Comments are sidecar relations. Read the artifact and its annotations
 * separately; page GET returns only the document source and current revision.
 * Uniform 404 for an unreachable id, like every scoped read.
 */
import { createAnnotationFor, listAnnotationPageFor } from '@/lib/annotations';
import { accountOf, actingKey, type AccessActor } from '@/lib/accounts';
import { withTokenAuth } from '@/lib/authentication';
import { capabilityGuard } from '@/lib/artifacts';
import { annotationAuthorForRequest } from '@/lib/annotations';
import { baseUrl, decodePage, encodeCursor, json, readJson, Reply, toResponse } from '@/lib/http';
import { monitoringGuidance } from '@/lib/artifact-wire';

const STATUSES = new Set(['open', 'resolved', 'all']);

/** Shared by both doors: the ?status= vocabulary and the {annotations} envelope. */
export async function respondToAnnotationList(request: Request, actor: AccessActor, id: string): Promise<Response> {
  const raw = new URL(request.url).searchParams.get('status') ?? 'open';
  if (!STATUSES.has(raw)) return json({ error: 'invalid_status' }, 400);
  const author=new URL(request.url).searchParams.get('author')??undefined;
  if(author!==undefined&&!/^[A-Za-z0-9_-]{1,128}$/.test(author))return json({error:'invalid_author'},400);
  const scope=createHash('sha256').update(JSON.stringify([id,actor.principalGroup?accountOf(actor):actor.userId??actor.tokenId,raw,author,...(actor.acting?[actingKey(actor)]:[])])).digest('hex');
  const page = decodePage(Object.fromEntries(new URL(request.url).searchParams), 'comments');
  if (page instanceof Reply) return toResponse(page);
  if(page.cursor&&page.cursor.scope!==scope)return json({error:'invalid_cursor',hint:'Restart the listing without --cursor; its target or filters changed.'},400);
  const result = await listAnnotationPageFor(actor, id, {status: raw as 'open' | 'resolved' | 'all', limit: page.limit, after: page.cursor?.seq as string | undefined,author});
  if (!result) return json({ error: 'not_found' }, 404);
  return json({ annotations: result.annotations, next_cursor: result.next ? encodeCursor('comments', {seq: result.next,scope}) : null });
}

export const GET = withTokenAuth((request, { actor, params }) =>
  respondToAnnotationList(request, actor, params.id),
);

/** Agent creation uses stable node identity or a unique text quote. */
export const POST = withTokenAuth(async (request, { actor, params, clientHarness }) => {
  const body = await readJson(request);
  if (!body) return json({error: 'invalid_json'}, 400);
  const anchor = body.anchor === undefined ? undefined : parseHtmlNodeAnchor(body.anchor);
  if (body.anchor !== undefined && (!anchor || body.node_id !== undefined || body.quote !== undefined)) return json({error:'invalid_annotation_body'},400);
  if (Object.keys(body).some(key => !['node_id', 'quote', 'range', 'body', 'anchor'].includes(key)) ||
    typeof body.body !== 'string' || !body.body.trim() || body.body.length > 100000 ||
    (body.node_id !== undefined && (typeof body.node_id !== 'string' || !body.node_id.trim())) ||
    (body.quote !== undefined && (typeof body.quote !== 'string' || !body.quote.trim())) ||
    (body.node_id === undefined && body.quote === undefined && !anchor))
    return json({error: 'invalid_annotation_body', hint: 'Supply body and an HTML anchor object, or a legacy node_id or quote anchor.'}, 400);
  const range=body.range==null?undefined:parseAnnotationRange(body.range);
  if(body.range!=null&&(!range||(isAreaRange(refinementRange(range))&&body.quote!==undefined)))return json({error:'bad_range'},400);
  if(anchor && range && (!isAreaRange(range) || anchor.quote || anchor.range))return json({error:'bad_range'},400);
  const viewState=body.view_state===undefined?undefined:parseCommentViewState(body.view_state);
  if(body.view_state!==undefined&&!viewState)return json({error:'bad_view_state'},400);
  // Commenting is an act attributed to a PERSON: a guest is sent to sign in and
  // a test user is held inside its sandbox, at this door exactly as at the
  // browser's (lib/capabilities).
  const refusal = await capabilityGuard(actor, 'comment', params.id);
  if (refusal) return toResponse(refusal);
  const key=request.headers.get('Idempotency-Key');
  const work=async(receipt?:MutationReceipt)=>{
  const made = await createAnnotationFor(actor, params.id, {
    body: body.body as string, ...(anchor ? { anchor } : {}), ...(typeof body.node_id === 'string'?{nodeId:body.node_id}:{}),...(typeof body.quote==='string'?{quote:body.quote}:{}),...(range?{range}:{}),...(viewState?{viewState}:{}),
  }, annotationAuthorForRequest(request, clientHarness),receipt);
  if (made instanceof Reply) return toResponse(made);
  if (!made) return json({error: 'not_found'}, 404);
  if ('refused' in made && made.refused === 'invalid_annotation_revision') return json({error: made.refused, field: 'anchor.revision', hint: 'anchor.revision is the page version number as a string (read.mjs shows it as version), not the state hash or an edit ID.'}, 400);
  if ('refused' in made && made.refused === 'stale') return json({error: 'stale', current_revision: String(made.head.version), hint: 'The element this anchor names is no longer on the page: read it again and anchor to a node in its current version.'}, 409);
  if ('refused' in made) return json({error: made.refused, hint: 'Read the current page again, then supply an HTML anchor with its revision, stable nodeId and quote.'}, 400);
  // A script-less agent that comments is told to watch for the answers, as a publish tells it.
  return json({...made, ...monitoringGuidance(baseUrl(request), params.id, 'html', 'comment')}, 201);
  };
  if(!key)return work();
  const access=await readableArtifact(actor,params.id);if(!access||!canAnnotate(access.role))return json({error:'not_found',admission_refused:true},404);
  const result=await durableMutation(actor,request.url,key,{operation:'create_comment',id:params.id,body},async receipt=>{const response=await work(receipt);return {status:response.status,body:await response.json()};});
  const terminal=!['operation_pending','outcome_unknown','idempotency_mismatch','invalid_idempotency_key'].includes(String(result.body.error));
  return json(result.body,result.status,terminal?{'X-Artifactbin-Mutation-Receipt':key}:{});
});
