import { SQL_WALL_OVERHEAD_MS, sqlTimeout, SQL_QUERY_DEFAULT_MS, SQL_QUERY_MAX_MS } from '@artifactbin/contracts/sql';
import {isIP} from 'node:net';

import { parseAssetsOrigin } from '@artifactbin/utils/assets-origin';
import { parseOutboundIps } from '@artifactbin/utils/public-address';
import { DEFAULT_UPLOAD_MAX_BYTES } from '@artifactbin/contracts/upload-limits';
import { ownerHostConflicts, parseDnsHostname } from '@artifactbin/contracts/owner-host';
import { IDENTITY_SCHEMA } from '@artifactbin/contracts/identity-service';
import { isLocalDevelopmentHost, parseAliasOrigins } from '@artifactbin/contracts/server-identity';
import { parseServiceAudiences, type ServiceAudience } from '@artifactbin/contracts/service-audiences';
import { parseTestDomainSignIn } from '@artifactbin/contracts/test-domain';

/**
 * The ONLY file that reads process.env, which keeps runtime configuration
 * auditable in one place.
 *
 * NAMES ARE NAMESPACED BY MODULE: `MODULE__NAME` (two underscores), and there
 * is exactly ONE spelling of each setting. There is no unnamespaced fallback:
 * two spellings for one setting is a trap — a file carrying both, where the
 * namespaced one silently wins and the other reads as live — so an
 * unnamespaced name is simply not a setting.
 * Production hard-fails when
 * AUTH__SECRET or APP__PUBLIC_BASE_URL is absent (see the composition root); every boot, development
 * included, refuses without APP__PAGES_HOST (PAGES_HOST below).
 * Two deliberate exceptions, because they are conventions every host and
 * pooler documents: `DATABASE_URL` and `S3_URL`. `NODE_ENV` is the runtime's.
 * `TEST_DOMAIN` + `TEST_DOMAIN_OTP` are the test-domain sign-in pair the identity
 * service, the eval harness and CI secrets share (TEST_DOMAIN below).
 * Guarded by lib/__tests__/env-namespacing.test.ts.
 */

/**
 * Every name this module has asked for. Recorded rather than declared, so the
 * list cannot drift from the reads — `unknownEnvNames` below reports anything
 * of our shape that nobody asked for, which is how a typo (`AUTH__SECERT`)
 * announces itself instead of silently doing nothing.
 */
const asked = new Set<string>();
/** Settings a test has replaced (`overrideConfig`), answered by `env()` before the process environment. */
const envOverrides = new Map<string, string | undefined>();
export const envNamesRead = (): ReadonlySet<string> => asked;

/** Read `${module}__${name}`. There is no other spelling. */
export function env(module: string, name: string): string | undefined {
  const key = `${module}__${name}`;
  asked.add(key);
  return envOverrides.has(key) ? envOverrides.get(key) : process.env[key];
}


/**
 * Names of OUR shape (`MODULE__NAME`) that nothing read — a typo, or a setting
 * from a version that no longer has it. Everything else in the environment
 * belongs to the machine and is none of our business.
 */
export function unknownEnvNames(
  environment: Record<string, string | undefined> = process.env,
  read: ReadonlySet<string> = asked,
): string[] {
  return Object.keys(environment)
    .filter((k) => k.includes('__') && /^[A-Z][A-Z0-9_]*$/.test(k))
    .filter((k) => !read.has(k))
    .sort();
}

/**
 * This process's own address. Read EAGERLY, and once: a setting read only on
 * the right-hand side of a `??` is never evaluated when the left side is set,
 * so it never reaches `envNamesRead` and the boot notice calls it unread.
 */
const APP_PORT = env('APP', 'PORT');
const THIS_PROCESS = `http://127.0.0.1:${APP_PORT ?? '3000'}`;

/**
 * Vite's HMR websocket port in dev. Vite defaults to 24678 for EVERY project,
 * so two checkouts running side by side collide there while their app ports
 * do not — the second boot logs "Port 24678 is already in use" and its hot
 * reload silently never connects. Derived from the app port (+1) so that
 * choosing an app port chooses this one too; `APP__HMR_PORT` overrides it.
 */
export const APP_HMR_PORT_SETTING = env('APP', 'HMR_PORT');
export function resolveHmrPort(explicit: string | undefined, appPort: number): number {
  const n = Number(explicit);
  return explicit && Number.isInteger(n) && n > 0 && n < 65536 ? n : appPort + 1;
}

/** Enables POST /api/tokens minting. Unset ⇒ the endpoint answers 404. */
export const ADMIN_SECRET = env('ADMIN', 'SECRET');

