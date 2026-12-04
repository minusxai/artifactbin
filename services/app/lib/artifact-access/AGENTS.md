# Artifact access

Server-only access rules (`index.ts`) cover roles, dataset grants, capabilities and lock order (`locks.ts`).
`shares.ts` writes named shares. lib/artifacts owns artifact rows, locks them for ACL changes and advances
the sharing revision in the same transaction. Ordinary reads resolve matching invitations.

## Rules
- Change the rule in both languages in one edit: `access.ts` and `scopes.ts` must give every actor the same role.
- What a public or unlisted link grants: `linkRoleOf` (the row's `link_role`, viewer when null; nothing on a private
  row), capped at `ANONYMOUS_CEILING` (viewer) for a caller with no account, a guest, or a test user outside its
  sandbox. It never grants ownership or sharing (a sharing change asks `sharingScope`), never lists a row
  (listings read `roleWithoutLink`), never edits a live dataset, and on a dataset is one input to its single
  role, writing what its rules allow.
- Lock before deciding. A write that decides access inside its transaction calls `lockAuthorization` first
  (documents, then datasets, each tier by `lockOrder`; SQL locking several rows orders `id COLLATE "C"`), then
  reads every fact through `transactionAccessFacts`, which locks each APP fact it reads (shares, group shares) FOR
  SHARE in that statement. Never decide from a fact read before the locks or outside the transaction.
- An insert can narrow a role (a dataset rule matches exactly one role) and an absent row cannot be locked: insert
  or change shares, group shares, link role, visibility and policy only while holding the artifact's row FOR UPDATE.
- Identity facts (accounts, groups, memberships, the tree) are the identity module's rows, read through its views
  (contracts `IDENTITY_VIEWS`) at decision time inside the decision's transaction and NEVER locked: the app role may
  not lock them (validate's table-ownership check refuses it), a decision never waits for or blocks an identity write,
  and a membership granted or revoked, a subtree moved or a group deleted takes effect from the next decision. A
  deleted group grants nothing: every read keeps `deleted_at IS NULL`, whatever app rows still name the group.
- Groups form one tree (lib/groups hierarchy). Shares and a group-owned row's member audience reach a group's
  subtree in both languages (`reachedGroupsSql`, `groupAudience`); admin flows down (`group_admins`).
  Scoped group sign-ins keep their own access levels. Identity increments the hierarchy revision on each topology change.
- Follows (`leader.ts`): a row with `leader_id` takes its owner, visibility, link role and shares from its leader;
  its own columns are kept and decide again when it stops following. In JavaScript every rule asks `accessOf`; a row
  decided without `leader_id`, or a follower without its `leader` (`leaderAccessSql` beside it), throws. In SQL every
  scope evaluates its predicate once over the effective row; listings exclude followers (`ownedListingPredicate`,
  `leader_id IS NULL`). `leader_id` is written only by lib/artifacts `follows` (ordered row locks, flat). A new raw read of
  access columns, `writerFor`, `holdsCreatingToken` or `leader_id` is listed with its reason in
  `lib/__tests__/follows-guard.test.ts`.
- Acting (contracts acting): group facts are one direct seat's (lib/groups `actingRoleOn`); raw role reads are listed in
  `lib/__tests__/acting-role-guard.test.ts`, its edge in server `acting-admission.ts`.
- Facts read inside a write are read-only: never stamp or update a fact row while deciding (an upgraded share
  lock deadlocks two readers of one page). Unresolved invitations are stamped by ordinary reads only.
- A writer that cannot follow the order runs its whole transaction under lib/platform `retryOnConflict`. An app
  invariant keyed on an account (a quota, a count) serializes on lib/platform `lockSubjects`, never the account row.
- A new writer of these tables joins the lock-order trace in `services/app/__tests__/page-sql-door-locks.test.ts`
  ("every writer locks its artifacts by tier and lockOrder, before its facts"); a new tier or tail joins the
  order list in the `locks.ts` header.

## Checks
- `npm test -- --files services/app/lib/artifact-access/__tests__/{access,grants,group-shares,proofs,subgroups,follows}.test.ts services/app/lib/dataset-permissions/__tests__/role.test.ts services/app/__tests__/page-sql-door-locks.test.ts`
- Follows under concurrency: `services/app/lib/artifacts/__tests__/follows-race-postgres.test.ts` (two writers, flat).
- `__tests__/lock-order-postgres.test.ts` is the two-connection Postgres regression (subtree cases, identity changes
  not waiting, the next decision refusing); `services/app/lib/platform/__tests__/identity-roles-postgres.test.ts` proves the
  split-role grants. Both run only where Docker has the Postgres image (CI's integration project, locally
  `npm run test:integration -- <file>`) and are skipped elsewhere.
