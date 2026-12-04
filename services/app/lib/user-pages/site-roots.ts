/** Personal publishing mounts. Absence on the main host preserves its historical account-wide home. */
import {getDb, USER_PAGES_HOST} from '@/lib/platform';
import {readPageFile, type PageFileRead} from '@/lib/artifacts';
import type {AccessActor} from '@/lib/accounts';
import {userPagesLabel, ownerForHandle, type UserPagesOwner} from './hosts';

import {ownerSiteAddress} from '@artifactbin/contracts/owner-host';
import {validSiteAlias} from '@artifactbin/contracts/site-alias';
const ownedFolder = "user_id=$1 AND group_id IS NULL AND format='folder' AND deleted_at IS NULL";

/** Every recorded ancestor must still be a public folder of this owner at its recorded position. */
export function publicSiteAncestors(row:string, kind:UserPagesOwner['kind']) {
  return ancestorsHeld(row, kind === 'group' ? 'p.group_id=$1' : 'p.user_id=$1 AND p.group_id IS NULL');
}
/** `owned`: the owner's rule over the folder row `p`. */
const ancestorsHeld = (row:string, owned:string) => `NOT EXISTS (SELECT FROM unnest(${row}.ancestor_ids) WITH ORDINALITY path(id,depth)
    WHERE NOT EXISTS (SELECT FROM artifacts p WHERE p.id=path.id AND p.format='folder'
      AND p.deleted_at IS NULL AND p.leader_id IS NULL AND p.visibility='public' AND ${owned}
      AND p.ancestor_ids=${row}.ancestor_ids[1:path.depth::int-1]))`;

export async function hasPublicSiteAncestors(owner:UserPagesOwner,row:{id:string;ancestor_ids?:string[]|null}) {
  if (!row.ancestor_ids?.length) return true;
  return !!(await (await getDb()).query(`SELECT 1 FROM artifacts a WHERE id=$2 AND ${publicSiteAncestors('a',owner.kind)}`,[owner.id,row.id])).rows.length;
}

export async function websiteSettings(userId: string) {
  const db = await getDb();
  const [roots, folders] = await Promise.all([
    db.query<{subdomain_label:string;folder_id:string|null}>('SELECT subdomain_label,folder_id FROM user_site_roots WHERE user_id=$1 ORDER BY subdomain_label',[userId]),
    db.query(`SELECT id,title,ancestor_ids FROM artifacts WHERE ${ownedFolder} ORDER BY title,id`,[userId]),
  ]);
  return {roots:roots.rows, folders:folders.rows};
}

export async function saveSiteRoot(userId:string, label:string, folderId:string|null, expectedFolderId?:string|null) {
  const db = await getDb();
  return db.transaction(async tx => {
    if (label) {
      const account = (await tx.query<{username:string|null}>('SELECT username FROM users WHERE id=$1',[userId])).rows[0];
      const owner = userPagesLabel(account?.username);
      if (!owner || !validSiteAlias(label, USER_PAGES_HOST ? owner+'.'+USER_PAGES_HOST : owner)) return 'invalid_subdomain_label';
    }
    if (folderId !== null && !(await tx.query(`SELECT id FROM artifacts WHERE ${ownedFolder} AND id=$2 FOR SHARE`,[userId,folderId])).rows.length) return 'folder_not_found';
    const result = expectedFolderId === undefined
      ? await tx.query('INSERT INTO user_site_roots(user_id,subdomain_label,folder_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING user_id',[userId,label,folderId])
      : await tx.query('UPDATE user_site_roots SET folder_id=$3 WHERE user_id=$1 AND subdomain_label=$2 AND folder_id IS NOT DISTINCT FROM $4::text RETURNING user_id',[userId,label,folderId,expectedFolderId]);
    return result.rows.length ? 'saved' : 'site_conflict';
  });
}

export async function deleteSiteRoot(userId:string,label:string,expectedFolderId?:string|null) {
  const result = await (await getDb()).query(`DELETE FROM user_site_roots
    WHERE user_id=$1 AND subdomain_label=$2 AND subdomain_label<>''
      AND ($3::boolean OR folder_id IS NOT DISTINCT FROM $4::text) RETURNING user_id`,
    [userId,label,expectedFolderId===undefined,expectedFolderId??null]);
  return expectedFolderId===undefined || result.rows.length>0;
}