/**
 * THE database env — the URL is the type (lib/db.ts parseDatabaseUrl):
 * unset ⇒ embedded PGLite at the app package's data/pglite (stable across
 * launch directories); `pglite://<path>` ⇒ embedded PGLite at that explicit
 * path (`pglite://memory` for RAM); anything else ⇒ Postgres, passed to pg
 * verbatim. Tests always run in-memory regardless.
 */
export const DATABASE_URL = process.env.DATABASE_URL;

export const IS_TEST = process.env.NODE_ENV === 'test';

/**
 * Development mode. Used to decide whether prebuilt server-side bundles may be
 * cached in module memory: in dev they are rebuilt under the running process
 * (scripts/build-server-reader.mjs), and a cached copy would serve markup from
 * BEFORE the rebuild while the browser loads the new client half — a hydration
 * mismatch produced entirely by the dev loop.
 */
export const IS_DEV = process.env.NODE_ENV === 'development';

/** Shared authentication signing secret. The fallback is for local dev only. */
export const AUTH_SECRET = env('AUTH', 'SECRET') ?? 'dev-only-secret-change-me';


/**
 * Per-token artifact cap — creation answers
 * 403 quota_exceeded at the cap. 0 disables the check.
 */
export const ARTIFACT_QUOTA_PER_TOKEN = Number(env('QUOTA', 'ARTIFACTS_PER_TOKEN') ?? '1000');

/**
 * THE BYTE CAP — how many stored bytes one importer may cause (uploaded images
 * plus the URLs they were the first to import). 0 disables it.
 *
 * A separate question from ARTIFACT_QUOTA_PER_TOKEN, which counts ROWS and so
 * bounds nothing expensive: a thousand artifacts can be five gigabytes or five
 * kilobytes. URL-kept assets make bytes the thing worth capping, and the charge
 * is the importer's, once — a second document naming an already-cached URL
 * fetches nothing and stores nothing (lib/asset-quota).
 */
export const ASSETS_MAX_BYTES_PER_TOKEN = Number(env('ASSETS', 'MAX_BYTES_PER_TOKEN') ?? '10000000000');

/**
 * How many proxies sit in front of this app — which is to say, how much of
 * `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto` was written by something we trust
 * (lib/http `trustedForwarded`, lib/accounts `forwardedFor`).
 *
 * The header is a list, and each hop APPENDS the address it received the
 * connection from, so a route sees `<whatever the client sent>, <what proxy1
 * saw>, …`. Everything to the LEFT of our own hops is caller-supplied text.
 * Reading the wrong end lets a caller pick their own rate-limit bucket, which
 * is the same as having no limit.
 *
 * 1 matches the documented deployment shape (one TLS-terminating proxy in front
 * of the server — Caddy/Traefik/your host's). Raise it when another trusted hop is added in
 * front (a CDN, say); never raise it past the number of proxies that actually
 * rewrite the header, or the extra hops start reading caller-controlled values
 * again. 0 means no proxy: every forwarded header is the caller's, so none is read and `Host` names the
 * addressed host. Unparseable or negative: 1.
 */
function parseTrustedProxyHops(value: string | undefined): number {
  const hops = Math.trunc(Number(value ?? '1'));
  return Number.isFinite(hops) && hops >= 0 && value?.trim() !== '' ? hops : 1;
}
export let TRUSTED_PROXY_HOPS = parseTrustedProxyHops(env('HTTP', 'TRUSTED_PROXY_HOPS'));

/**
 * Object storage as ONE connection string (see lib/object-store/url.ts):
 *   s3://KEY:SECRET@s3.us-west-1.amazonaws.com/bucket/artifacts?region=us-west-1
 * Unset, the app falls back to the local filesystem so a laptop and CI need no
 * external service — the same promise PGLite makes for the database.
 */
export const S3_URL = process.env.S3_URL;

/**
 * TEST-DOMAIN SIGN-IN (contracts `parseTestDomainSignIn`; the identity service owns the code). The app
 * keeps only the DOMAIN, and only when the whole pair is valid, so the feature is on here exactly when
 * it is on at login: new `users` rows for an address at it are marked `test_account`
 * (lib/accounts/test-accounts), and those accounts stay away from everyone else. Unset = off.
 */
export let TEST_DOMAIN: string | undefined = (() => {
  const parsed = parseTestDomainSignIn(process.env.TEST_DOMAIN, process.env.TEST_DOMAIN_OTP);
  return parsed.state === 'on' ? parsed.value.domain : undefined;
})();

