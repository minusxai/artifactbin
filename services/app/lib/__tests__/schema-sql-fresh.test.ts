/**
 * ONE READABLE SCHEMA, RENDERED. Each package declares its own tables; the schema renderer writes them into
 * SCHEMA.sql / roles.sql / grants.sql at the repo root, and this test fails the build when a checked-in file is stale
 * or when two packages declare one table.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderedSchema } from '@/__tests__/rendered-schema';

const ROOT = path.resolve(__dirname, '../../../..');
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const rendered = renderedSchema;

describe('the rendered schema', () => {
  it('fresh app initialization omits retired agents, schedules, the runner\'s store and the page functions\' tables',()=>{
    const schema=rendered().schema;
    for(const table of ['hosted_conversations','hosted_branches','runner_schedules','runner_schedule_occurrences','runner_schedule_attempts','remote_agents','remote_work','runner_runs','runner_events','html_backend_versions','html_backend_secrets','page_function_schedules'])expect(schema).not.toContain('CREATE TABLE IF NOT EXISTS app.'+table+' (');
  });
  it('records queryable compile versions for filtered backfills', () => {
    const schema = read('SCHEMA.sql');
    const prepared = schema.slice(schema.indexOf('CREATE TABLE IF NOT EXISTS app.prepared_pages'), schema.indexOf('CREATE TABLE IF NOT EXISTS app.live_query_results'));
    for (const column of ['compiler_version', 'island_build', 'css_version', 'ssr_bundle', 'page_format', 'handover_contract']) {
      expect(prepared).toContain(column);
      expect(schema).toContain(`idx_prepared_${column}`);
    }
  });
  it('SCHEMA.sql is exactly what the renderer produces (regenerate with npm run render:schema)', () => {
    const schema = rendered().schema;
    expect(read('SCHEMA.sql')).toBe(schema);
    const tokens = schema.slice(schema.indexOf('CREATE TABLE IF NOT EXISTS auth.tokens'), schema.indexOf('CREATE TABLE IF NOT EXISTS auth.handle_reservations'));
    expect(tokens).toMatch(/expires_at TIMESTAMPTZ[\s\S]*last_used_at TIMESTAMPTZ/);
  });
  it('indexes the approvals of a page by page, for the export revision read and every approval lookup, with a plain idempotent statement', () => {
    expect(read('SCHEMA.sql')).toContain('CREATE INDEX IF NOT EXISTS idx_page_query_approvals_page ON app.page_query_approvals (page_id);');
  });
  it('roles.sql creates a role per package and the schema each one OWNS, grants USAGE, and grants no table privilege', () => {
    const roles = read('roles.sql');
    expect(roles).toMatch(/CREATE ROLE artifactbin_events\s+LOGIN/);
    expect(roles).toMatch(/CREATE SCHEMA app AUTHORIZATION artifactbin_app/);
    expect(roles).toMatch(/CREATE SCHEMA auth AUTHORIZATION artifactbin_auth/);
    expect(roles).toMatch(/CREATE SCHEMA events AUTHORIZATION artifactbin_events/);
    expect(roles).toMatch(/GRANT USAGE ON SCHEMA app TO artifactbin_auth/);
    // The app READS the log it does not own — the events service is its only writer.
    expect(roles).toMatch(/GRANT USAGE ON SCHEMA events TO artifactbin_app/);
    // The identity module owns the read views; the app reaches identity only through them, never the auth schema.
    expect(roles).toMatch(/CREATE SCHEMA identity AUTHORIZATION artifactbin_auth/);
    expect(roles).toMatch(/GRANT USAGE ON SCHEMA identity TO artifactbin_app/);
    expect(roles).not.toMatch(/GRANT USAGE ON SCHEMA auth TO artifactbin_app/);
    expect(roles).not.toMatch(/ON (ALL )?TABLES?/i);
    expect(roles).not.toMatch(/DEFAULT PRIVILEGES/i);
  });
  it('grants.sql carries exactly the cross-schema reads and nothing else: the app reads identity only through its views', () => {
    const grants = read('grants.sql').split('\n').filter((l) => /^\s*(GRANT|ALTER DEFAULT)/i.test(l));
    expect(grants).toEqual([
      'GRANT SELECT ON app.deployment_members, app.deployment_state, app.identity_settings TO artifactbin_auth;',
      'GRANT SELECT ON events.events TO artifactbin_app;',
      'GRANT SELECT ON ALL TABLES IN SCHEMA identity TO artifactbin_app;',
      'ALTER DEFAULT PRIVILEGES FOR ROLE artifactbin_auth IN SCHEMA identity GRANT SELECT ON TABLES TO artifactbin_app;',
    ]);
    expect(read('grants.sql')).not.toMatch(/ON auth\./);
  });
  it('IDENTITY.sql is exactly what the renderer produces: the views an identity boot creates (a reader may copy it byte for byte)', () => {
    expect(read('IDENTITY.sql')).toBe(rendered().identity);
    expect(rendered().identity).toMatch(/^CREATE OR REPLACE VIEW identity\.tokens AS/m);
    // Views only: nothing that writes or drops, and the schema created only where it is missing (no database CREATE needed).
    expect(rendered().identity.replace(/^--.*$/gm, '')).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|GRANT|ALTER)\b/);
    expect(rendered().identity).not.toMatch(/CREATE SCHEMA IF NOT EXISTS/);
    // No secret column in any view.
    expect(rendered().identity).not.toMatch(/\bt\.token_hash\b|\bs\."?token"?\b,/);
  });
  it('every table has exactly one owning package, and the declared set is the literal below', () => {
    const owners = rendered().tables;
    expect(Object.keys(owners).sort()).toEqual(['app.legacy_page_migrations','app.page_file_follow_migrations','app.identity_settings','app.artifact_group_shares','app.group_quotas','app.group_audit','app.native_identity_imports', 'app.object_writes','app.group_links','auth.account_preferences','app.deployment_state','app.deployment_members','app.ownership_transfers','app.event_outbox','events.deliveries','app.member_notifications', 'app.user_blocks', 'app.user_site_roots', 'app.export_image_cache', 'app.export_images', 'app.mermaid_images', 'app.mermaid_harvests', 'app.annotations', 'app.mutation_receipts', 'app.artifact_creation_operations', 'app.artifact_edits','app.region_states','app.region_updates','app.region_snapshots','app.artifact_id_registry','app.id_reservation_batches', 'app.artifact_shares', 'app.artifact_source_ids', 'app.artifact_versions', 'app.artifacts', 'app.analytics_events', 'app.artifact_view_totals', 'app.canonical_view_totals', 'app.canonical_view_visitors', 'app.codes', 'app.comment_images', 'app.comment_reactions', 'app.dataset_images', 'app.dataset_file_migrations', 'app.dataset_policy_audit', 'app.dataset_connections', 'app.page_query_approvals', 'app.dataset_usage',
      'app.document_trust', 'app.group_trust', 'app.pages_sessions', 'app.prepared_pages', 'app.live_query_results', 'app.relations', 'app.web_assets', 'auth.clients', 'auth.credentials',
      'auth.users', 'auth.tokens', 'auth.handle_reservations', 'auth.groups', 'auth.group_hierarchy', 'auth.group_members', 'auth.group_invitations', 'auth.group_mail_outbox', 'auth.group_sign_in_grants', 'auth.host_tenancy_changes', 'events.events', 'events.feed_head'].sort());
    expect(new Set(Object.values(owners))).toEqual(new Set(['app', 'auth', 'events']));
  });
});

describe('Better Auth in the rendered schema', () => {
  it('SCHEMA.sql carries Better Auth\'s four tables, schema-qualified, and no placeholder', () => {
    const sql = read('SCHEMA.sql');
    for (const t of ['user', 'session', 'account', 'verification']) expect(sql).toMatch(new RegExp(`create table "auth"\\."${t}"`, 'i'));
    expect(sql).not.toMatch(/rendered in wave 3/);
  });
});