export function siteAddress(host:string, base=USER_PAGES_HOST) {
  const address = ownerSiteAddress(host,base);
  if (!address || !base) return null;
  return !address.label || validSiteAlias(address.label,address.handle.replaceAll('_','-')+'.'+base.replace(/\.$/,'')) ? address : null;
}

export async function siteOwner(address:{handle:string;label:string}):Promise<UserPagesOwner|null> {
  const owner = await ownerForHandle(address.handle);
  if (!owner || owner.kind==='group') return address.label ? null : owner;
  const mapping = (await (await getDb()).query<{folder_id:string|null;live:boolean}>(`SELECT folder_id,
    folder_id IS NULL OR EXISTS(SELECT 1 FROM artifacts a WHERE ${ownedFolder} AND id=folder_id AND visibility='public' AND leader_id IS NULL AND ${publicSiteAncestors('a',owner.kind)}) AS live
    FROM user_site_roots WHERE user_id=$1 AND subdomain_label=$2`,[owner.id,address.label])).rows[0];
  if (!mapping) return address.label ? null : owner;
  return mapping.live ? {...owner,folderId:mapping.folder_id} : null;
}

/**
 * A page's file on a publishing site, read in ONE statement (lib/artifacts readPageFile): the site's owner as
 * `siteOwner` resolves it (the live handle, exactly one user or group; a named site's live mapping, never the whole
 * account in its place), and the page as `servesDocument` and `hasPublicSiteAncestors` admit it there (public or
 * unlisted HTML of that owner, within the mounted folder, every ancestor a public folder of theirs). A renamed,
 * reclaimed or ambiguous handle, a foreign page or a page off the site reads no row. The file and the reader's access
 * are the page file door's to decide (lib/html-publication-bundle serveBundleAsset).
 */
export function readSitePageFile(address:{handle:string;label:string}) {
  // The mounted folder is live as `siteOwner` asks because the page is within it: it is one of the page's ancestors,
  // each a live public folder of this owner at its recorded position.
  return async (pageId:string, dependencyId:string, revision:string|null, reader:AccessActor):Promise<PageFileRead|null> =>
    userPagesLabel(address.handle) ? readPageFile(pageId, dependencyId, revision, reader, first => {
      const handle = `$${first}::text`, label = `$${first + 1}::text`;
      const owned = "(CASE WHEN s.kind='group' THEN p.group_id=s.id ELSE p.user_id=s.id AND p.group_id IS NULL END)";
      return {
        with: `site_named AS (
    SELECT 'user' AS kind,id FROM users WHERE username=${handle} AND kind='account' AND merged_into_user_id IS NULL
    UNION ALL SELECT 'group' AS kind,id FROM groups WHERE handle=${handle} AND deleted_at IS NULL
  ), site AS (
    SELECT n.kind,n.id,r.folder_id FROM site_named n
    LEFT JOIN user_site_roots r ON n.kind='user' AND r.user_id=n.id AND r.subdomain_label=${label}
    WHERE (SELECT count(*) FROM site_named)=1 AND (r.user_id IS NOT NULL OR ${label}='')
  )`,
        where: `EXISTS (SELECT FROM site s WHERE a.visibility IN ('public','unlisted') AND a.format='html' AND a.deleted_at IS NULL AND a.leader_id IS NULL
    AND CASE WHEN s.kind='group' THEN a.group_id=s.id ELSE a.group_id IS NULL AND a.user_id=s.id AND (s.folder_id IS NULL OR a.ancestor_ids @> ARRAY[s.folder_id]) END
    AND ${ancestorsHeld('a', owned)})`,
        params: [address.handle, address.label],
      };
    }) : null;
}

/** Placement and live ownership only. Consumers also apply the operation's own anonymous ACL. */
export function inSiteScope(owner:UserPagesOwner,row:{deleted_at?:unknown;user_id:string|null;group_id?:string|null;ancestor_ids?:string[]|null}):boolean {
  if (row.deleted_at) return false;
  if (owner.kind==='group') return row.group_id===owner.id;
  return !row.group_id && row.user_id===owner.id && (!owner.folderId || !!row.ancestor_ids?.includes(owner.folderId));
}