/**
 * THE ROW CAP, one number for both places rows can pile into a page. Ingest:
 * a 200k-row sheet imports fine and then makes an unloadable page (every row
 * fetched, parsed and serialized into the document), so a dataset is a SAMPLE
 * — the first N rows — and the true row count is recorded so nothing is
 * silent. Query: one `<Query>` result is serialized into the page (and every
 * reader's download), so it carries at most the same N rows; a cut result is
 * RECORDED (`truncated`, `totalRows`), never silent. One cap means
 * `select * from ref_<id>` is never cut: only a query that GROWS its input — a
 * join, a range() — meets it.
 */
export const MAX_ROWS_LIMIT = Number(env('SQL', 'MAX_ROWS') ?? '10000');

/**
 * How long one query may run before it is interrupted. A document renders
 * behind its queries, so a runaway query is a hung page; the engine's progress
 * handler interrupts it inside the statement, and its thread is free again.
 */
export const QUERY_TIMEOUT_MS = sqlTimeout(env('SQL', 'QUERY_TIMEOUT_MS'), SQL_QUERY_DEFAULT_MS, SQL_QUERY_MAX_MS, 'SQL__QUERY_TIMEOUT_MS');
export const SQL_READ_WALL_TIMEOUT_MS = QUERY_TIMEOUT_MS + SQL_WALL_OVERHEAD_MS;
/** How long one dataset write may run: fixed, whatever the read cap is. */
export const SQL_MUTATION_TIMEOUT_MS = 5_000;

/** Where the local fallback writes when S3_URL is unset. */
export const LOCAL_OBJECT_DIR = env('OBJECT_STORE', 'LOCAL_DIR') ?? '.artifact-objects';

/**
 * Web ingestion (lib/web-ingest) — importing an asset by URL fetches it ONCE,
 * server-side, and stores a copy; nothing is ever hotlinked. The private
 * switch admits loopback/RFC1918 targets so a dev checkout can ingest from
 * itself (gates do); link-local — the metadata IP — never softens. Production
 * leaves it off.
 */
export const WEB_INGEST_ALLOW_PRIVATE = env('WEB_INGEST', 'ALLOW_PRIVATE') === '1' || IS_DEV;
export const WEB_INGEST_TIMEOUT_MS = Number(env('WEB_INGEST', 'TIMEOUT_MS') ?? '10000');
/** Fetch ATTEMPTS one identity may spend per hour (lib/allowances webIngestRateLimited). */
export const WEB_INGEST_MAX_PER_HOUR = Number(env('WEB_INGEST', 'MAX_PER_HOUR') ?? '300');

/**
 * The biggest image an artifact may hold. Decoupled from MAX_DOCUMENT_BYTES (the
 * ~2 MB JSON-body cap) because an image rides its own object in the store and a
 * raw-body upload, not a base64 string in a JSON document.
 */
export const MAX_IMAGE_BYTES = Number(env('IMAGES', 'MAX_BYTES') ?? DEFAULT_UPLOAD_MAX_BYTES);

/**
 * PDFs and files share the 50 MB upload default. Downloads stream through
 * object-store getStream so each reader does not buffer an entire upload.
 * PDFs are not re-encoded, so uploaded bytes are also the stored bytes.
 */
export const MAX_PDF_BYTES = Number(env('PDF', 'MAX_BYTES') ?? DEFAULT_UPLOAD_MAX_BYTES);
export const MAX_FILE_BYTES = Number(env('FILES', 'MAX_BYTES') ?? DEFAULT_UPLOAD_MAX_BYTES);

/**
 * Public deployments require Resend credentials for login-code email. A
 * loopback development origin instead uses the protected local outbox owned by
 * the identity composition; the application itself never exposes a live code.
 */
export const RESEND_API_KEY = env('EMAIL', 'RESEND_API_KEY');

/**
 * The externally-visible origin, for absolute URLs built OUTSIDE a request
 * scope (`publicOrigin()`'s fallback). HTTP routes derive it from the request.
 */
export let PUBLIC_BASE_URL = env('APP', 'PUBLIC_BASE_URL') ?? `http://localhost:${APP_PORT ?? '3030'}`;
const assetsOriginSetting = env('APP', 'ASSETS_ORIGIN');
export let ASSETS_ORIGIN = assetsOriginSetting ? parseAssetsOrigin(PUBLIC_BASE_URL, null, assetsOriginSetting) : null;

