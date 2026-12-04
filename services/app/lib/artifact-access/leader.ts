/**
 * FOLLOWS: an artifact that FOLLOWS a leader (`artifacts.leader_id`) has no effective access of its own. Read, edit,
 * comment, export and ownership all come from the leader: its owner (user, group, creating token), its visibility and
 * link role, and its named and group shares. Everything else stays the follower's own: its id, format, dataset policy and
 * write ACL, content, versions, comments, trash stamp and placement, and its own stored access columns, which decide
 * again when it stops following (lib/artifacts follows). Flat: a leader follows nothing and a follower leads nothing.
 *
 * In JavaScript every rule function asks {@link accessOf} first. The row seams (lib/artifacts rows) load the leader's
 * access columns beside a follower with {@link LEADER_ACCESS_SQL}; a follower loaded WITHOUT them throws rather than
 * decide on its own columns (fail closed), and one whose leader is gone (trashed or erased) decides as a private row
 * nobody owns. In SQL the scopes (./scopes) evaluate their predicate over the same effective row.
 */
import type { ArtifactRow } from './scopes';

/** The leader's columns a follower takes, as the seams load them: access, and what a follower's surfaces show of it. */
export type LeaderAccess = Pick<ArtifactRow, 'id' | 'token_id' | 'user_id' | 'group_id' | 'visibility' | 'link_role' | 'title' | 'format'> & { sharing_revision: number };

/**
 * A scalar subquery giving the LIVE leader of the row `row` as JSON (`null` when it follows nothing or its leader is
 * gone), named `leader`: every seam that loads a row a decision is made on selects it beside `leader_id`.
 */
export const leaderAccessSql = (row = 'artifacts'): string =>
  `(SELECT row_to_json(leader_row) FROM (SELECT l.id, l.token_id, l.user_id, l.group_id, l.visibility, l.link_role, l.title, l.format, l.sharing_revision FROM artifacts l WHERE l.id = ${row}.leader_id AND l.deleted_at IS NULL) leader_row) AS leader`;
export const LEADER_ACCESS_SQL = leaderAccessSql();
/** `leader_id` and the leader, for a projection of the row `row` a rule will decide on: `SELECT id, ..., ${ledColumns('a')}`. */
export const ledColumns = (row = 'artifacts'): string => `${row}.leader_id, ${leaderAccessSql(row)}`;

/** What a rule needs to know about a row's leader: whether it has one, and (when it does) the leader as loaded. */
export interface Led { leader_id: string | null; leader?: LeaderAccess | null }

/** A follower was handed to an access rule without its leader: a projection to fix, never a decision to guess. */
export class LeaderNotLoaded extends Error {
  constructor(leaderId: string | null) {
    super(leaderId ? `follows: a row following ${leaderId} was decided without its leader (select leaderAccessSql beside leader_id)` : 'follows: a row was decided without its leader_id (select leader_id and leaderAccessSql)');
  }
}

/**
 * THE EFFECTIVE ACCESS ROW: `row` itself when it follows nothing; otherwise `row` with its leader's owner, visibility
 * and link role, and the LEADER's id, which is the id whose named and group shares decide (./access-facts). Its format,
 * metadata, policy and write ACL stay the row's own. The result follows nothing, so asking again changes nothing.
 */
export function accessOf<T extends Led & Partial<Pick<ArtifactRow, 'id' | 'token_id' | 'user_id' | 'group_id' | 'visibility' | 'link_role'>>>(row: T): T {
  // A projection that did not select `leader_id` cannot say the row follows nothing: refuse to decide on it.
  if (row.leader_id === undefined) throw new LeaderNotLoaded(null);
  if (row.leader_id === null) return row;
  if (row.leader === undefined) throw new LeaderNotLoaded(row.leader_id);
  // Gone (trashed or erased): a private row nobody owns, whose shares (asked by the leader's id) reach nobody live.
  const leader = row.leader ?? { id: row.leader_id, token_id: null, user_id: null, group_id: null, visibility: 'private' as const, link_role: null };
  return { ...row, id: leader.id, token_id: leader.token_id, user_id: leader.user_id, group_id: leader.group_id ?? null, visibility: leader.visibility, link_role: leader.link_role, leader_id: null, leader: null };
}
