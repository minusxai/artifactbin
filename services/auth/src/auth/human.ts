/**
 * HUMAN LOGIN — Better Auth, core plus the two first-party plugins that ARE
 * the login surface (`emailOTP`, `genericOAuth`), Google as a core social
 * provider. Nothing else is installed: not `apiKey`, not `mcp`/`oidcProvider`,
 * not `admin` (no impersonation, ever). Every option below is load-bearing:
 *
 *  - sessions DB-backed with the cookie cache OFF — deleting the row is
 *    immediate revocation (spike D);
 *  - `generateId` emits our `usr_<base36>`, and migrated rows keep theirs
 *    (spike G); every artifact, share and token keys on those ids;
 *  - account linking on VERIFIED email only, and the OTP provider trusted —
 *    an OTP user who later clicks the IdP lands on the SAME usr_;
 *  - `changeEmail` enabled — the new address is verified before it counts;
 *  - passwords disabled (sidesteps CVE-2026-67327 outright), and with them every route that mails or takes a code
 *    for anything but signing in (`MAIL_PATHS_OFF`): only the sign-in code and a confirmed email change mail anyone;
 *  - `genericOAuth` given EXPLICIT endpoints where possible: discovery is
 *    fetched at init and an unreachable IdP aborts boot — loudly, by design.
 *
 * Tables live in the `auth` schema (spike I), created here at boot the same
 * additive way the rest of the schema is. The OPTIONS are built by the PURE
 * `humanAuthOptions` below — the renderer (scripts/render-schema.mjs) and
 * this runtime share ONE object instead of the renderer holding a copy.
 */