/**
 * OTHER ADDRESSES THIS SAME DEPLOYMENT ANSWERS AT — a marketing hostname that
 * proxies to this process, a legacy name kept alive after a rename.
 *
 * `APP__PUBLIC_BASE_URL` stays the ONE canonical origin: every minted link, and
 * the `origin` of the public identity document, come from it. This list only
 * tells a client that a URL at one of these names is the same server, so a
 * pasted link is accepted and a folder tracked against the old name keeps
 * working — and clients still send every request and credential to the
 * canonical origin, never to a name on this list. The auth boundary treats
 * these names as the canonical one: an OAuth grant or bearer bound to an alias
 * (issued before a rename) keeps refreshing and authenticating.
 *
 * Comma-separated origins, validated with the one origin rule the CLI's
 * `normalizeServer` uses (HTTPS, or HTTP on a local development host; no path,
 * query, fragment or credentials). A malformed entry throws at module load,
 * because half a list is worse than a refused boot:
 * the missing half is a name that silently stops being the same server.
 */
export { parseAliasOrigins };
export let ALIAS_ORIGINS = parseAliasOrigins(env('APP', 'ALIAS_ORIGINS'));

/**
 * THE ADDRESSES THIS DEPLOYMENT'S OUTBOUND TRAFFIC LEAVES FROM: web ingestion, webhooks. Served publicly at
 * `GET /api/outbound-ips`, so an owner knows what to allow in a firewall. Comma-separated IP addresses (IPv4 or
 * IPv6); deployment-specific, so empty by default. A malformed entry throws at module load (`parseOutboundIps`).
 */
export let OUTBOUND_IPS = parseOutboundIps(env('APP', 'OUTBOUND_IPS'));

/**
 * EVERY DOCUMENT ON ITS OWN ORIGIN (lib/http/pages-origin) — the only way a document is rendered.
 * The hostname documents are served under, one label per document: `<hex(id)>.<pages host>`, and the
 * app page frames that origin. It may be a subdomain of the app's registrable domain, the app's own hostname
 * (documents one label under the app's address) or a domain of its
 * own (a separate site, recommended in production): on https the frame's `afbin_pages` cookie is
 * partitioned (SameSite=None; Partitioned), so it is kept either way — and the scheme and port are the public URL's
 * (`APP__PUBLIC_BASE_URL`), so development appends its port. A bare hostname: no scheme, port, path
 * or wildcard. REQUIRED to serve: a malformed value refuses any import of this module, and an unset one
 * refuses the boot (`requirePagesHost`, asked by the composition and the app server) — tooling that reads
 * this module without serving (the teaching compiler, scripts) does not need it. `npm run setup` writes `lvh.me`.
 */
export function parsePagesHost(value: string | undefined): string | null {
  try {
    return parseDnsHostname(value);
  } catch {
    throw new Error('APP__PAGES_HOST must be a bare hostname documents are served under (for example pages.example.com, or lvh.me in development), without a scheme, port, path or wildcard.');
  }
}
const PAGES_HOST = parsePagesHost(env('APP', 'PAGES_HOST'));
/** This deployment's pages host; unset refuses the boot with the setting's name. */
export function requirePagesHost(): string {
  if (!PAGES_HOST) {
    throw new Error('APP__PAGES_HOST is required: the hostname every document is served under on its own origin (for example pages.example.com, or lvh.me in development with the app at http://app.lvh.me:<port>). Run `npm run setup` to write it.');
  }
  return PAGES_HOST;
}

/**
 * Where the EXPORT browser reaches this process. Internal by default, for the
 * local browser: a screenshot of our own page has no business leaving the
 * host, and a certificate the browser
 * does not trust ends the render — measured behind a TLS reverse proxy,
 * `net::ERR_CERT_AUTHORITY_INVALID` on every export, which is the ordinary
 * self-signed / internal-CA self-host. Set it explicitly when the browser is
 * somewhere else (`BROWSER__SERVICE_URL`), where this must resolve from THAT side.
 * Blank values, as shipped in .env.example, also use the local default.
 */
export const EXPORT_INTERNAL_ORIGIN = env('EXPORT', 'INTERNAL_ORIGIN')?.trim() || THIS_PROCESS;

/**
 * The analytics `visitor` fingerprint's own secret — its OWN so rotating the
 * auth secret never silently rewrites every "views" number. Falls back to
 * AUTH_SECRET for deployments that have not set it.
 */
export const ANALYTICS_SECRET = env('ANALYTICS', 'SECRET') ?? AUTH_SECRET;

/**
 * May a document be `public` (listed on a profile)? OFF by default: `unlisted`
 * already gives "anyone with the link", so `public` only adds listing — a
 * stranger-facing feature the public deployment turns on explicitly.
 */
export const ALLOW_PUBLIC_VISIBILITY = env('ARTIFACTS', 'ALLOW_PUBLIC') === '1' || IS_DEV;

