/**
 * WHO MAY READ A DATASET, AND WHICH ROWS: one decision every row-reading door asks, and the role view
 * (./view) it hands them.
 *
 *  - The role is the dataset's own sharing (./role). Owner and editor are admin-equivalent: the whole
 *    dataset. Every other role sees only what its v3 select entry allows (./stored-policy; a stored policy
 *    that is not version 3 throws for them); a role with no select entry on any table gets the uniform 404.
 *  - A PRIVATE dataset's signed_in and anonymous rules never apply (the visibility ceiling, plan §3/§8).
 *  - The decision's `identity` names the role, the policy revision, the session and the rules, for
 *    cursors and read fences: any change refuses a continuation.
 */
import { isDatasetAdmin, type DatasetRole, type DatasetRuleRole, type DatasetSelectPermission, type DatasetTableName } from '@artifactbin/contracts/dataset-permissions';
import type { Queryable } from '@artifactbin/contracts/db';
import type { Scalar } from '@artifactbin/contracts/sql';
import type { AccessActor } from '@/lib/accounts';
import { accessOf, liveAccessFacts, transactionAccessFacts, type AccessFacts, type ArtifactRow } from '@/lib/artifact-access';
import { catalogOf, DatasetError, LIVE_QUERY_TABLE, liveConnectionOf, loadDatasetRows, type CatalogRowView, type DatasetCatalog, type DatasetTable } from '@/lib/datasets';
import { datasetRole, type DatasetRoleRow } from './role';
import { storedPolicy } from './stored-policy';
import { sessionRead, shows, unrestricted, viewRows, type DatasetSession } from './view';

/** The dataset columns a read decision consults: its access columns, its policy and its catalog. */
export type DatasetReadRow = DatasetRoleRow & Pick<ArtifactRow, 'format' | 'meta'> & Partial<Pick<ArtifactRow, 'dataset_policy' | 'policy_revision'>>;

export interface DatasetReadOptions {
  /** The caller arrives through a page linking the dataset (page GraphQL): page readers get signed_in or anonymous. */
  throughPage?: boolean;
  /** The page whose GraphQL carries the read (its `X-Hasura-Page-Id`); implies `throughPage`. */
  pageId?: string;
  /** Decide inside this transaction, with its facts. */
  tx?: Queryable;
  facts?: AccessFacts;
}

interface TableSelect extends DatasetTableName {
  /** The table's declared source columns: what a rule may show, hide or filter on. */
  columns: string[];
  permission: DatasetSelectPermission | null;
}
export type DatasetReadDecision =
  | { allowed: false; role: DatasetRole | null }
  | {
      allowed: true;
      role: DatasetRole;
      /** Owner or editor: the whole dataset, no rule applies. */
      admin: boolean;
      /** Every table readable whole: the view changes nothing (no materialisation). */
      full: boolean;
      tables: TableSelect[];
      session: DatasetSession;
      identity: string;
    };

const READ_ALL: DatasetSelectPermission = { columns: '*', filter: {}, allow_aggregations: true };
const same = (a: DatasetTableName, b: DatasetTableName) => a.schema === b.schema && a.name === b.name;

/** The dataset's catalog tables (a flat dataset's one `public.rows`) and their declared source columns. */
function tablesOf(row: Pick<ArtifactRow, 'meta'>): Array<DatasetTableName & { columns: string[] }> {
  // A live dataset's one rule table: a select entry on it lets that role run the declared queries of pages.
  if (liveConnectionOf(row.meta)) return [{ ...LIVE_QUERY_TABLE, columns: [] }];
  const flat = ((row.meta as { columns?: Array<{ name: string }> } | null)?.columns ?? []).map((c) => c.name);
  return catalogOf(row)?.tables.map(({ schema, name, columns }) => ({ schema, name, columns: columns.map((c) => c.name) })) ?? [{ schema: 'public', name: 'rows', columns: flat }];
}

function admitted(row: DatasetReadRow, role: DatasetRole, tables: TableSelect[], session: DatasetSession, admin: boolean): DatasetReadDecision {
  const full = tables.every((t) => !!t.permission && unrestricted(t.permission));
  const identity = JSON.stringify([role, row.policy_revision ?? 0, session, admin ? null : tables.map(({ schema, name, permission }) => [schema, name, permission])]);
  return { allowed: true, role, admin, full, tables, session, identity };
}

