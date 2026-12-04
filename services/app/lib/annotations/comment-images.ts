/**
 * Private staged raster attachments. Only annotation creation consumes a stage: single use, inside the transaction
 * that writes the root comment or the reply, against the `edit_id` it was staged for, which must still be the head
 * (a moved head is 409 `stale`, an unusable stage 400 `invalid_attachment`). A captured image is staged against the
 * edit it captured, an attached one against the head at send. The original, the flattened preview and the thumbnail
 * are WebP within COMMENT_IMAGE_LIMITS (contracts). Stage rows reserve their bytes against the uploader (serialised
 * per account, or per unclaimed token); stages expire after `stageHours` and each upload sweeps a bounded batch of
 * expired ones, keeping a row and its charge until every object is gone. Every read rechecks the parent document's
 * access and the comment's live state, with private, no-store caching. Comment images are never public artifacts.
 */
import sharp from 'sharp';
import {COMMENT_IMAGE_LIMITS as LIMITS,type CommentImageMetadata,type CommentImageWire} from '@artifactbin/contracts/comment-image';
import { annotationScope } from '@/lib/artifact-access';
import { COUNTED_ARTIFACT_SQL, readableArtifact, assetByteQuotaLimit } from '@/lib/artifacts';
import type { AccessActor, TokenHoldingActor } from '@/lib/accounts';
import { getDb, type Queryable, generateInternalId, lockSubjects } from '../platform';
import {objectStore,ObjectUnavailable} from '../object-store/index';
import {json,Reply,reply} from '../http';