/** Anonymous user/group publishing hosts. Unset is off; this never grants account authority. */
export function parseUserPagesHost(value: string | undefined, app = PUBLIC_BASE_URL, pages: string | null = PAGES_HOST, aliases: readonly string[] = ALIAS_ORIGINS): string | null {
  let host: string | null;
  try { host = parseDnsHostname(value); } catch { throw new Error('APP__USER_PAGES_HOST must be a bare hostname without a scheme, port, path or credentials.'); }
  if (!host) return null;
  if (isIP(host)) throw new Error('APP__USER_PAGES_HOST must be a DNS hostname.');
  const own = [app, ...aliases, ...(ASSETS_ORIGIN ? [ASSETS_ORIGIN] : [])].map(origin => new URL(origin).hostname.toLowerCase().replace(/\.$/, ''));
  if (ownerHostConflicts(host, own, pages)) {
    throw new Error('APP__USER_PAGES_HOST conflicts with an app, alias, assets or pages host.');
  }
  return host;
}
export let USER_PAGES_HOST = parseUserPagesHost(env('APP', 'USER_PAGES_HOST'));

/**
 * Where Chromium runs. Set, the export renders through an HTTP client to the
 * browser service (`services/browser`, `node server` in its own container) and
 * this image needs no Playwright at all; unset — the self-host default — the
 * composition root registered a local one and it launches in this process.
 * Either way the app calls `services().browser.render(...)` and cannot tell.
 */
export let BROWSER_SERVICE_URL = env('BROWSER', 'SERVICE_URL');
/** Origin of the owning auth service for split-host human pages sessions. */
export const AUTH_SERVICE_URL = env('AUTH', 'SERVICE_URL');
/**
 * AUTH__SCHEMA: the identity module's own schema, where its base tables live (users, tokens, groups and the rest:
 * contracts `IDENTITY_OWNED_TABLES`). The app never reads them there; it names it only when it hosts identity itself.
 */
export const AUTH_SCHEMA = env('AUTH', 'SCHEMA') ?? 'auth';
/**
 * IDENTITY__SCHEMA: the identity read surface (the views named as the identity tables), which this process's
 * search_path resolves after its own schema, and every other reader reads. One per deployment sharing a database.
 */
export const IDENTITY_READ_SCHEMA = env('IDENTITY', 'SCHEMA') ?? IDENTITY_SCHEMA;
export let INTERNAL_SERVICE_SECRET = env('INTERNAL', 'SERVICE_SECRET');

/**
 * Where the SQL engine runs. Unset (the self-host default) it runs IN THIS
 * PROCESS, SQLite in a few worker threads — one throwaway database per call.
 * Set, every run travels to that service instead, which runs the same engine
 * under the same guards: what leaves this process is the SQL, the params and
 * the rows to register, never a document and never a credential.
 */
export let SQL_SERVICE_URL = env('SQL', 'SERVICE_URL');

/**
 * Where the events log is WRITTEN. Set, every `emit` travels to that service
 * (services/events, `node server` in its own container). Unset, the
 * composition root registered the in-process writer, or nothing at all — a
 * noop: no event is persisted or forwarded. The app calls
 * `services().events.emit(...)` and cannot tell which.
 */
export let EVENTS_SERVICE_URL = env('EVENTS', 'SERVICE_URL');

/**
 * The schema the events service OWNS, which this app reads with SELECT only
 * (lib/workspace-analytics). The schema comes from the environment; the table name is a
 * constant — exactly how the proxy reads the app's `tokens` table
 * (`APP__SCHEMA` + a literal). Default `events`; prod names its own.
 */
export const EVENTS_SCHEMA = env('EVENTS', 'SCHEMA') ?? 'events';

/**
 * The secret signed actor requests carry (proxy to app, browser to app): read by a composition that signs them
 * (`services/utils` signActor), never by the app's own request path.
 */
export const ACTOR_SECRET = env('CONTRACT','ACTOR_SECRET');

/**
 * THE TEST OVERRIDE for configuration: replaces the settings below, and `env()` reads, without touching the
 * process environment or the module graph, so a test file that needs a deployment shape (a public origin, a
 * service URL, an operator secret) shares its worker's graph. The settings are live bindings, so every importer
 * sees the replacement. `{ setting: undefined }` means unset. The test harness calls `resetConfigOverrides` after
 * every file; production code never calls either.
 */
