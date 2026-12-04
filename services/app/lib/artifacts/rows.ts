/**
 * ONE ROW, read: the unscoped lookup the public serving paths decide on, the scoped reads an actor's
 * reach, ownership or the link admits, and the head an editor edits. Every read carries the trash gate
 * (./table), and every row it returns carries its leader (FOLLOWS: lib/artifact-access `LEADER_ACCESS_SQL`), so a
 * decision on a follower is its leader's. Below access and the write path, so both can read a row without a cycle.
 */
import type { AccessActor } from '@/lib/accounts';
import { getDb } from '../platform';
import { loadArtifactDocument } from './document';
import { servableDocument } from './servable';
import { LEADER_ACCESS_SQL, LIVE_ARTIFACT_SQL, accessOf, editorScope, ownerScope, sharingScope, type ArtifactRow, type Scope } from '@/lib/artifact-access';

/** A row without its content: every column but the two that carry it, `document` and `source`. */
export type ArtifactHeader = Omit<ArtifactRow, 'document' | 'source'>;
/**
 * The header's columns, spelled out because Postgres cannot say "all but". A column added to `artifacts` must be named
 * here, or a decision read from a header could consult a column it never loaded: the schema test
 * (__tests__/artifact-header.test.ts) fails on any drift.
 */
export const ARTIFACT_HEADER_COLUMNS = [
  'id', 'token_id', 'user_id', 'group_id', 'creator_user_id', 'visibility', 'dataset_policy', 'sharing_revision', 'policy_revision',
  'link_role', 'access', 'ancestor_ids', 'title', 'description', 'format', 'document_archived_at', 'meta', 'version', 'edit_id',
  'actor_user_id', 'actor_token_id', 'content_publisher_user_id', 'created_at', 'updated_at', 'forked_from', 'deleted_at',
  'actor_group_id', 'leader_id',
] as const;
const HEADER_SELECT = `${ARTIFACT_HEADER_COLUMNS.join(', ')}, ${LEADER_ACCESS_SQL}`;

/**
 * Unscoped read for the public serving paths (/a/<id> and its sub-routes).
 * The id is an ADDRESS, not a credential — whether this viewer may see the
 * row is the caller's decision (the visibility ACL), made before serving.
 */
export async function getArtifactById(id: string): Promise<ArtifactRow | null> {
  const db = await getDb();
  return loadArtifactDocument<ArtifactRow>(db,`SELECT *, ${LEADER_ACCESS_SQL} FROM artifacts WHERE id = $1 AND ${LIVE_ARTIFACT_SQL}`, [id]);
}

/**
 * The row's header — everything an access or role decision reads, and not the document: a JSONB value that is
 * megabytes for a large page, which the database would otherwise ship and the server decode just to be told no
 * (or to decide a role). Same trash gate and same row as {@link getArtifactById}.
 */
export async function getArtifactHeaderById(id: string): Promise<ArtifactHeader | null> {
  const db = await getDb();
  return (await db.query<ArtifactHeader>(`SELECT ${HEADER_SELECT} FROM artifacts WHERE id = $1 AND ${LIVE_ARTIFACT_SQL}`, [id])).rows[0] ?? null;
}

/** {@link getArtifactHeaderById} for several ids in one read (`id = ANY`): the live headers, in the order the database returns them. */
export async function getArtifactHeadersByIds(ids: readonly string[]): Promise<ArtifactHeader[]> {
  if (!ids.length) return [];
  const db = await getDb();
  return (await db.query<ArtifactHeader>(`SELECT ${HEADER_SELECT} FROM artifacts WHERE id = ANY($1::text[]) AND ${LIVE_ARTIFACT_SQL}`, [[...ids]])).rows;
}

/** The live versions of several rows, `id -> version`, and nothing else (a page's validator keys on what it embeds). */
export async function getArtifactVersionsByIds(ids: readonly string[]): Promise<Map<string, number>> {
  if (!ids.length) return new Map();
  const db = await getDb();
  return new Map((await db.query<{ id: string; version: number }>(`SELECT id, version FROM artifacts WHERE id = ANY($1::text[]) AND ${LIVE_ARTIFACT_SQL}`, [[...ids]])).rows.map((row) => [row.id, row.version]));
}

/** The columns a read-access decision consults (./read-access canReadArtifact) plus the revision: no content, no metadata. */
const ARTIFACT_ACCESS_COLUMNS = ['id', 'token_id', 'user_id', 'group_id', 'visibility', 'link_role', 'format', 'version', 'sharing_revision', 'leader_id'] as const satisfies readonly (keyof ArtifactHeader)[];
export type ArtifactAccessRow = Pick<ArtifactHeader, typeof ARTIFACT_ACCESS_COLUMNS[number] | 'leader'>;
/**
 * The cheapest row a hot path can decide read access on — a presence heartbeat, a live stream's re-authorization —
 * without shipping the document or metadata. Same trash gate and same row as {@link getArtifactById}.
 */