import { betterAuth } from 'better-auth';
import { createAuthEndpoint, createAuthMiddleware } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { getSchema } from 'better-auth/db';
import { getMigrations } from 'better-auth/db/migration';
import { isTestDomainEmail, type TestDomainSignIn } from '@artifactbin/contracts/test-domain';
import type { EventsService } from '@artifactbin/contracts/events';
import type { Queryable } from '@artifactbin/contracts/db';
import { emailOTP, genericOAuth } from 'better-auth/plugins';
import { Kysely, PostgresDialect, type KyselyPlugin } from 'kysely';
import { createHmac, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { say } from '../events';
import { bindEmailVerificationLink, EMAIL_LINK_TTL_SECONDS, emailVerificationOwner } from './email-verification-owner';
import { pgliteDialect } from './pglite';
import { assertHumanAccountSchema } from './account-migration';

export interface OutgoingMail { to: string; kind: 'otp' | 'verify-email' | 'change-email' | 'other'; subject: string; text: string; html?:string; idempotencyKey?:string; otp?: string; url?: string }
export interface Mailer { send(mail: OutgoingMail): Promise<void> }

export interface OidcProvider {
  providerId: string;
  clientId: string;
  clientSecret: string;
  /** Explicit endpoints (preferred: no fetch at boot) … */
  authorizationUrl?: string;
  tokenUrl?: string;
  userInfoUrl?: string;
  /** … or discovery, which is fetched at init and FAILS BOOT if unreachable. */
  discoveryUrl?: string;
  scopes?: string[];
  /** Map the provider's user info to what linking needs. Defaults to the OIDC standard claims. */
  userInfo?: (accessToken: string) => Promise<{ id: string; email: string; emailVerified: boolean; name?: string }>;
}

export interface HumanAuthOptions {
  /**
   * The schema identity's tables live in (default `auth`). A deployment that
   * shares a database between products gives each one its own; the name must
   * be a plain identifier, since it cannot be parameterised.
   */
  schema?: string;
  secret: string;
  baseURL: string;
  mail: Mailer;
  /** One PGLite (co-hosted dev/self-host) OR a pg pool (production). */
  pglite?: unknown;
  pool?: Pool;
  google?: { clientId: string; clientSecret: string };
  oidc?: OidcProvider;
  /** Cookies carry Secure (production). */
  secure?: boolean;
  /**
   * Where the identity moments are SAID (services/events): a user row created (`user.signed_up`), a session
   * created (`user.login_verified`), an OAuth account linked (`user.oauth_linked`) — Better Auth's database
   * hooks, the only seam those moments cross. Absent = nothing is said. Never awaited on the login's path.
   */
  events?: EventsService;
  /**
   * Disposable accounts (config `testDomainSignInOf`): a `sign-in` code for an address at exactly this
   * domain IS `code`, and no mail of any kind is sent to that domain. Absent = off.
   */
  testDomain?: TestDomainSignIn;
}

/**
 * THE TEST-DOMAIN CODE, through Better Auth's own seams rather than a second login route:
 * `generateOTP` hands out the fixed code for a matching sign-in, the mailer drops that domain's mail,
 * and Better Auth verifies as it does every code — single use, its attempt cap, and its
 * `constantTimeEqual` over the value `storeOTP.decrypt` returns. The stored row holds a keyed marker,
 * never the code; ordinary codes are stored exactly as before (plain), so `resendStrategy: 'reuse'`
 * keeps working. The marker is an HMAC under the auth secret, so a row left behind after the feature
 * is turned off cannot be replayed by sending the marker as a code.
 */
function testDomainSeams(testDomain: TestDomainSignIn | undefined, secret: string) {
  if (!testDomain) return { matches: (_email: string) => false, plugin: {} };
  const marker = 'test-domain.' + createHmac('sha256', secret).update(testDomain.code).digest('base64url');
  const matches = (email: string) => isTestDomainEmail(email, testDomain.domain);
  return {
    matches,
    plugin: {
      generateOTP: ({ email, type }: { email: string; type: string }) => (type === 'sign-in' && matches(email) ? testDomain.code : undefined),
      storeOTP: {
        encrypt: async (otp: string) => (otp === testDomain.code ? marker : otp),
        decrypt: async (stored: string) => (stored === marker ? testDomain.code : stored),
      },
    },
  };
}

/** A plain lowercase identifier — it goes into SQL unparameterised. */
const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

/**
 * The account columns the hooks and token identity lookup read out of Better Auth's own `user` table.
 * The handle they get is `Kysely<Record<string, unknown>>` — schema-qualified
 * by the caller and deliberately untyped about the tables Better Auth owns —
 * so the read names exactly what it needs and nothing more.
 */
type IdentityTables = { user: { id: string; email: string; emailVerified: boolean } };

/** The address on a user row, through the SAME handle Better Auth writes with (so it is the same schema, always). */
const emailOf = async (db: Kysely<Record<string, unknown>>, userId: string): Promise<string | undefined> => {
  const row = await (db as unknown as Kysely<IdentityTables>)
    .selectFrom('user').select('email').where('id', '=', userId).executeTakeFirst();
  return row?.email;
};

export interface HumanAuth {
  /** Better Auth's HTTP handler: mount at /api/auth/*. */
  handler: (request: Request) => Promise<Response>;
  sessions: { live(sessionId:string,userId:string):Promise<boolean>; identity?(userId:string): Promise<{userId:string;email:string;emailVerified:boolean}|null>; resolve(request: Request): Promise<{ sessionId:string; userId: string; email: string; emailVerified: boolean; setCookies?: string[] } | null>;
    /** A new browser session for an account the caller has already admitted (trusted-issuer sign-in): its Set-Cookie values. */
    start(userId: string): Promise<string[]> };
  /** The instance, for identity routes (sign-out on revoke, …). */
  api: ReturnType<typeof betterAuth>['api'];
}

/**
 * Better Auth routes that mail someone or take a code for anything but signing in: the OTP password reset, code
 * checking, OTP email change and the anonymous resend of a verification link. Nothing here uses them; each answers 404
 * over HTTP (server-side `auth.api` calls are unaffected). `/change-email` and `/verify-email` stay: they are how an
 * address changes, confirmed at the current one first.
 */
const MAIL_PATHS_OFF = ['/email-otp/request-password-reset', '/forget-password/email-otp', '/email-otp/reset-password', '/email-otp/check-verification-otp', '/email-otp/request-email-change', '/email-otp/change-email', '/send-verification-email'];

const usrId = () => 'usr_' + BigInt('0x' + randomBytes(12).toString('hex')).toString(36);
const anyId = (model: string) => `${model.slice(0, 3)}_` + BigInt('0x' + randomBytes(12).toString('hex')).toString(36);

/**
 * THE SERVER-ONLY SESSION DOOR: a session for an account an in-process caller has already established and admitted
 * (the trusted-issuer sign-in, ../identity/trusted-issuers). `serverOnly` keeps it off Better Auth's router, so no
 * request reaches it; it creates the session row through Better Auth's own adapter (its `session.create` hooks run as
 * for every sign-in) and sets the usual session cookie, read back by the caller from the returned headers.
 */
const trustedSessionPlugin = {
  id: 'trusted-session',
  endpoints: {
    trustedSession: createAuthEndpoint.serverOnly({ method: 'POST' }, async (ctx) => {
      const userId = (ctx.body as { userId?: unknown } | undefined)?.userId;
      if (typeof userId !== 'string' || !userId) throw new Error('trusted session: no user');
      const user = await ctx.context.internalAdapter.findUserById(userId);
      if (!user) throw new Error('trusted session: unknown user');
      // An ordinary remembered session, as any other sign-in: seven days, rolled forward while in use. A person who
      // opens this host directly after an issuer's sign-in has no parent page to sign them in again.
      const session = await ctx.context.internalAdapter.createSession(userId);
      await setSessionCookie(ctx, { session, user });
      return ctx.json({ ok: true });
    }),
  },
};

/** The Better Auth options type, named so the renderer and the runtime can share the function's shape. */
export type BetterAuthOptions = Parameters<typeof betterAuth>[0];

/**
 * THE OPTIONS, AND NOTHING ELSE — PURE. No schema is opened, no migration
 * runs, no discovery is fetched: the renderer builds these exactly as the
 * runtime does, over a Kysely handle the CALLER schema-qualifies
 * (`.withSchema(AUTH__SCHEMA)` — that is where the qualification comes from,
 * `compileMigrations` emits `create table "auth"."user"` only when the handle
 * carries it). Every side effect lives in createHumanAuth.
 */
export function humanAuthOptions(opts: HumanAuthOptions, db: Kysely<Record<string, unknown>>): BetterAuthOptions {
  const createdUsers = new WeakMap<Request, string>();
  const testDomain = testDomainSeams(opts.testDomain, opts.secret);
  // Test-domain addresses have no inbox: nothing is mailed to them, a login code included.
  const mail: Mailer = { send: async (message) => { if (!testDomain.matches(message.to)) await opts.mail.send(message); } };
  const trusted = ['email-otp', ...(opts.google ? ['google'] : []), ...(opts.oidc ? [opts.oidc.providerId] : [])];
  return {
    baseURL: opts.baseURL,
    secret: opts.secret,
    database: { db, type: 'postgres' },
    emailAndPassword: { enabled: false },
    disabledPaths: MAIL_PATHS_OFF,
    // Identity itself has no request limiter. OTP attempt caps remain part of code verification.
    rateLimit: { enabled: false },
    session: { cookieCache: { enabled: false } },
    hooks: { after: createAuthMiddleware(async ctx => {
      if (ctx.path !== '/sign-in/email-otp' || !ctx.context.newSession) return;
      return ctx.json({ ...ctx.context.returned as Record<string, unknown>,
        account_created_this_login: !!ctx.request && createdUsers.get(ctx.request) === ctx.context.newSession.user.id });
    }) },
    /*
     * THE IDENTITY MOMENTS, said where the ROWS land rather than where the
     * routes are — Better Auth owns half a dozen ways in (a code, Google, any
     * OIDC, a link from an existing account) and they all end in these three
     * inserts. A hook that watched routes would miss whichever one was added
     * next.
     *
     * Every hook is fire-and-forget (`void say`, which never rejects) and
     * NEVER throws into Better Auth: a log that is down may not cost anyone
     * their login. The one thing awaited is the address read for
     * `login_verified`, a primary-key select on the row that was just written.
     *
     * MEASURED (Better Auth 1.7, this file's own options): an email-OTP
     * sign-in writes NO `account` row at all — the account table only ever
     * gets a row from an OAuth provider — and `emailAndPassword` is disabled,
     * so a `credential` account cannot exist either. `account.create` is
     * therefore an OAuth link and nothing else; there is no non-OAuth
     * providerId here to exclude.
     */
    databaseHooks: {
      user: {
        create: {
          after: async (user, context) => {
            if (context?.request) createdUsers.set(context.request, user.id);
            void say(opts.events, { kind: 'user', id: user.id }, 'signed_up', { kind: 'user', id: user.id }, { email: user.email });
          },
        },
      },
      session: {
        create: {
          after: async (session: { userId: string }) => {
            try {
              const email = await emailOf(db, session.userId);
              if (email === undefined) return;
              void say(opts.events, { kind: 'user', id: session.userId }, 'login_verified', { kind: 'user', id: session.userId }, { email });
            } catch (error) {
              console.error('[events] login_verified failed:', error);
            }
          },
        },
      },
      account: {
        create: {
          after: async (account: { userId: string; providerId: string }) => {
            void say(opts.events, { kind: 'user', id: account.userId }, 'oauth_linked', { kind: 'user', id: account.userId }, { provider: account.providerId });
          },
        },
      },
    },
    advanced: {
      // The client's address as the proxy in front of us reports it.
      ipAddress: { ipAddressHeaders: ['x-forwarded-for'] },
      database: { generateId: ({ model }) => (model === 'user' ? usrId() : anyId(model)) },
      // `__Host-` instead of Better Auth's own `__Secure-`: the browser then refuses any version of these cookies
      // that carries a Domain, so no other host under the same site can plant or shadow the session.
      useSecureCookies: false,
      ...(opts.secure ? { cookiePrefix: '__Host-better-auth', defaultCookieAttributes: { secure: true } } : {}),
    },
    account: { accountLinking: { enabled: true, trustedProviders: trusted } },
    user: {
      changeEmail: {
        enabled: true,
        // The CURRENT address confirms the change; only then does Better Auth mail the new address its verification link.
        sendChangeEmailConfirmation: async ({ user, newEmail, url }: { user: { id: string; email: string }; newEmail: string; url: string }) => {
          url = await bindEmailVerificationLink(url, user.id, opts.secret);
          await mail.send({ to: user.email, kind: 'change-email', subject: 'Confirm your email change', text: `Confirm changing your email to ${newEmail}: ${url}`, url });
        },
      },
    },
    emailVerification: {
      expiresIn: EMAIL_LINK_TTL_SECONDS,
      sendVerificationEmail: async ({ user, url }: { user: { id: string; email: string }; url: string }) => {
        url = await bindEmailVerificationLink(url, user.id, opts.secret);
        await mail.send({ to: user.email, kind: 'verify-email', subject: 'Verify your email', text: url, url });
      },
    },
    ...(opts.google ? { socialProviders: { google: { clientId: opts.google.clientId, clientSecret: opts.google.clientSecret } } } : {}),
    plugins: [
      trustedSessionPlugin,
      emailOTP({
        otpLength: 6,
        expiresIn: 600,
        allowedAttempts: 5,
        // A resend inside the code's lifetime re-sends the same code: the one already in the mail app stays valid.
        resendStrategy: 'reuse',
        ...testDomain.plugin,
        // Only a sign-in code is ever mailed: a code of any other type answers as sent and goes nowhere.
        sendVerificationOTP: async ({ email, otp, type }) => {
          if (type !== 'sign-in') return;
          await mail.send({ to: email, kind: 'otp', subject: 'Your login code', text: `Your code is ${otp}`, otp: `${otp}`, url: type });
        },
      }),
      ...(opts.oidc ? [genericOAuth({ config: [{
        providerId: opts.oidc.providerId,
        clientId: opts.oidc.clientId,
        clientSecret: opts.oidc.clientSecret,
        ...(opts.oidc.discoveryUrl ? { discoveryUrl: opts.oidc.discoveryUrl } : {}),
        ...(opts.oidc.authorizationUrl ? { authorizationUrl: opts.oidc.authorizationUrl } : {}),
        ...(opts.oidc.tokenUrl ? { tokenUrl: opts.oidc.tokenUrl } : {}),
        ...(opts.oidc.userInfoUrl ? { userInfoUrl: opts.oidc.userInfoUrl } : {}),
        scopes: opts.oidc.scopes ?? ['openid', 'email', 'profile'],
        ...(opts.oidc.userInfo ? {
          getUserInfo: async (tokens: { accessToken?: string }) => {
            const info = await opts.oidc!.userInfo!(tokens.accessToken ?? '');
            // An UNVERIFIED email may not link and may not create: refuse it here, before Better Auth sees a user.
            if (!info.emailVerified) throw new Error('unverified email: refused');
            return { id: info.id, email: info.email, emailVerified: true, name: info.name ?? info.email, image: null, createdAt: new Date(), updatedAt: new Date() };
          },
        } : {}),
      } as never] })] : []),
    ],
  };
}

/** The driver a human-auth boot is handed: one PGLite or one pg pool, and the schema identity lives in. */
type HumanDriver = Pick<HumanAuthOptions, 'pglite' | 'pool' | 'schema'>;

/**
 * Better Auth's tables without a login surface. Bearer admission reads the account's identity from
 * `<schema>."user"` in its one statement, so the app-only composition creates the same tables a full boot
 * does. The options are the schema renderer's (scripts/render-schema.mjs): the tables depend on neither the
 * secret, the origin nor the mailer.
 */
export async function ensureHumanAuthSchema(opts: HumanDriver): Promise<void> {
  const store = await openHumanStore(opts);
  await store.ensureTables(humanAuthOptions({ secret: 'schema-only-secret-schema-only-secret', baseURL: 'http://schema.invalid', mail: { send: async () => {} } }, store.db));
}

export async function createHumanAuth(opts: HumanAuthOptions): Promise<HumanAuth> {
  const { schema, db, queryable, ensureTables, dateColumns } = await openHumanStore(opts);

  /*
   * THE OPTIONS, from the ONE pure builder — the same object the schema
   * renderer builds, over the same schema-qualified handle (that handle is
   * where `compileMigrations` gets its `auth.` prefixes).
   */
  const options = humanAuthOptions(opts, db);
  dateColumns(getSchema(options));
  await ensureTables(options);
  const verification = emailVerificationOwner(queryable, schema, opts.secret);
  const database = await verification.database(options);
  const auth = betterAuth({...options,database: () => database,hooks:{
    ...options.hooks,
    before:createAuthMiddleware(async ctx => {
      if (ctx.path === '/verify-email') await verification.bind(ctx.query?.token);
    }),
  }});

  return {
    handler: (request) => verification.handle(() => auth.handler(request)),
    api: auth.api,
    sessions: {
      async live(sessionId,userId){
        return (await queryable.query(`SELECT 1 FROM ${schema}.session WHERE id=$1 AND "userId"=$2 AND "expiresAt">now()`,[sessionId,userId])).rows.length===1;
      },
      async identity(userId) {
        const row = await (db as unknown as Kysely<IdentityTables>).selectFrom('user')
          .select(['id', 'email', 'emailVerified']).where('id', '=', userId).executeTakeFirst();
        return row ? {userId: row.id, email: row.email, emailVerified: row.emailVerified === true} : null;
      },
      async resolve(request) {
        // Errors propagate: only "no session" is anonymous. returnHeaders carries the rolled-forward cookie.
        const {headers, response: s} = await auth.api.getSession({ headers: request.headers, returnHeaders: true });
        if (!s?.user?.id) return null;
        const setCookies = headers.getSetCookie();
        return { sessionId:s.session.id, userId: s.user.id, email: s.user.email, emailVerified: !!s.user.emailVerified, ...(setCookies.length ? { setCookies } : {}) };
      },
      async start(userId) {
        const api = auth.api as unknown as { trustedSession(input: { body: { userId: string }; returnHeaders: true }): Promise<{ headers: Headers }> };
        return (await api.trustedSession({ body: { userId }, returnHeaders: true })).headers.getSetCookie();
      },
    },
  };
}

/**
 * BETTER AUTH'S DATES AS DATES. The app reads every TIMESTAMP/TIMESTAMPTZ as an ISO string, on whichever driver
 * (services/app/lib/platform/db.ts), and hands Better Auth that same driver. Better Auth's Postgres adapter takes the
 * driver's Dates as they come and compares `expiresAt < new Date()`: with a string that is never true, so an expired
 * session was never refused and none was ever renewed. Its handle therefore turns its own date columns (by Better
 * Auth's schema, joined ones `_joined_<model>_<column>` included) back into Dates, whatever the driver returns.
 */
function asDates(): { plugin: KyselyPlugin; columns: (schema: ReturnType<typeof getSchema>) => void } {
  const names = new Set<string>();
  const isDate = (key: string) => names.has(key) || names.has(key.replace(/^_joined_[^_]+_/, ''));
  return {
    columns(schema) {
      for (const table of Object.values(schema)) for (const [name, field] of Object.entries(table.fields)) if (field.type === 'date') names.add(name);
    },
    plugin: {
      transformQuery: (args) => args.node,
      transformResult: async ({ result }) => ({ ...result, rows: result.rows.map((row) => {
        if (!row || typeof row !== 'object') return row;
        const out: Record<string, unknown> = { ...row };
        for (const [key, value] of Object.entries(out)) if (typeof value === 'string' && isDate(key)) out[key] = new Date(value);
        return out;
      }) }),
    },
  };
}

/** The schema (created when absent) and the handles a boot needs over the one driver it was handed. */
async function openHumanStore(opts: HumanDriver) {
  if (!opts.pglite && !opts.pool) throw new Error('createHumanAuth: a PGLite instance or a pg pool is required');
  const dialect = opts.pglite
    ? pgliteDialect(opts.pglite as Parameters<typeof pgliteDialect>[0])
    : new PostgresDialect({ pool: opts.pool! });
  /*
   * WHERE identity lives. `auth` by default; a deployment that shares one
   * database between products (one schema each) names its own, and the name
   * is admitted as a plain identifier or refused — it is interpolated into
   * `CREATE SCHEMA` and into the introspection below, which cannot take a
   * parameter, the same rule the relay's LISTEN channels are held to.
   */
  const schema = opts.schema ?? 'auth';
  if (!SCHEMA_RE.test(schema)) throw new Error(`createHumanAuth: schema ${JSON.stringify(schema)} is not a plain identifier`);
  const create = `CREATE SCHEMA IF NOT EXISTS ${schema}`;
  const schemaProbe = `SELECT 1 AS one FROM pg_namespace WHERE nspname = '${schema}'`;
  const raw = new Kysely<Record<string, unknown>>({ dialect });
  const run = async (sql: string): Promise<{ rows: unknown[] }> => {
    try {
      return await raw.executeQuery({ sql, parameters: [], query: { kind: 'RawNode', sqlFragments: [sql], parameters: [] } } as never) as { rows: unknown[] };
    } catch {
      // some dialects reject the raw-node shape; fall back to the driver directly
      if (opts.pglite) return (await (opts.pglite as { query(sql: string): Promise<{ rows: unknown[] }> }).query(sql));
      return await opts.pool!.query(sql) as unknown as { rows: unknown[] };
    }
  };
  /*
   * ASK BEFORE CREATING. `CREATE SCHEMA IF NOT EXISTS` still needs CREATE on
   * the DATABASE, which a deployment that gives identity its own least-privileged
   * role has no reason to grant: the schema was made for it, and it owns it.
   * Issuing the statement anyway is "permission denied for database" at boot,
   * on a database where the schema is already there and correct.
   */
  const already = await run(schemaProbe).catch(() => ({ rows: [] as unknown[] }));
  // The schema exists before Better Auth's migrations run inside it.
  if (already.rows.length === 0) await run(create);
  const dates = asDates();
  const db = raw.withPlugin(dates.plugin).withSchema(schema);

  /** The handle our own reads need: a parameterised query, whichever driver we were handed. */
  const queryable: Queryable = {
    query: async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => {
      if (opts.pglite) return (await (opts.pglite as { query(sql: string, params?: unknown[]): Promise<{ rows: T[] }> }).query(sql, params)) as { rows: T[] };
      return (await opts.pool!.query(sql, params)) as unknown as { rows: T[] };
    },
  };
  return {
    schema, db, queryable, dateColumns: dates.columns,
    // Better Auth's migration introspects WITHOUT the schema qualifier, so on a
    // second boot against an existing `auth.*` it would try to create the tables
    // again and fail. Every boot after the first therefore skips it by asking
    // information_schema — the same additive, idempotent stance as lib/schema.
    async ensureTables(options: BetterAuthOptions): Promise<void> {
      const exists = (await queryable.query('SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = \'user\'', [schema])).rows.length > 0;
      if (exists) await assertHumanAccountSchema(raw, schema);
      else await (await getMigrations(options)).runMigrations();
    },
  };
}