const SETTING_DEFAULTS = {
  publicBaseUrl: PUBLIC_BASE_URL, assetsOrigin: ASSETS_ORIGIN, aliasOrigins: ALIAS_ORIGINS, userPagesHost: USER_PAGES_HOST, outboundIps: OUTBOUND_IPS,
  browserServiceUrl: BROWSER_SERVICE_URL, internalServiceSecret: INTERNAL_SERVICE_SECRET, sqlServiceUrl: SQL_SERVICE_URL, eventsServiceUrl: EVENTS_SERVICE_URL,
  testDomain: TEST_DOMAIN, trustedProxyHops: TRUSTED_PROXY_HOPS,
};
type ConfigOverrides = { [K in keyof typeof SETTING_DEFAULTS]?: (typeof SETTING_DEFAULTS)[K] };
export function overrideConfig(settings: ConfigOverrides, environment: Record<string, string | undefined> = {}): void {
  if ('publicBaseUrl' in settings) PUBLIC_BASE_URL = settings.publicBaseUrl!;
  if ('assetsOrigin' in settings) ASSETS_ORIGIN = settings.assetsOrigin!;
  if ('aliasOrigins' in settings) ALIAS_ORIGINS = settings.aliasOrigins!;
  if ('userPagesHost' in settings) USER_PAGES_HOST = settings.userPagesHost!;
  if ('outboundIps' in settings) OUTBOUND_IPS = settings.outboundIps!;
  if ('browserServiceUrl' in settings) BROWSER_SERVICE_URL = settings.browserServiceUrl;
  if ('internalServiceSecret' in settings) INTERNAL_SERVICE_SECRET = settings.internalServiceSecret;
  if ('sqlServiceUrl' in settings) SQL_SERVICE_URL = settings.sqlServiceUrl;
  if ('eventsServiceUrl' in settings) EVENTS_SERVICE_URL = settings.eventsServiceUrl;
  if ('testDomain' in settings) TEST_DOMAIN = settings.testDomain;
  if ('trustedProxyHops' in settings) TRUSTED_PROXY_HOPS = settings.trustedProxyHops!;
  for (const [key, value] of Object.entries(environment)) envOverrides.set(key, value);
}
/** Module-level test overrides elsewhere (quota caps, fetch policies) register their reset here, so the reset that ends
 * every test file clears them too: the api project shares one module graph per worker, and an override one file
 * leaves set would otherwise hold for whichever file runs next on that worker. */
const testOverrideResets = new Set<() => void>();
export function registerTestOverride(reset: () => void): void { testOverrideResets.add(reset); }
export function resetConfigOverrides(): void {
  for (const reset of testOverrideResets) reset();
  PUBLIC_BASE_URL = SETTING_DEFAULTS.publicBaseUrl; ASSETS_ORIGIN = SETTING_DEFAULTS.assetsOrigin; ALIAS_ORIGINS = SETTING_DEFAULTS.aliasOrigins;
  USER_PAGES_HOST = SETTING_DEFAULTS.userPagesHost; OUTBOUND_IPS = SETTING_DEFAULTS.outboundIps; BROWSER_SERVICE_URL = SETTING_DEFAULTS.browserServiceUrl;
  INTERNAL_SERVICE_SECRET = SETTING_DEFAULTS.internalServiceSecret; SQL_SERVICE_URL = SETTING_DEFAULTS.sqlServiceUrl; EVENTS_SERVICE_URL = SETTING_DEFAULTS.eventsServiceUrl;
  TEST_DOMAIN = SETTING_DEFAULTS.testDomain; TRUSTED_PROXY_HOPS = SETTING_DEFAULTS.trustedProxyHops;
  envOverrides.clear();
}

/** Public, operator-configured sign-in destination for both the default login page and custom shells. */
export function loginLink(): { url: string; label: string } | undefined {
  const raw = env('LOGIN', 'SSO_URL')?.trim();
  const label = env('LOGIN', 'SSO_LABEL')?.trim() || 'Sign in with company';
  if (!raw) return undefined;
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (!url || (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalDevelopmentHost(url.hostname))) ||
      url.username || url.password || raw.includes('#') || /[\u0000-\u001f\u007f\\]/u.test(raw)) {
    throw new Error('LOGIN__SSO_URL requires an absolute HTTPS URL (HTTP on local development hosts) without credentials or a fragment.');
  }
  if (/[\u0000-\u001f\u007f]/u.test(label)) throw new Error('LOGIN__SSO_LABEL must be a single line.');
  return { url: url.href, label };
}

/** Explicit company bootstrap identity; changes never replace the persisted owner. */
export function deploymentConfig():{mode:'public'|'company';ownerEmail:string|undefined} {
 const mode=env('APP','DEPLOYMENT_MODE')??'public';
 if(mode!=='public'&&mode!=='company')throw new Error('APP__DEPLOYMENT_MODE must be public or company.');
 const ownerEmail=env('APP','DEPLOYMENT_OWNER_EMAIL')?.trim().toLowerCase();
 if(mode==='company'&&(!ownerEmail||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail)))throw new Error('Company deployment requires APP__DEPLOYMENT_OWNER_EMAIL.');
 return {mode,ownerEmail};
}