interface ImageRow {id:string;artifact_id:string;annotation_id:string|null;token_id:string;user_id:string|null;metadata:CommentImageMetadata;bytes:number;ready:boolean;expires_at:string}
const variants=['original','preview','thumbnail'] as const;
type Variant=typeof variants[number];
const key=(id:string,variant:Variant)=>`comment-images/${id}/${variant}.webp`;
const owned=(row:ImageRow,actor:AccessActor)=>actor.userId ? row.user_id===actor.userId : row.user_id===null && !!actor.tokenId && row.token_id===actor.tokenId;
function validCommentImage(value:unknown):value is CommentImageMetadata {
 if(!value || typeof value!=='object')return false;
 const m=value as CommentImageMetadata;
 const positive=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)&&v>0;
 if(m.v!==1 || typeof m.capturedEditId!=='string' || !m.capturedEditId || m.capturedEditId.length>200 || typeof m.capturedAt!=='string' || !Number.isFinite(Date.parse(m.capturedAt)) || !['region','canvas','upload'].includes(m.method))return false;
 if(!Number.isInteger(m.width)||!Number.isInteger(m.height)||!positive(m.width)||!positive(m.height)||Math.max(m.width,m.height)>LIMITS.edge||m.width*m.height>LIMITS.pixels)return false;
 if(!m.rect||!m.viewport||![m.rect.width,m.rect.height,m.viewport.width,m.viewport.height].every(positive)||![m.rect.x,m.rect.y].every(v=>Number.isFinite(v)&&v>=0)||m.rect.x+m.rect.width>m.viewport.width+1||m.rect.y+m.rect.height>m.viewport.height+1)return false;
 if(!Array.isArray(m.strokes)||m.strokes.length>LIMITS.strokes)return false;
 let count=0;
 return m.strokes.every(s=>s&&/^#[0-9a-f]{6}$/i.test(s.color)&&positive(s.width)&&s.width<=128&&Array.isArray(s.points)&&s.points.length>0&&(count+=s.points.length)<=LIMITS.points&&s.points.every(p=>Array.isArray(p)&&p.length===2&&Number.isFinite(p[0])&&Number.isFinite(p[1])&&p[0]>=0&&p[0]<=m.width&&p[1]>=0&&p[1]<=m.height));
}
const commentImageWire=(row:ImageRow):CommentImageWire=>{
 const url=`/api/my/artifacts/${row.artifact_id}/comment-images/${row.id}`;
 return {id:row.id,method:row.metadata.method,width:row.metadata.width,height:row.metadata.height,capturedEditId:row.metadata.capturedEditId,capturedAt:row.metadata.capturedAt,originalUrl:`${url}?variant=original`,previewUrl:`${url}?variant=preview`,thumbnailUrl:`${url}?variant=thumbnail`};
};
/** Opportunistic bounded sweep on upload. Rows remain charged until every object was removed. */
export async function sweepCommentImages(database?:Queryable):Promise<void>{
 const db=database??await getDb();
 const expired=await db.query<ImageRow>('SELECT * FROM comment_images WHERE annotation_id IS NULL AND expires_at < now() LIMIT 20');
 for(const row of expired.rows){
  try{for(const variant of variants)await objectStore().delete(key(row.id,variant));await db.query('DELETE FROM comment_images WHERE id=$1 AND annotation_id IS NULL AND expires_at < now()',[row.id]);}catch{/* Retry on a later upload; never forget charged objects. */}
 }
}
/** Stamps `comment_images.token_id` (NOT NULL): the uploader must hold a token — a session's is its account token (`withAccountToken`). */
export async function stageCommentImage(actor:TokenHoldingActor,artifactId:string,original:Buffer,preview:Buffer,metadata:unknown):Promise<{id:string}|Reply>{
 const db=await getDb(),scope=annotationScope(actor);
 const access=await db.query<{edit_id:string}>(`SELECT edit_id FROM artifacts WHERE id=$1 AND ${scope.where('$2')}`,[artifactId,scope.val]);
 if(!access.rows[0])return reply({error:'not_found'},404);
 if(!validCommentImage(metadata))return reply({error:'invalid_image_metadata'},400);
 // A moved head says which head it is now: an attached image is restaged against it (solid/document/CommentCapture).
 if(access.rows[0].edit_id!==metadata.capturedEditId)return reply({error:'stale',edit_id:access.rows[0].edit_id},409);
 if(original.length>LIMITS.bytes||preview.length>LIMITS.bytes)return reply({error:'image_too_large'},413);
 let originals:Buffer,previews:Buffer,thumbnail:Buffer;
 try{
  const decode=async(buffer:Buffer)=>{
   const image=sharp(buffer,{limitInputPixels:LIMITS.pixels,failOn:'error'});const info=await image.metadata();
   if(!['png','jpeg','webp'].includes(info.format??'')||(info.pages??1)!==1||info.width!==metadata.width||info.height!==metadata.height)throw new Error('Invalid image');
   return image.webp({lossless:true}).toBuffer();
  };
  originals=await decode(original);previews=await decode(preview);
  thumbnail=await sharp(previews).resize({width:LIMITS.thumbnail,height:LIMITS.thumbnail,fit:'inside',withoutEnlargement:true}).webp({quality:85}).toBuffer();
 }catch{return reply({error:'invalid_image'},400);}
 await sweepCommentImages();
 const bytes=originals.length+previews.length+thumbnail.length,id='cim_'+generateInternalId();
 const reserved=await db.transaction(async tx=>{
  // Serialize reservations across every token owned by this uploader.
  await lockSubjects(tx,actor.userId?'comment-images:user':'comment-images:token',[(actor.userId??actor.tokenId)!]);
  const column=actor.userId?'user_id':'token_id',subject=actor.userId??actor.tokenId;
  const total=await tx.query<{n:string}>(`SELECT
   (SELECT COALESCE(SUM((meta->>'bytes')::bigint),0) FROM artifacts WHERE ${column}=$1 AND meta ? 'bytes' AND ${COUNTED_ARTIFACT_SQL})+
   (SELECT COALESCE(SUM(bytes),0) FROM web_assets WHERE fetched_by_${column}=$1)+
   (SELECT COALESCE(SUM(bytes),0) FROM comment_images WHERE ${column}=$1) AS n`,[subject]);
  const cap=assetByteQuotaLimit();if(cap&&Number(total.rows[0]?.n??0)+bytes>cap)return false;
  await tx.query("INSERT INTO comment_images (id,artifact_id,token_id,user_id,metadata,bytes,expires_at) VALUES ($1,$2,$3,$4,$5,$6,now()+interval '24 hours')",[id,artifactId,actor.tokenId,actor.userId,JSON.stringify(metadata),bytes]);return true;
 });
 if(!reserved)return reply({error:'quota_exceeded'},413);
 try{
  for(const [variant,buffer] of [['original',originals],['preview',previews],['thumbnail',thumbnail]] as const)await objectStore().put(key(id,variant),buffer,'image/webp');
  await db.query('UPDATE comment_images SET ready=true WHERE id=$1',[id]);return {id};
 }catch{
  await db.query('UPDATE comment_images SET expires_at=now() WHERE id=$1',[id]);await sweepCommentImages();
  return reply({error:'image_storage_unavailable'},503);
 }
}
/** Called inside the same transaction as the root comment; no external queries or object I/O. */
export async function consumeCommentImage(tx:Queryable,actor:AccessActor,artifactId:string,id:string,annotationId:string,editId:string):Promise<boolean>{
 const row=(await tx.query<ImageRow>('SELECT * FROM comment_images WHERE id=$1 AND artifact_id=$2 AND ready=true AND annotation_id IS NULL AND expires_at > now() FOR UPDATE',[id,artifactId])).rows[0];
 if(!row||!owned(row,actor)||row.metadata.capturedEditId!==editId)return false;
 await tx.query('UPDATE comment_images SET annotation_id=$2 WHERE id=$1',[id,annotationId]);return true;
}
export async function commentImagesFor(tx:Queryable,artifactId:string):Promise<Map<string,CommentImageWire>>{
 const rows=await tx.query<ImageRow>('SELECT * FROM comment_images WHERE artifact_id=$1 AND annotation_id IS NOT NULL',[artifactId]);
 return new Map(rows.rows.map(row=>[row.annotation_id!,commentImageWire(row)]));
}
export async function readCommentImage(actor:AccessActor,artifactId:string,id:string,variant:string):Promise<{buffer:Buffer}|null>{
 if(!variants.includes(variant as Variant)||!await readableArtifact(actor,artifactId))return null;
 const db=await getDb();
 const row=(await db.query<ImageRow>('SELECT i.* FROM comment_images i JOIN annotations a ON a.id=i.annotation_id WHERE i.id=$1 AND i.artifact_id=$2 AND a.deleted_at IS NULL AND i.ready=true',[id,artifactId])).rows[0];
 if(!row)return null;return {buffer:await objectStore().get(key(id,variant as Variant))};
}

/** Preserve a cleanup record after disposable-user erasure, until object deletion succeeds. */
export async function expireCommentImagesFor(tx:Queryable,userId:string,artifactIds:string[]):Promise<void>{
 await tx.query('UPDATE comment_images SET annotation_id=NULL,ready=false,expires_at=now() WHERE user_id=$1 OR artifact_id=ANY($2::text[])',[userId,artifactIds]);
}

/** Both HTTP doors use identical image bytes, visibility checks and private caching. A row whose bytes the store will not give is 503, never a thrown 500. */
export async function commentImageResponse(actor:AccessActor,artifactId:string,imageId:string,variant:string):Promise<Response>{
 let result:{buffer:Buffer}|null;
 try{result=await readCommentImage(actor,artifactId,imageId,variant);}
 catch(error){if(error instanceof ObjectUnavailable)return json({error:'image_unavailable'},503,{'Cache-Control':'no-store'});throw error;}
 return result?new Response(new Uint8Array(result.buffer),{headers:{'Content-Type':'image/webp','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}}):json({error:'not_found'},404);
}
