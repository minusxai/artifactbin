/**
 * A DATASET WRITE'S COMMIT — the one guarded statement behind lib/document-data/dataset-mutate, which has
 * already run the author's DML and stored the rows it produced. Inside the caller's transaction (or as its
 * single statement), it:
 *  - swaps the head to `meta` if and only if the rows the caller read are still the head (`edit_id`) and the
 *    policy revision is unchanged. Dataset writes pass `granted`: the write decision (lib/dataset-permissions:
 *    role, v3 rules, the access ceiling, program trust) was re-checked inside this
 *    transaction under the row lock. Without it the statement keeps its own editor-scope / policy-viewer guard;
 *  - archives the previous state, coalesced on the edit protocol's window;
 *  - notifies the dataset's live channel with the new edit id.
 * No row is a lost compare-and-swap or revoked access, both of which the caller handles by re-reading.
 *
 * And a dataset POLICY's commit, the guarded statement behind lib/document-data/dataset-policy.
 */
import type { AccessActor } from '@/lib/accounts';
import type { Queryable } from '@artifactbin/contracts/db';
import { newEditId } from '../document';
import { artifactQuery } from './document';
import { leaderAccessSql, LIVE_ARTIFACT_SQL, editorScope, policyReaderSql, reactionScope, sharingScope, type ArtifactRow } from '@/lib/artifact-access';
import { headBumpSql, notifyArtifactSql } from './table';

/** How long after the last archived version a write reuses that snapshot (matches the edit protocol). */
const WRITE_SNAPSHOT_WINDOW_MS = 120_000;

export interface DatasetCommit {
  /** The head the caller read and computed `meta` from. */
  current: ArtifactRow;
  actor: AccessActor;
  meta: Record<string, unknown>;
  /** The dataset policy's role for this write (`viewer` admits a policy reader), null for an editor's write. */
  policyRole: string | null;
  /** A declared (native) write that a policy admitted: a policy viewer needs no editor scope. */
  policyDeclared: boolean;
  /** The write decision (lib/dataset-permissions) was re-checked inside this transaction: access and editor scope are not re-asked. */
  granted: boolean;
}

export async function commitDatasetWrite(q: Queryable, commit: DatasetCommit): Promise<ArtifactRow | undefined> {
  const { current, actor, meta } = commit;
  const scope = editorScope(actor);
  // The policy reader's fence: a person's (or token's) read access, or for a group's sign-in its group's (lib/artifact-access).
  // $19 is the group's id (the head's `actor_group_id`), which is also what a group principal's scope binds.
  // Acting in one group (lib/accounts `ActingGrant`), $20 is that group: the reader's group facts are its, at its role.
  const reader = actor.principalGroup ? reactionScope(actor).where('$19') : policyReaderSql('$12', '$13', actor.acting ? { group: '$20', role: actor.acting.role } : undefined);
  const result = await artifactQuery<ArtifactRow>(q,
    `WITH updated AS (
       UPDATE artifacts
          SET meta = $3::jsonb, ${headBumpSql('$4', '$12', '$13', '$19')}
        WHERE id = $1 AND edit_id = $2 AND ($18::boolean OR access = 'readwrite') AND ${LIVE_ARTIFACT_SQL}
          AND policy_revision=$15 AND ($18::boolean OR (
            ($17::text IS NULL AND (${scope.where('$14')})) OR
            ($17='viewer' AND (${reader}) AND ($16::boolean OR (${scope.where('$14')})))
          ))
        RETURNING *
     ), archived AS (
       INSERT INTO artifact_versions (artifact_id, version, title, description, format, source, meta)
       SELECT $1, $5, $6, $7, $8, $9, $10::jsonb
        WHERE EXISTS (SELECT 1 FROM updated)
          AND NOT EXISTS (
            SELECT 1 FROM artifact_versions
             WHERE artifact_id = $1 AND created_at > now() - ($11::int * interval '1 millisecond')
          )
       ON CONFLICT DO NOTHING
     )
     SELECT u.*, ${notifyArtifactSql('u.id', 'u.edit_id')}, ${leaderAccessSql('u')} FROM updated u`,
    [
      current.id, current.edit_id, JSON.stringify(meta), newEditId(),
      current.version, current.title, current.description, current.format, current.source,
      JSON.stringify(current.meta), WRITE_SNAPSHOT_WINDOW_MS,
      actor.userId, actor.tokenId ?? actor.principalGroup?.tokenId ?? null, scope.val, current.policy_revision??0, commit.policyDeclared, commit.policyRole, commit.granted,
      actor.principalGroup?.id ?? null, ...(actor.acting ? [actor.acting.groupId] : []),
    ],
  );
  return result.rows[0];
}

/**
 * Store a validated dataset policy on the head `row` the caller read: only while the row is still exactly
 * that head (version, edit id, sharing revision), its policy revision is still `revision`, and the actor
 * still manages its sharing (lib/artifact-access `sharingScope`: a policy says who may use the data, so never an
 * editor link). Bumps the policy revision, audits the actor and notifies the row's channel;
 * null when any of that no longer holds (a conflict for the caller to answer).
 */
export async function commitDatasetPolicy(q: Queryable, actor: AccessActor, row: ArtifactRow, policy: unknown, revision: number): Promise<number | null> {
  const scope = sharingScope(actor);
  const result = await q.query<{ policy_revision: number }>(
    `WITH updated AS (
 UPDATE artifacts SET dataset_policy=$3::jsonb,policy_revision=policy_revision+1
 WHERE id=$1 AND ${scope.where('$2')} AND policy_revision=$4 AND deleted_at IS NULL
 AND version=$7 AND edit_id=$8 AND sharing_revision=$9
 RETURNING *), audit AS (
 INSERT INTO dataset_policy_audit(dataset_id,revision,policy,actor_user_id,actor_token_id)
 SELECT id,policy_revision,dataset_policy,$5,$6 FROM updated)
 SELECT policy_revision,${notifyArtifactSql('id', 'edit_id')} FROM updated`,
    [row.id, scope.val, JSON.stringify(policy), revision, actor.userId, actor.tokenId, row.version, row.edit_id, row.sharing_revision ?? 0],
  );
  return result.rows[0]?.policy_revision ?? null;
}
