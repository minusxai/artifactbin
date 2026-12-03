/**
 * Better Auth addresses email-change links to an email, and updates by that address.
 * Trusted sign-in can rebind it to a different ID. Pin both the lookup and the update
 * to the same owner, and expire links issued before a rebind.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { signJWT, verifyJWT } from 'better-auth/crypto';
import { getAdapter } from 'better-auth/db/adapter';
import { hashToken } from '@artifactbin/utils';
import type { Queryable } from '@artifactbin/contracts/db';
import type { BetterAuthOptions } from './human';

export const EMAIL_LINK_TTL_SECONDS = 3600;

export async function bindEmailVerificationLink(url: string, userId: string, secret: string): Promise<string> {
  const link = new URL(url);
  const claims = await verifyJWT<Record<string, unknown>>(link.searchParams.get('token') ?? '', secret);
  if (!claims || typeof claims.exp !== 'number') throw new Error('Invalid generated email verification link');
  link.searchParams.set('token', await signJWT({...claims, owner:hashToken(userId)}, secret,
    claims.exp - Math.floor(Date.now() / 1000)));
  return link.toString();
}

export function emailVerificationOwner(queryable: Queryable, schema: string, secret: string) {
  type Owner = {email:string; id:string|null};
  const request = new AsyncLocalStorage<{owner?:Owner}>();
  const bind = async (token: unknown) => {
    const state = request.getStore();
    if (!state || typeof token !== 'string') return;
    const claims = await verifyJWT<{email?:unknown; iat?:unknown; owner?:unknown}>(token, secret);
    if (!claims || typeof claims.email !== 'string') return;
    const email = claims.email.toLowerCase();
    if (typeof claims.owner === 'string') {
      const {rows} = await queryable.query<{id:string}>(`SELECT id FROM ${schema}."user" WHERE email=$1`, [email]);
      const id = rows[0]?.id;
      state.owner = {email,id:id && hashToken(id) === claims.owner ? id : null};
      return;
    }
    const credentials = schema + '.credentials';
    const hasCredentials = (await queryable.query('SELECT to_regclass($1) AS relation', [credentials])).rows[0]?.relation;
    const recentRebind = hasCredentials ? `AND NOT EXISTS (SELECT 1 FROM ${credentials}
      WHERE kind='trusted_email_rebound' AND credential_hash=$2 AND expires_at>clock_timestamp()
        AND ($3::double precision IS NULL OR extract(epoch FROM created_at)>$3))` : '';
    const params = typeof claims.iat === 'number' && Number.isSafeInteger(claims.iat) && claims.iat >= 0
      ? claims.iat : null;
    const {rows} = await queryable.query<{id:string}>(`SELECT id FROM ${schema}."user" WHERE email=$1 ${recentRebind}`,
      hasCredentials ? [email,hashToken(email),params] : [email]);
    state.owner = {email,id:rows[0]?.id ?? null};
  };
  const database = async (options: BetterAuthOptions) => {
    const adapter = await getAdapter(options);
    return {
      ...adapter,
      async findOne<T>(input: Parameters<typeof adapter.findOne>[0]) {
        const owner = request.getStore()?.owner;
        if (owner && input.model === 'user' && input.where.some(part => part.field === 'email' && part.value === owner.email)) {
          if (!owner.id) return null;
          return adapter.findOne<T>({...input,where:[...input.where,{field:'id',value:owner.id}]});
        }
        return adapter.findOne<T>(input);
      },
      async update<T>(input: Parameters<typeof adapter.update>[0]) {
        const owner = request.getStore()?.owner;
        if (owner && input.model === 'user' && input.where.some(part => part.field === 'email' && part.value === owner.email)) {
          if (!owner.id) return null;
          return adapter.update<T>({...input,where:[...input.where,{field:'id',value:owner.id}]});
        }
        return adapter.update<T>(input);
      },
    };
  };
  return {bind,database,handle: <T>(run: () => T) => request.run({},run)};
}
