/**
 * Where artifact BYTES live.
 *
 * A dataset is the first thing this repo stores that is genuinely large — a
 * real Google Sheet came in at 27 MB — and a Postgres TEXT column is the wrong
 * home for it: every render and every /edits write reads and parses the whole
 * blob, and PGLite holds it in one process. So the blob goes to an object
 * store and the database keeps a reference.
 *
 * The whole storage concern lives behind put/get/delete on a key. Nothing
 * upstream knows whether that key resolves to S3 or the local filesystem, which
 * is what keeps `S3_URL` optional: unset, the app still runs on a laptop and in
 * CI with no external service, which is the same promise PGLite makes.
 */
import {atomicWrite} from '@artifactbin/utils/node/atomic-file';
import type { RenderUploadRequest } from '@artifactbin/contracts/browser';
import { createRequire } from 'node:module';
import { createHash, randomBytes } from 'crypto';
import { mkdir, open, readFile, rm } from 'fs/promises';
import { Readable } from 'node:stream';
import path from 'path';
import { S3_URL, LOCAL_OBJECT_DIR } from '@/lib/platform';
import { parseS3Url, storageKeyFor, type S3Config } from './url';
import { recordedWrites } from './sweep';
import { stagedObject } from './prepared-objects';

export * from './url';
export { deleteHeldObjects, failedDeletes, recordObjectWrites, sweepObjects } from './sweep';

/**
 * A read the store could not satisfy — missing object OR broken credentials,
 * deliberately undistinguished: every key the app asks for is one a DB row
 * recorded (THE DB IS THE ONLY INDEX), so either answer means a row promises
 * bytes the store will not give. Consumers treat it as an ERROR, never as an
 * empty result. Which is also why the IAM user never needs s3:ListBucket (the
 * permission S3 wants before it will say "404" rather than "403").
 */
export class ObjectUnavailable extends Error {
  constructor(public readonly key: string, public readonly cause?: unknown) {
    super(`object unavailable: ${key}${cause instanceof Error ? ` (${cause.message})` : ''}`);
    this.name = 'ObjectUnavailable';
  }
}

/** A content-addressed key. Same bytes twice costs one object, not two. */
export function objectKey(kind: string, bytes: Buffer | string): string {
  const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 32);
  return `${kind}/${digest}`;
}

/** A unique key, for content that must not be deduplicated. */
export function uniqueObjectKey(kind: string): string {
  return `${kind}/${randomBytes(16).toString('hex')}`;
}

/** An inclusive byte range, spelled the way HTTP spells one (`bytes=start-end`). */
export interface ByteRange {
  start: number;
  end: number;
}

