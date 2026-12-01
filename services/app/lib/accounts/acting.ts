/**
 * WHAT AN ACTING REQUEST DECIDED ON (contracts acting): the groups and artifacts whose access a decision asked about while
 * the request acted as a Member of one group, noted by the deciding modules (lib/groups `actorGroupRole`,
 * lib/artifact-access acting facts) for the current request only. When that request is refused, the app's edge asks
 * whether the person, deciding the same things without acting, would hold more on any of them: then the refusal was
 * acting's, and says so (`acting_role`). Nothing here decides access; it only remembers what was asked, bounded.
 */
import { currentRequest } from '../platform';
import type { ActingGrant } from './actors';
import type { ArtifactRole } from '@artifactbin/contracts/sharing';

/** At most this many of each are remembered: a refusal is about one or two; a listing decides many and refuses none. */
const MAX_NOTED = 32;
interface Noted { groups: Set<string>; artifacts: Set<string>; required: Set<ArtifactRole> }
const noted = new WeakMap<Request, Noted>();

/** Note that the current request's decision asked about this group or artifact while acting. Off-request: nothing. */
const notedOf = (request: Request): Noted => {
  let held = noted.get(request);
  if (!held) noted.set(request, held = { groups: new Set(), artifacts: new Set(), required: new Set() });
  return held;
};
export function noteActingDecision(kind: 'group' | 'artifact', id: string): void {
  const request = currentRequest();
  if (!request) return;
  const held = notedOf(request);
  const set = kind === 'group' ? held.groups : held.artifacts;
  if (set.size < MAX_NOTED) set.add(id);
}

/** Note the least role an acting scope built for the current request requires of an artifact (lib/artifact-access scopes). */
export function noteActingRequirement(role: ArtifactRole): void {
  const request = currentRequest();
  if (request) notedOf(request).required.add(role);
}

/** What the request's decisions asked about while acting, and the roles its scopes required (empty when nothing was noted). */
export function actingDecisionsOf(request: Request): { groups: string[]; artifacts: string[]; required: ArtifactRole[] } {
  const held = noted.get(request);
  return { groups: [...held?.groups ?? []], artifacts: [...held?.artifacts ?? []], required: [...held?.required ?? []] };
}

/** The person the current request acts for, and their grant (set by the request resolver once it applied the header). */
const acted = new WeakMap<Request, { userId: string; acting: ActingGrant }>();
/** Record that the current request acts for `userId` at `acting` (lib/authentication request-identity). */
export function noteRequestActing(userId: string, acting: ActingGrant): void {
  const request = currentRequest();
  if (request) acted.set(request, { userId, acting });
}
/**
 * The current request's acting grant when it acts for `userId`, else null: what an event the person is the subject of
 * records as done while acting (lib/analytics, which names its subject by id alone).
 */
export function requestActingFor(userId: string | null | undefined): ActingGrant | null {
  const request = currentRequest(), held = request ? acted.get(request) : undefined;
  return held && userId && held.userId === userId ? held.acting : null;
}
