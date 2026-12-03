/**
 * ACTING AT A LOWER ROLE IN ONE GROUP. A person's request may carry
 *
 *   X-Artifactbin-Acting: <group id>; role=member
 *   X-Artifactbin-Acting: <group id>; role=admin
 *
 * and is then decided as if that person held a direct seat on that one group at that role and nothing else: no role on
 * any other group (ancestors, siblings, anything elsewhere), so everything a group decides (its pages, datasets,
 * comments, publishing, members, invitations, settings, sharing) is decided as for that seat. A Member holds no Admin or
 * Editor right anywhere and no role on the groups below. An Admin administers that group and, as administration flows
 * down the tree, every group below it, and holds no role above or beside it: what a direct Admin of that group alone
 * gets. Their own personal space (pages they own, their account, shares that name them) is unchanged. It only ever
 * lowers: a request it would raise is refused, a group share reaches them only where their own memberships reach it too,
 * and `role=admin` needs their own Admin role on the group (directly or through an ancestor).
 *
 * Accepted only on a person's own request: their browser session, or a bearer of theirs (a run sign-in a service
 * obtained for them included). Refused with 400 `ACTING_INVALID`: on a group's sign-in, a browser session's scripted
 * browser, a pages-host agent cookie, nobody; on a malformed value or a role other than those listed; on a group the
 * person neither belongs to directly nor administers through an ancestor (for `role=admin`, one they do not
 * administer); on a route that would hand out something outliving the request (a credential), which could not carry
 * it.
 *
 * A DOCUMENT'S FRAME carries it: `GET /api/page/frame/<id>` with the header (an account session's own request) mints a
 * ticket recording the group and role, and the pages session it buys on the document's own origin decides every read
 * there exactly as a request carrying the header would, checked again on every request: once the person no longer holds
 * that reach it reads as no one, never as them in full. The header itself is refused on a document's origin, so nothing
 * there changes or sheds it. A browser holds one pages session per document: the same document framed at another
 * access replaces it. A request refused BECAUSE of it (the same decision without it would have allowed) answers 403
 * `{"error": <the refusal's code>, "acting_role": <role>}`. Leaving a group and creating a root group change the
 * person's real seats, which a view never does: both are refused while acting, at either role.
 */

/** The request header, lower-case as `Headers` reads it. */
export const ACTING_HEADER = 'x-artifactbin-acting';
/** The roles a request may act at; a later `viewer` joins this list and the access rules. */
export const ACTING_ROLES = ['member', 'admin'] as const;
export type ActingRole = (typeof ACTING_ROLES)[number];
/** The 400 a header that cannot be applied answers. */
export const ACTING_INVALID = 'acting_invalid';
/** The field a refusal caused by acting carries, beside the refusal's own `error`. */
export const ACTING_REFUSAL_FIELD = 'acting_role';

/** What a valid header asks for: the group, by id, and the role. */
export interface ActingRequest { groupId: string; role: ActingRole }

/** A group id as the header may name one: the identity module's ids are of these characters. */
const GROUP_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** One parameter, `name=value`, of the tokens a header parameter is made of. */
const PARAMETER = /^([A-Za-z][A-Za-z0-9_-]*)=([A-Za-z][A-Za-z0-9_-]*)$/;

/**
 * The header's value parsed: the request, or null for anything malformed or unsupported (an absent header is
 * the caller's to tell apart, `null` from `Headers.get`). Grammar: `<group id>` `;` `role=<role>`, optional whitespace
 * around each part, exactly one `role` parameter and no other, names compared case-insensitively, values exactly.
 */
export function parseActing(value: string): ActingRequest | null {
  const [group, ...parameters] = value.split(';').map((part) => part.trim());
  if (!group || !GROUP_ID.test(group) || parameters.length !== 1) return null;
  const parameter = PARAMETER.exec(parameters[0]!);
  if (!parameter || parameter[1]!.toLowerCase() !== 'role') return null;
  const role = parameter[2]!;
  return (ACTING_ROLES as readonly string[]).includes(role) ? { groupId: group, role: role as ActingRole } : null;
}

/**
 * A document's doors beside the API that take the header, `/a/<id>/<door>`: an export, a download, a file's own bytes,
 * the live stream and the frame a client reads after its ping, and the document's first-view asset door.
 */
const ACTING_DOCUMENT_DOORS = ['export', 'download', 'raw', 'events', 'events/frame', 'assets'] as const;
const ACTING_PATH = new RegExp(`^/(?:api/|a/[A-Za-z0-9]+/(?:${ACTING_DOCUMENT_DOORS.join('|')})/?$)`);
/**
 * Where the header applies (a pathname): the API and the document doors above; every other address refuses it. A host
 * showing a document at an acting role follows no link to one of these at the person's own access, which would read it
 * as them in full.
 */
export const actingApplies = (pathname: string): boolean => ACTING_PATH.test(pathname);