/**
 * IDENTITY__SERVICE_AUDIENCES (contracts `parseServiceAudiences`): the services that accept this installation's
 * identity tokens. An identity-side setting the app also reads, for the identity store it may host, the views' row
 * (./identity-host) and the token mint's audience check; empty by default. Read at each use, so a test's
 * `overrideConfig` applies; a malformed value refuses the boot (lib/deployment `validateDeploymentConfiguration`).
 */
env('IDENTITY', 'SERVICE_AUDIENCES');
export const serviceAudiences = (): readonly ServiceAudience[] => parseServiceAudiences(env('IDENTITY', 'SERVICE_AUDIENCES'));

/**
/**
 * DATASETS__DEFAULT_CONNECTION: the install's default connection, one connector configuration JSON object
 * (contracts `CONNECTORS`; `{"connector":"postgres","host":…,"password":…}`), secrets included. Every signed-in person
 * may query it read-only from a page (`<link rel="af-dataset" href="default:">`) or an agent. Unset, the default: none.
 * Checked at boot (lib/connections `validateDefaultConnection`): a bad value stops the start naming this setting and
 * never echoing the value. Read at each use, so a test's `overrideConfig` environment applies.
 */
env('DATASETS', 'DEFAULT_CONNECTION');
export const defaultConnectionSetting = (): string | null => env('DATASETS', 'DEFAULT_CONNECTION')?.trim() || null;
// Only these default-connection routes accept a database/group startup namespace.
export function groupScopedConnections(): ReadonlySet<string> {
  const value = env('DATASETS', 'GROUP_SCOPED_CONNECTIONS')?.trim();
  const names = value ? value.split(',').map(name => name.trim()) : [];
  if (names.some(name => name !== '@default' && !/^[a-z][a-z0-9_-]{0,31}$/.test(name)))
    throw new Error('DATASETS__GROUP_SCOPED_CONNECTIONS expects comma-separated connection aliases or @default');
  return new Set(names);
}
/**
 * DATASETS__ALLOW_PRIVATE_NETWORK: `1` lets connections reach loopback and private addresses and turn TLS off
 * (`"tls":"disable"`), for development or a database on the install's own network. `0` (unset, the default): public
 * addresses over verified TLS only. Link-local and cloud metadata addresses are refused either way. Any other value
 * refuses the boot.
 */
env('DATASETS', 'ALLOW_PRIVATE_NETWORK');
export function datasetsAllowPrivateNetwork(): boolean {
  const value = env('DATASETS', 'ALLOW_PRIVATE_NETWORK')?.trim() || '0';
  if (value !== '0' && value !== '1') throw new Error('DATASETS__ALLOW_PRIVATE_NETWORK must be 0 (the default) or 1.');
  return value === '1';
}

/**
 * DATASETS__OWN_CONNECTIONS: `on` (unset, the default) lets a dataset carry its own database connection (a live
 * dataset, lib/live-datasets); `off` leaves the default connection (DATASETS__DEFAULT_CONNECTION) as the only way to
 * live data: creating, changing, testing, listing the tables of and querying a dataset with its own connection are
 * refused (`own_connections_off`), and the datasets that have one are kept as they are, answering that refusal until
 * it is on again. Read at each use, so a test's `overrideConfig` environment applies. Any other value refuses the boot.
 */
env('DATASETS', 'OWN_CONNECTIONS');
export function datasetsOwnConnections(): boolean {
  const value = env('DATASETS', 'OWN_CONNECTIONS')?.trim() || 'on';
  if (value !== 'on' && value !== 'off') throw new Error('DATASETS__OWN_CONNECTIONS must be on (the default) or off.');
  return value === 'on';
}

/**
 * DATASETS__LIVE_REFRESH_SECONDS: how old a kept live read (lib/query-results) may be before the next read of it starts
 * one background refresh. The kept answer is served at once however old; this only says when to read it again.
 * Whole seconds, 1 to 86400; unset, the default: 3600. Read at each use, so a test's `overrideConfig` applies; any
 * other value refuses the boot (lib/deployment `validateDeploymentConfiguration`).
 */
env('DATASETS', 'LIVE_REFRESH_SECONDS');
export function liveRefreshSeconds(): number {
  const value = env('DATASETS', 'LIVE_REFRESH_SECONDS')?.trim() || '3600';
  const seconds = Number(value);
  if (!/^\d+$/.test(value) || seconds < 1 || seconds > 86400) throw new Error('DATASETS__LIVE_REFRESH_SECONDS must be whole seconds from 1 to 86400 (default 3600).');
  return seconds;
}