export interface ObjectStore {
  readonly backend: 's3' | 'local';
  signedUpload?(key: string, contentType: 'image/png' | 'image/jpeg'): Promise<RenderUploadRequest['upload']>;
  put(key: string, body: Buffer | string, contentType?: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  /**
   * The bytes as a STREAM — nothing buffered whole, nothing cached.
   *
   * `get` is the right read for everything the cache below exists for: a
   * dataset and a ref image are each read many times and are small
   * enough to hold. A PDF is neither. Measured in the spike: one 25 MB object
   * through `get` is +25 MB of RSS for the life of the response, and it would
   * be admitted to a 32 MB cache — evicting essentially everything the rest of
   * the product depends on, to hold one file that is streamed to one reader
   * once. So the tier that stores large objects reads through here instead, and
   * the cache's budget never has to move to accommodate it.
   *
   * `range` is INCLUSIVE, as HTTP's is, so a viewer seeking inside a PDF costs
   * exactly the bytes it asked for. A missing object raises ObjectUnavailable
   * from the returned promise, like `get` — never an empty stream, for the
   * reason ObjectUnavailable exists.
   */
  getStream(key: string, range?: ByteRange): Promise<Readable>;
  /**
   * A 60-second signed GET of the key, for an edge that fetches the bytes itself (./delivery). Only a store another
   * process can fetch from has one: S3. Signing is local (no request), and the link names one object.
   */
  signedRead?(key: string): Promise<URL>;
  delete(key: string): Promise<void>;
}

/**
 * THE ONE READ CACHE, AND IT BELONGS HERE.
 *
 * Every key this app reads is IMMUTABLE: content-addressed (`kind/sha256` for
 * datasets and ref images) or version-addressed
 * (export objects use allocated immutable IDs). So caching at the STORE serves every reader —
 * the document build, `/query`, mutate, the `/a/<id>/raw` image route —
 * instead of one cache per caller, which is how a
 * dataset-only cache becomes four caches nobody can reason about.
 *
 * Measured before it existed: a document reading three datasets fetched all
 * three from S3 on EVERY render and every query — 3.6s to first byte, and
 * `select 1` through the document's own transport at 4.5s.
 *
 * The PROMISE is cached, so concurrent readers of one document share a single
 * fetch. A FAILURE is never kept — a store that could not answer is asked
 * again rather than being wrong until restart. A WRITE or DELETE forgets the
 * key, so the immutability above is a reason this is cheap, not a rule the
 * cache depends on. The budget is in BYTES, because these range from a 2 KB
 * image to a 27 MB sheet and counting entries would bound nothing.
 */
const READ_CACHE_BYTES = 32 * 1024 * 1024;

interface CachedRead { bytes: number; reading: Promise<Buffer> }
const reads = new Map<string, CachedRead>();
let readBytes = 0;

/** Test seam: forget everything read so far. */
export function resetReadCache(): void { reads.clear(); readBytes = 0; }

const forget = (key: string): void => {
  const held = reads.get(key);
  if (!held) return;
  reads.delete(key);
  readBytes -= held.bytes;
};

/** Wrap a store so repeated reads of one key cost one fetch. */
export function cachedReads(store: ObjectStore): ObjectStore {
  return {
    ...store,
    async put(key, body, contentType) { forget(key); try { await store.put(key, body, contentType); } finally { forget(key); } },
    async delete(key) { forget(key); try { await store.delete(key); } finally { forget(key); } },
    // Deliberately NOT cached and deliberately not counted: a streaming read is
    // the one this cache must never hold (see ObjectStore.getStream).
    getStream(key, range) {
      const pending = stagedObject(key)?.bytes;
      if (pending) return Promise.resolve(Readable.from([range ? pending.subarray(range.start, range.end + 1) : pending]));
      return store.getStream(key, range);
    },
    get(key) {
      // A prepared object read inside its own publication, before its put: the staged bytes, never cached.
      const pending = stagedObject(key)?.bytes;
      if (pending) return Promise.resolve(pending);
      const held = reads.get(key);
      if (held) return held.reading;
      const entry: CachedRead = {
        bytes: 0,
        reading: store.get(key).then(
          (bytes) => {
            // A write/delete may have invalidated this pending read and installed a newer one.
            if (reads.get(key) !== entry) return bytes;
            // Admit it only if it fits; a single object larger than the whole
            // budget is served and forgotten rather than evicting everything.
            if (bytes.byteLength <= READ_CACHE_BYTES) {
              entry.bytes = bytes.byteLength;
              readBytes += bytes.byteLength;
              while (readBytes > READ_CACHE_BYTES) {
                const oldest = reads.keys().next().value;
                if (oldest === undefined || oldest === key) break;
                forget(oldest);
              }
            } else {
              reads.delete(key);
            }
            return bytes;
          },
          (error) => { if (reads.get(key) === entry) forget(key); throw error; },
        ),
      };
      reads.set(key, entry);
      return entry.reading;
    },
  };
}

let cached: ObjectStore | null = null;

/**
 * The store the app uses, from configuration. The two constructors below are
 * exported so tests can build a store against a temp directory or a live MinIO
 * without going through module-level config, which freezes at import. Its puts of
 * the swept kinds are recorded first (./sweep), so the sweep can find their orphans.
 */
export function objectStore(): ObjectStore {
  if (cached) return cached;
  cached = cachedReads(recordedWrites(S3_URL ? createS3Store(parseS3Url(S3_URL)) : createLocalStore(LOCAL_OBJECT_DIR)));
  return cached;
}


const nodeRequire = createRequire(import.meta.url);

/**
 * BOUNDED S3 CALLS. The SDK's default handler waits forever for a connection and a response, and a read that
 * never settles is worse than a failed one: `cachedReads` shares its pending promise, so every later reader
 * of that object waits on it too, until restart. With these bounds an unreachable S3 fails the read (after
 * the SDK's retries) and the next reader asks again. `requestTimeout` is socket inactivity, not total time,
 * so a long streaming read that keeps moving is unaffected.
 */
const S3_TIMEOUTS = { connectionTimeout: 5_000, requestTimeout: 30_000 } as const;

export function createS3Store(config: S3Config, timeouts: { connectionTimeout: number; requestTimeout: number } = S3_TIMEOUTS): ObjectStore {
  // Imported lazily so the AWS SDK is not loaded at all when running on the
  // local fallback — the sanctioned exception pattern lib/db.ts documents.
  // `createRequire` rather than a bare `require`: this package is ESM, so the
  // synchronous escape hatch has to be asked for by name.
  const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = nodeRequire('@aws-sdk/client-s3');
  const { getSignedUrl } = nodeRequire('@aws-sdk/s3-request-presigner');
  const client = new S3Client({
    requestChecksumCalculation: 'WHEN_REQUIRED',
    region: config.region,
    endpoint: config.endpoint,
    forcePathStyle: config.forcePathStyle,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    // Without throwOnRequestTimeout this SDK only logs a warning when requestTimeout passes, and keeps waiting.
    requestHandler: { ...timeouts, throwOnRequestTimeout: true },
  });
  return {
    backend: 's3',
    async signedUpload(key, contentType) {
      const url = await getSignedUrl(client, new PutObjectCommand({
        Bucket: config.bucket, Key: storageKeyFor(config, key), ContentType: contentType,
      }), { expiresIn: 60, signableHeaders: new Set(['content-type']) });
      return { url, contentType };
    },
    async signedRead(key) {
      return new URL(await getSignedUrl(client, new GetObjectCommand({ Bucket: config.bucket, Key: storageKeyFor(config, key) }), { expiresIn: 60 }));
    },
    async put(key, body, contentType) {
      await client.send(new PutObjectCommand({
        Bucket: config.bucket, Key: storageKeyFor(config, key), Body: body,
        ...(contentType ? { ContentType: contentType } : {}),
      }));
    },
    async get(key) {
      try {
        const res = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: storageKeyFor(config, key) }));
        const chunks: Uint8Array[] = [];
        for await (const chunk of res.Body as AsyncIterable<Uint8Array>) chunks.push(chunk);
        return Buffer.concat(chunks);
      } catch (error) {
        // Missing (404 NoSuchKey, only ever seen by a caller that may list) and
        // denied (403, what an absent key looks like WITHOUT ListBucket) are the
        // same failure to a consumer — see ObjectUnavailable.
        throw new ObjectUnavailable(key, error);
      }
    },
    async getStream(key, range) {
      try {
        const res = await client.send(new GetObjectCommand({
          Bucket: config.bucket, Key: storageKeyFor(config, key),
          // S3 speaks the same inclusive range HTTP does, so the range the
          // reader asked for is forwarded unchanged rather than re-derived.
          ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
        }));
        return res.Body as Readable;
      } catch (error) {
        throw new ObjectUnavailable(key, error);
      }
    },
    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: storageKeyFor(config, key) }));
    },
  };
}