export async function getArtifactAccessById(id: string): Promise<ArtifactAccessRow | null> {
  const db = await getDb();
  return (await db.query<ArtifactAccessRow>(`SELECT ${ARTIFACT_ACCESS_COLUMNS.join(', ')}, ${LEADER_ACCESS_SQL} FROM artifacts WHERE id = $1 AND ${LIVE_ARTIFACT_SQL}`, [id])).rows[0] ?? null;
}

/**
 * Did the row's ACCESS change between the header an admission decided on and the whole row read after it? Then the
 * admission is asked again of the row that is served. A follower's access is its leader's: its leader, and that
 * leader's access columns and sharing revision, are compared too.
 */
export const accessMoved = (decided: ArtifactHeader, loaded: ArtifactHeader): boolean =>
  decided.visibility !== loaded.visibility || decided.link_role !== loaded.link_role || decided.user_id !== loaded.user_id
  || (decided.group_id ?? null) !== (loaded.group_id ?? null) || decided.token_id !== loaded.token_id || (decided.sharing_revision ?? 0) !== (loaded.sharing_revision ?? 0)
  || (decided.leader_id ?? null) !== (loaded.leader_id ?? null) || leaderKey(decided) !== leaderKey(loaded);
const leaderKey = (row: ArtifactHeader): string => {
  const leader = row.leader;
  return leader ? JSON.stringify([leader.id, leader.visibility, leader.link_role, leader.user_id, leader.group_id ?? null, leader.token_id, leader.sharing_revision ?? 0]) : '';
};

/**
 * Does the actor's reach (the same editor scope as {@link getArtifactFor}) include this row, and is it shared with
 * anyone? One EXISTS instead of loading the row and its share list to test `shares.length > 0`.
 */
export async function hasInvitedUsersFor(actor: AccessActor, id: string): Promise<boolean> {
  const db = await getDb();
  const scope = editorScope(actor);
  const found = await db.query<{ shared: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM artifact_shares s WHERE s.artifact_id = artifacts.id) AS shared FROM artifacts WHERE id = $1 AND ${scope.where('$2')}`,
    [id, scope.val],
  );
  return found.rows[0]?.shared === true;
}



const SHARES_PROJECTION="COALESCE((SELECT jsonb_agg(jsonb_build_object('email',s.email,'role',s.role) ORDER BY s.email) FROM artifact_shares s WHERE s.artifact_id=artifacts.id),'[]'::jsonb) AS shares";

async function getArtifactScoped(scope: Scope, id: string): Promise<ArtifactRow | null> {
  const db = await getDb();
  return loadArtifactDocument<ArtifactRow>(db,`SELECT artifacts.*, ${SHARES_PROJECTION}, ${LEADER_ACCESS_SQL} FROM artifacts WHERE id = $1 AND ${scope.where('$2')}`, [id, scope.val]);
}

/**
 * The head an EDITOR reads to edit (the CLI pull, the browser editor's load):
 * one the current code no longer reads throws UnservableDocument
 * (lib/artifacts/servable), so an author never edits a retired shape.
 */
export async function getEditableArtifactFor(actor: AccessActor, id: string): Promise<ArtifactRow | null> {
  const row = await getArtifactFor(actor, id);
  return row && servableDocument(row);
}

/**
 * A ref target ANY caller may use: link-readable, exactly the anonymous
 * viewer's cut of canReadArtifact. Assets and documents routinely land under
 * different identities (two agent sessions each on their own anonymous token;
 * an unclaimed upload referenced from an account-owned doc), and anonymous
 * assets are born public — so ownership-scoping made "publish the image, then
 * reference it" fail for no reason the user could see. PRIVATE stays invisible
 * cross-identity: the same uniform "does not resolve" as a nonexistent id,
 * never an existence oracle.
 */
export async function getLinkReadableArtifact(id: string): Promise<ArtifactRow | null> {
  const row = await getArtifactById(id);
  // A follower is link-readable when its leader is (lib/artifact-access `accessOf`); its own visibility grants nothing.
  return row && accessOf(row).visibility !== 'private' ? row : null;
}

/** The actor's REACH: what they own, and what they are named editor on. */
export function getArtifactFor(actor: AccessActor, id: string): Promise<ArtifactRow | null> {
  return getArtifactScoped(editorScope(actor), id);
}

/** What the actor may change the sharing of (lib/artifact-access `sharingScope`): the read behind every policy write. */
export function getSharingArtifactFor(actor: AccessActor, id: string): Promise<ArtifactRow | null> {
  return getArtifactScoped(sharingScope(actor), id);
}

/** What the actor OWNS — the read behind every owner-only surface (sharing, metadata, delete). */
export function getOwnedArtifactFor(actor: AccessActor, id: string): Promise<ArtifactRow | null> {
  return getArtifactScoped(ownerScope(actor), id);
}
