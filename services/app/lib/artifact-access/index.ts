/**
 * THE ACCESS RULE for artifacts: one module for the rule in both languages it is asked in, below the store
 * (lib/artifacts) that loads and writes rows. Nothing here writes the artifacts table.
 *  - The row and the SQL scopes every scoped statement runs under, with the trash gate composed in (./scopes).
 *  - FOLLOWS: a follower's effective access is its leader's, in both languages (./leader `accessOf`, the scopes).
 *  - Ownership and the role lattice, decided from a row and the access facts (./access, ./access-facts).
 *  - Dataset grants (policy version 2) and the host-only proofs a saved document's writes carry (./grants).
 *  - The capability table: what an actor's kind allows, and the refusal to answer (./capabilities).
 */
export type { ArtifactRow, Scope } from './scopes';
export {
  LIVE_ARTIFACT_SQL, SHARE_PREDICATE, actingAudiencePredicate, actingReader, actingSharePredicate, annotationScope, commentMonitorScope, editorScope, groupMemberPredicate, ownedListingPredicate, ownerPredicate, ownerScope,
  policyReaderSql, reactionScope, sharingScope, storedOwnerPredicate, writerFor,
} from './scopes';
export { LEADER_ACCESS_SQL, LeaderNotLoaded, accessOf, leaderAccessSql, ledColumns } from './leader';
export type { Led } from './leader';
export { documentEditorReaches, effectiveRole, holdsCreatingToken, linkRoleOf, managesSharing, ownsArtifact, reachesAsAccount, roleWithoutLink } from './access';
export { READER_FACTS_SQL, liveAccessFacts, memoAccessFacts, preloadAccessFacts, requestAccessFacts, snapshotAccessFacts, transactionAccessFacts } from './access-facts';
export type { AccessFacts, ReaderFacts } from './access-facts';
export { lockAuthorization, lockOrder } from './locks';
export { readThrough, uploadGrantContext } from './grants';
export { attestSavedHtmlUpload } from './saved-html-upload';
export { can, refusalFor } from './capabilities';
export { grantNamedViewer, replaceNamedShares } from './shares';