export function createLocalStore(dir: string): ObjectStore {
  // Resolve the ROOT once: a relative LOCAL_OBJECT_DIR (the default) would
  // otherwise never prefix-match the absolute path below, and every legitimate
  // key would be rejected as an escape attempt.
  const root = path.resolve(dir);
  // Keys contain '/', so they nest as directories. Checked against the root
  // because a key is derived from input and '../' would otherwise write out.
  const resolve = (key: string) => {
    const full = path.resolve(root, key);
    if (full !== root && !full.startsWith(root + path.sep)) throw new Error(`Refusing key outside the object store: "${key}"`);
    return full;
  };
  return {
    backend: 'local',
    async put(key, body) {
      const file = resolve(key);
      await mkdir(path.dirname(file), { recursive: true });
      await atomicWrite(file, body, {reuseIdentical: true});
    },
    async get(key) {
      try {
        return await readFile(resolve(key));
      } catch (error) {
        throw new ObjectUnavailable(key, error);
      }
    },
    async getStream(key, range) {
      // OPEN first, then stream from the handle: a stream created for a missing
      // file fails asynchronously, on the stream, where the caller has already
      // been handed something that looks like a working read. Opening makes the
      // failure the promise's, which is what ObjectUnavailable's contract says.
      let handle: Awaited<ReturnType<typeof open>>;
      try {
        handle = await open(resolve(key), 'r');
      } catch (error) {
        throw new ObjectUnavailable(key, error);
      }
      // The handle is closed with the stream (autoClose), including on an
      // early destroy — which is what a client that abandons a range read does.
      return handle.createReadStream(range ? { start: range.start, end: range.end } : {});
    },
    async delete(key) {
      await rm(resolve(key), { force: true });
    },
  };
}
export { IMAGE_CONTENT_TYPES, imageObject, loadImage, storeImage } from './image-store';
export type { ImageMeta } from './image-store';
export { PDF_CONTENT_TYPE, loadPdfStream, pdfFilename, pdfMetaOf, pdfPageCount, storePdf } from './pdf-store';
export type { PdfMeta } from './pdf-store';
export { prepareObjects, readingPrepared } from './prepared-objects';
export { bytesHere, deliverObject, objectResponse } from './delivery';
export type { ContentObjects, PreparedObject } from './prepared-objects';
