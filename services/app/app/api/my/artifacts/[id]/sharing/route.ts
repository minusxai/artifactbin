import {userPageUrl} from '@/lib/user-pages';
/** Browser sharing: anyone with edit access reads it; changing named grants, link access and dataset writes takes
 * sharing authority (lib/artifact-access `sharingScope`: never an editor link or the host's document-editor grant).
 * Ownership is independent of the share list. Deletion/restoration retain their
 * owner-only routes. The domain transaction rechecks authorization under a lock.
 */
import { FollowsLeader, capabilityGuard, followsLeaderBody, getArtifactFor, getSharingArtifactFor, getSharingFor, updateSharingFor } from '@/lib/artifacts';
import { parseAccessValue, parseLinkRoleValue, parseShareEntries, parseVisibilityValue } from '@/lib/artifact-wire';
import type { SharingPatch } from '@artifactbin/contracts/sharing';
import { browserActor } from '@/lib/authentication';
import { shareTargetsRefusal, TEST_ACCOUNT_RESTRICTED } from '@/lib/accounts';
import { json, readJson, Reply, toResponse } from '@/lib/http';


export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const actor = await browserActor(request);
  if (actor instanceof Response) return actor;
  const { id } = await ctx.params;
  const state = await getSharingFor(actor, id);
  if (!state) return json({ error: 'not_found' }, 404);
  const row=await getArtifactFor(actor,id);
  return json({...state,user_page_url:row?await userPageUrl(row):null});
}

export async function PUT(request: Request, ctx: { params: Promise<{ id: string }> }) {
  // browserActor also refuses a cross-site mutation: this is cookie-
  // authenticated, so a browser is by definition the caller.
  const actor = await browserActor(request);
  if (actor instanceof Response) return actor;
  const { id } = await ctx.params;
  const body = await readJson(request);
  if (!body) return json({ error: 'invalid_json' }, 400);

  // The SAME parsers every other door runs (lib/artifact-wire), never a copy:
  // a door with its own parsing accepts `access` on a document and answers 200
  // for a write the SQL then drops, where the others answer 400, and one error
  // code ends up with two different refusals.
  // Only someone who manages its sharing gets past this read, so anyone else (an editor link included) gets the stranger's 404.
  const current = await getSharingArtifactFor(actor, id);
  if (!current) return json({ error: 'not_found' }, 404);
  // Sharing is how an artifact reaches a PERSON by address, so it is one of the
  // acts a guest is sent to sign in for; a test user shares only inside its own
  // sandbox, where the addresses it could name are its own (lib/capabilities).
  const refusal = await capabilityGuard(actor, 'share', id);
  if (refusal) return toResponse(refusal);

  const patch: SharingPatch = {};
  const visibility = parseVisibilityValue(body.visibility, !!(current.user_id || current.group_id));
  if (visibility instanceof Reply) return toResponse(visibility);
  if (visibility) patch.visibility = visibility;

  // GENERAL ACCESS: the tier (visibility) and the role the link grants are
  // two independent controls in the dialog, and independent here too — an
  // owner may set either without restating the other.
  const linkRole = parseLinkRoleValue(body.linkRole);
  if (linkRole instanceof Reply) return toResponse(linkRole);
  if (linkRole) patch.linkRole = linkRole;

  const access = parseAccessValue(body.access, current.format);
  if (access instanceof Reply) return toResponse(access);
  if (access) patch.access = access;
  const shares = parseShareEntries(body.shares);
  if (shares instanceof Reply) return toResponse(shares);
  const boxed = await shareTargetsRefusal(actor, shares);
  if (boxed) return json({ error: TEST_ACCOUNT_RESTRICTED, detail: boxed }, 403);
  if (shares) patch.shares = shares;

  let state;
  try { state = await updateSharingFor(actor, id, patch); }
  catch (error) { if (error instanceof FollowsLeader) return json(followsLeaderBody(error.leader), 409); throw error; }
  if (!state) return json({ error: 'not_found' }, 404);
  const row=await getArtifactFor(actor,id);
  return json({...state,user_page_url:row?await userPageUrl(row):null});
}
