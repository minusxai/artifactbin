/**
 * The BROWSER's handle on one document. Either browser credential authorizes:
 * an account session, or the agent-session cookie naming an anonymous token
 * (lib/agent-session) — both through the one `*For` scope family: an account
 * reaches everything it owns, an anonymous token what it created.
 *
 * `browserActor` also refuses a cross-site mutation: these are cookie-
 * authenticated, so a browser is by definition the caller and Origin is
 * present and unforgeable.
 */
import { artifactToWireWithAnnotations } from '@/lib/annotations';
import {runOperation} from '@/lib/operations';
import { ensureUserToken, withAccountToken } from '@/lib/accounts';
import { followersOf, getEditableArtifactFor, readableArtifact } from '@/lib/artifacts';
import { updateMetadataFromBody } from '@/lib/artifact-wire';
import { browserActor } from '@/lib/authentication';
import { trashArtifactFor } from '@/lib/workspace';
import { PUBLISH_BODY_LIMIT, baseUrl, json, readJson, toResponse } from '@/lib/http';


/** GET /api/my/artifacts/:id — owner-actor full read-back (for the editor). */
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const actor = await browserActor(request);
  if (actor instanceof Response) return actor;
  const { id } = await ctx.params;
  const row = await getEditableArtifactFor(actor, id);
  if (!row) return json({ error: 'not_found' }, 404);
  const wire = await artifactToWireWithAnnotations(row, baseUrl(request), actor.userId);
  // The EDITOR loads through here, and it names a dataset in the data view —
  // "C1kWy2" names nothing to a person. artifactToWire has no viewer to check
  // access with, so the join happens where one exists: a ref the viewer may
  // not read keeps its id alone rather than leaking what it is called.
  const refs = (wire as { refs?: Array<{ id: string; kind: string }> }).refs;
  if (Array.isArray(refs)) {
    (wire as { refs?: unknown }).refs = await Promise.all(refs.map(async (ref) => {
      // DATASETS only. The data view is the one place a ref is named, and it
      // names datasets; an image-heavy document would otherwise pay a lookup
      // per picture on every editor load to answer a question nobody asks.
      if (ref.kind !== 'dataset') return ref;
      const target = (await readableArtifact(actor, ref.id, { admission: 'account' }))?.row;
      return target
        ? { ...ref, title: target.title ?? null }
        : ref;
    }));
  }
  // FOLLOWS (lib/artifact-access leader): a leader lists its followers here, under it, as no listing does.
  return json({ ...wire, followers: row.leader_id ? [] : await followersOf(row.id) });
}

/**
 * PUT /api/my/artifacts/:id — owner-actor full replace (editor save). The
 * SAME pipeline the bearer route runs (lib/artifact-wire): only the credential
 * differs, so the validation, the version bump and the answer are identical.
 */
export async function PUT(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const actor = await browserActor(request);
  if (actor instanceof Response) return actor;
  const { id } = await ctx.params;
  const body=await readJson(request,{limit:PUBLISH_BODY_LIMIT});if(!body)return json({error:'invalid_json'},400);
  // Only bundled HTML allocates dependencies. Other saves keep the initiating credential for audit.
  const allocatesDependencies=typeof body.html==='string'&&body.publicationBundle!==undefined;
  const writer=allocatesDependencies?(actor.userId?{...actor,tokenId:await ensureUserToken(actor.userId)}:await withAccountToken(actor)):actor;
  return writer?runOperation('update_artifact',request,writer,{...body,id}):json({error:'unauthorized'},401);
}

/** Browser metadata shares the same state condition and validation as the CLI. */
export async function PATCH(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const actor = await browserActor(request);
  if (actor instanceof Response) return actor;
  const body = await readJson(request);
  if (!body) return json({ error: 'invalid_json' }, 400);
  const { id } = await ctx.params;
  return toResponse(await updateMetadataFromBody(actor,id,body,baseUrl(request)));
}

/**
 * DELETE /api/my/artifacts/:id — put an artifact you own in the trash.
 *
 * A FOLDER TAKES ITS SUBTREE, in the one statement lib/trash runs, and there is
 * no refusal and no `?force` here: nothing is erased, so there is no decision to
 * confirm. The rows are listed and restorable, and stay so — lib/trash keeps no
 * retention and runs no sweep.
 */
export async function DELETE(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const actor = await browserActor(request);
  if (actor instanceof Response) return actor;
  const { id } = await ctx.params;
  if (!(await trashArtifactFor(actor, id))) return json({ error: 'not_found' }, 404);
  return json({ ok: true });
}

/**
 * POST /api/my/artifacts/:id/restore lives beside this one (restore/route.ts)
 * rather than as a verb in the body here: it is a distinct act on a row this
 * door can no longer even see, since every read in this file goes through the
 * trash gate.
 */