/**
 * APP__SHELL_FILE: the path of one HTML file this process can read, served in place of the app's own screens
 * (server/custom-shell says which addresses, and what stays the app's), with the scripts and styles beside it that it
 * names as `/af/shell/<name>`. Unset, the default: the app's screens.
 */
env('APP', 'SHELL_FILE');
export const shellFile = (): string | null => env('APP', 'SHELL_FILE')?.trim() || null;

/**
 * SKILLS__EXTRA_DIR: a directory this process can read whose files the author skill this origin serves
 * (`/skills/artifactbin.zip`) carries under `extras/`, beside, never in place of, the product's own files
 * (lib/skills/extras says which files, and the limits). Off by default. They are the operator's content, shipped to
 * agents as instructions and code, and public: never put a secret there. An `intro.md` there also opens `/llms.txt`
 * (the deployment's introduction, lib/skills/extras). Read at boot, where an invalid directory refuses the boot, then
 * followed without a restart: a change serves at the next request; an invalid state keeps the last valid files.
 */
env('SKILLS', 'EXTRA_DIR');
export const skillExtrasDir = (): string | null => env('SKILLS', 'EXTRA_DIR')?.trim() || null;

/**
 * APP__DESIGN_SYSTEM_DIR: a directory this process can read holding one design system of the operator's own
 * (`system.json` and the .woff2 files it names; lib/html-systems installation.server says the format and its checks),
 * served like a built-in, and this server's default unless APP__DEFAULT_DESIGN_SYSTEM names another. Read once at boot;
 * invalid: no boot. Unset, the default: the built-in systems only, unchanged.
 */
env('APP', 'DESIGN_SYSTEM_DIR');
export const designSystemDir = (): string | null => env('APP', 'DESIGN_SYSTEM_DIR')?.trim() || null;

/**
 * APP__DEFAULT_DESIGN_SYSTEM: the name of this server's default design system, a built-in's or the installation
 * system's (APP__DESIGN_SYSTEM_DIR) slug. Unset: the installation system when there is one, else no default (as
 * before). Checked at boot (lib/html-systems installation.server); a name this server does not serve: no boot.
 */
env('APP', 'DEFAULT_DESIGN_SYSTEM');
export const defaultDesignSystemName = (): string | null => env('APP', 'DEFAULT_DESIGN_SYSTEM')?.trim() || null;

/**
 * TRUST__GROUP_APPROVALS: `on` (unset, the default) lets a group's admins approve, for every member of the group and
 * its subgroups, the exact addresses a page may call or load data from (lib/trust/group-trust); `off` offers no such
 * choice, refuses the group addresses API (`group_approvals_disabled`) and ignores the stored approvals, which are kept.
 * Read at each use, so a test's `overrideConfig` environment applies. Any other value refuses the boot.
 */
env('TRUST', 'GROUP_APPROVALS');
export function groupTrustApprovalsEnabled(): boolean {
  const value = env('TRUST', 'GROUP_APPROVALS')?.trim() || 'on';
  if (value !== 'on' && value !== 'off') throw new Error('TRUST__GROUP_APPROVALS must be on (the default) or off.');
  return value === 'on';
}

/**
 * TRUSTED EMBEDDERS: `EMBED__TRUSTED_ORIGINS`, comma-separated origins (https, or http on a local development host)
 * that may frame a document's address, the `/a/<id>` app page and the document it frames on its own origin, and,
 * with a custom shell, a shell screen's `?embed=1` view (server/app-policy `appPagePolicyAt`); nothing else of the app. `?embed=1` on that address is the EMBEDDED view, which only these origins may frame (no
 * one when the list is empty). Empty by default: app pages and documents are framed by the app alone. A malformed
 * entry refuses the boot. Read at each use, so a test's `overrideConfig` environment applies.
 */
env('EMBED', 'TRUSTED_ORIGINS');
export function embedTrustedOrigins(): string[] {
  const text = env('EMBED', 'TRUSTED_ORIGINS')?.trim();
  if (!text) return [];
  return text.split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    let url: URL | undefined;
    try { url = new URL(entry); } catch { url = undefined; }
    const ok = url && url.origin === entry.replace(/\/+$/, '') && (url.protocol === 'https:' || (url.protocol === 'http:' && isLocalDevelopmentHost(url.hostname)));
    if (!ok) throw new Error('EMBED__TRUSTED_ORIGINS must be comma-separated origins: https, or http on a local development host.');
    return url!.origin;
  });
}

