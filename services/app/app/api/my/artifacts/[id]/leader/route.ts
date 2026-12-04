/**
 * PUT /api/my/artifacts/:id/leader — `{"leader_id": "<id>"}` makes the artifact FOLLOW that leader (its access is then
 * the leader's: lib/artifact-access leader); `{"leader_id": null}` stops it following, and its own settings decide
 * again. The owner of both, by either browser credential (lib/artifacts `setLeader`: flat, re-pointing its followers).
 * The uniform 404 for an id that is unknown or not the caller's; a 409 names why a follow cannot be made.
 */
import { FollowRefused, getSharingFor, setLeader } from '@/lib/artifacts';
import { browserActor } from '@/lib/authentication';
import { ID_RE } from '@/lib/platform';
import { json, readJson } from '@/lib/http';

export async function PUT(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const actor = await browserActor(request);
  if (actor instanceof Response) return actor;
  const { id } = await ctx.params;
  const body = await readJson(request);
  if (!body || !Object.hasOwn(body, 'leader_id')) return json({ error: 'invalid_leader', hint: 'Send {"leader_id": "<id>"} to follow, or {"leader_id": null} to stop following.' }, 400);
  const leaderId = body.leader_id;
  if (leaderId !== null && (typeof leaderId !== 'string' || !ID_RE.test(leaderId))) return json({ error: 'invalid_leader' }, 400);
  try {
    await setLeader(actor, id, leaderId);
  } catch (error) {
    if (!(error instanceof FollowRefused)) throw error;
    return error.code === 'not_found' ? json({ error: 'not_found' }, 404) : json({ error: 'follow_refused', reason: error.code }, 409);
  }
  const state = await getSharingFor(actor, id);
  return state ? json({ id, leader_id: state.leader_id, leader: state.leader, sharing: state }) : json({ error: 'not_found' }, 404);
}