/** The one read decision. `row` is the dataset head the caller reads (its policy revision is part of the answer). */
export async function datasetReadAccess(row: DatasetReadRow, actor: AccessActor, options: DatasetReadOptions = {}): Promise<DatasetReadDecision> {
  if (row.format !== 'dataset') return { allowed: false, role: null };
  const facts = options.facts ?? (options.tx ? transactionAccessFacts(actor, options.tx) : liveAccessFacts(actor));
  const role = await datasetRole(row, actor, { facts, throughPage: !!options.throughPage || !!options.pageId });
  if (!role) return { allowed: false, role };
  const all = tablesOf(row).map((t) => ({ ...t, permission: READ_ALL }));
  const session: Record<string, Scalar> = {
    'x-hasura-role': role,
    ...(actor.userId ? { 'x-hasura-user-id': actor.userId } : {}),
    ...(options.pageId ? { 'x-hasura-page-id': options.pageId } : {}),
  };
  if (isDatasetAdmin(role)) return admitted(row, role, all, session, true);
  const read = storedPolicy({ policy: row.dataset_policy, tables: tablesOf(row).map(({ schema, name }) => ({ schema, name })), live: !!liveConnectionOf(row.meta) });
  // The visibility ceiling is the effective row's: a dataset following a page is as private as the page (lib/artifact-access `accessOf`).
  if (accessOf(row).visibility === 'private' && (role === 'signed_in' || role === 'anonymous')) return { allowed: false, role };
  const tables = tablesOf(row).map((table): TableSelect => {
    const entry = read.policy.tables.find((t) => same(t.table, table))?.select_permissions?.find((e) => e.role === (role as DatasetRuleRole));
    return { ...table, permission: entry ? entry.permission : null };
  });
  if (!tables.some((t) => t.permission)) return { allowed: false, role };
  return admitted(row, role, tables, session, false);
}

const entryFor = (decision: DatasetReadDecision, table: DatasetTableName) => (decision.allowed ? decision.tables.find((t) => same(t, table)) : undefined);

/** The select rule for one table, or null when the role cannot read it. */
function selectFor(decision: DatasetReadDecision, table: DatasetTableName): DatasetSelectPermission | null {
  return entryFor(decision, table)?.permission ?? null;
}

/**
 * May this role run SQL over the table? The select rule's `allow_aggregations` (Hasura's name, kept in policies)
 * means exactly that now: SQL can count, sum, group and join, so it is the one SQL permission. Owner and editor always.
 */
export function canRunSql(decision: DatasetReadDecision, table: DatasetTableName): boolean {
  if (!decision.allowed) return false;
  if (decision.admin) return true;
  return !!selectFor(decision, table)?.allow_aggregations;
}

/**
 * THE ONE SQL CHECK for a door that runs caller-written SQL over a whole dataset (query_resource, the dataset explorer,
 * a document's queries): the first readable table whose rule does not allow SQL, or null. Tables the role cannot read
 * are skipped (they answer no rows). The SQL is never inspected (a count hides in subqueries, windows and scalar
 * calls). A page's `_sql` refuses the same way per mounted table; a flagless role reads
 * rows through GraphQL or the server-built table read.
 */
export function sqlRefusal(decision: DatasetReadDecision): DatasetTableName | null {
  if (!decision.allowed || decision.admin) return null;
  return decision.tables.find((t) => t.permission && !canRunSql(decision, t)) ?? null;
}

/** What every SQL door says when `sqlRefusal` (or its per-table form) refuses: `table` as the caller names it. */
export const sqlRefusalMessage = (table: string) => `your role's rule for ${table} does not allow SQL (allow_aggregations); read its rows instead`;

const notFound = () => new DatasetError('Dataset not found', 404);
/** Declared by the dataset (never a door's decoration, such as the page row ID). */
const declared = (decision: DatasetReadDecision, table: DatasetTableName) => entryFor(decision, table)?.columns ?? [];

/** A model (SQL) table the role may not read whole is answered empty: its SQL reads rows the rule cannot judge. */
const emptyModel = (table: DatasetTable): DatasetTable => ({ ...table, sql: `SELECT * FROM (${table.sql}) AS af_hidden_model WHERE 0` });

