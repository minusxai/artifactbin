/**
 * GET /api/groups/:id/service-sign-ins — a group's approvals of configured services (contracts service-audiences
 * `GROUP_SIGN_IN_PATH`) and the services that may be approved, for one of its Admins (direct, or through an ancestor).
 * POST `{service_id, role}` — an Admin approves one: that service may then sign an agent in as the group at `role`
 * (`member` or `editor`) with nobody present, until an Admin revokes it. A browser session only; same-site writes.
 */
import { json, readJson, unauthorized } from '@/lib/http';
import { refusesCrossSite, sessionActor } from '@/lib/authentication';
import { GroupError, actingGroupWriteRefusal, approveServiceGroupSignIn, listServiceGroupSignIns } from '@/lib/groups';

async function admin(request: Request, ctx: { params: Promise<Record<string, string>> }) {
  const actor = await sessionActor(request);
  if (actor.credential !== 'session' || !actor.userId) return unauthorized(request);
  if (refusesCrossSite(request, actor)) return json({ error: 'forbidden' }, 403);
  // Acting in one group (contracts acting): an Admin's act, made only where the acting seat administers (lib/groups `actingGroupWriteRefusal`).
  if (actor.acting) { const acted = await actingGroupWriteRefusal({ userId: actor.userId, acting: actor.acting }, 'admin', String((await ctx.params).id)); if (acted) return json(acted.body, acted.status); }
  return { userId: actor.userId, tokenId: actor.tokenId ?? null };
}
const refused = (error: unknown) => { if (error instanceof GroupError) return json({ error: error.code }, error.status); throw error; };

export async function GET(request: Request, ctx: { params: Promise<Record<string, string>> }) {
  const who = await admin(request, ctx); if (who instanceof Response) return who;
  try { return json(await listServiceGroupSignIns(who.userId, String((await ctx.params).id))); } catch (error) { return refused(error); }
}

export async function POST(request: Request, ctx: { params: Promise<Record<string, string>> }) {
  const who = await admin(request, ctx); if (who instanceof Response) return who;
  const body = await readJson(request) as { service_id?: unknown; role?: unknown } | null;
  if (!body) return json({ error: 'invalid_json' }, 400);
  // Audited (the group's change) with the credential the Admin used.
  try { return json(await approveServiceGroupSignIn(who.userId, String((await ctx.params).id), body.service_id, body.role, { tokenId: who.tokenId }), 201); } catch (error) { return refused(error); }
}