/**
 * The role view as `executeCatalog` takes it (lib/datasets `CatalogRowView`), or null when it changes
 * nothing. Hidden columns leave the catalog (so a query cannot name, filter, sort or aggregate them);
 * hidden tables keep their shape with no rows; a connected (Postgres) catalog cannot be filtered here,
 * so a role it would restrict gets the uniform 404.
 */
export function datasetView(decision: DatasetReadDecision): CatalogRowView | null {
  if (!decision.allowed) throw notFound();
  if (decision.full) return null;
  const { session } = decision;
  // The rows and columns this view yields depend on each table's rule, its declared columns and the session values
  // the rule reads, never on who asks: readers under the same rule and values share every cache keyed on it.
  const identity = JSON.stringify(decision.tables.map((t) => [t.schema, t.name, t.columns, t.permission, t.permission ? sessionRead(t.permission, session) : null]));
  return {
    identity,
    catalog(catalog: DatasetCatalog): DatasetCatalog {
      if (catalog.kind !== 'stored') throw notFound();
      return {
        ...catalog,
        tables: catalog.tables.map((table) => {
          const permission = selectFor(decision, table);
          if (table.sql !== undefined) return permission && unrestricted(permission) ? table : emptyModel(table);
          if (!permission || permission.columns === '*') return table;
          return { ...table, columns: table.columns.filter((c) => shows(permission, c.name)) };
        }),
      };
    },
    rows(table: DatasetTable, rows: Record<string, unknown>[]): Record<string, unknown>[] {
      const permission = selectFor(decision, table);
      if (!permission) return [];
      return viewRows(rows, declared(decision, table), permission, session, table.objectKey);
    },
  };
}

/**
 * The catalog this role may see, for doors that describe it (schemas, definitions, the raw catalog): hidden
 * columns removed and tables it cannot select left out. Execution keeps those tables, empty, so model SQL
 * naming them stays valid. The uniform 404 when it may see none.
 */
export function viewCatalog<T extends DatasetCatalog>(decision: DatasetReadDecision, catalog: T): T {
  const view = datasetView(decision);
  if (!view) return catalog;
  const viewed = view.catalog(catalog);
  return { ...catalog, tables: viewed.tables.filter((table) => selectFor(decision, table)) };
}

/**
 * One stored table's rows as this role may see them, loaded from the dataset row (the head, or an
 * archived revision's metadata). Without a table: the flat dataset's `public.rows`.
 */
export async function datasetRowsFor(decision: DatasetReadDecision, row: { meta: unknown }, table: DatasetTableName = { schema: 'public', name: 'rows' }): Promise<Record<string, unknown>[]> {
  const view = datasetView(decision);
  const meta = (row.meta ?? {}) as { objectKey?: unknown };
  const stored = catalogOf(row)?.tables.find((t) => same(t, table));
  const objectKey = stored?.objectKey ?? (typeof meta.objectKey === 'string' ? meta.objectKey : undefined);
  const rows = await loadDatasetRows({ meta: { objectKey } });
  if (!view) return rows;
  const shape: DatasetTable = stored ?? { schema: table.schema, name: table.name, columns: ((meta as { columns?: DatasetTable['columns'] }).columns ?? []), ...(objectKey ? { objectKey } : {}) };
  return view.rows(shape, rows);
}

/** A dataset may be exported as an image (a keyed render serves every row) only to a role that sees it whole. */
export function datasetExportable(decision: DatasetReadDecision): boolean {
  return decision.allowed && decision.full;
}

/**
 * A reader's dataset wire (the artifact GET, the content door): the rows, columns, counts and catalog this
 * role may see. Unchanged for a role that sees every row.
 */
export async function viewDatasetWire(decision: DatasetReadDecision, row: { meta: unknown }, wire: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!decision.allowed) throw notFound();
  if (decision.full) return wire;
  const rows = await datasetRowsFor(decision, row);
  const flat = selectFor(decision, { schema: 'public', name: 'rows' });
  const columns = Array.isArray(wire.columns) ? (wire.columns as Array<{ name?: unknown }>).filter((c) => !!flat && typeof c?.name === 'string' && shows(flat, c.name)) : wire.columns;
  const { totalRows: _total, truncated: _truncated, ...rest } = wire;
  const meta = (rest.meta ?? null) as { catalog?: DatasetCatalog } | null;
  return { ...rest, ...(meta?.catalog ? { meta: { ...meta, catalog: viewCatalog(decision, meta.catalog) } } : {}), columns, rowCount: rows.length, rows };
}
