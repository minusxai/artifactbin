import {createReaderHttpBackend} from './reader-http';
/**
 * THE ONLINE BACKEND — the surface's existing requests, moved here verbatim:
 * the same URLs (including where a call site did or did not encode the id),
 * methods, headers, credentials and failure semantics each call site had.
 *
 * Thin by design: one method per request. Composition (restoring a version,
 * preparing a document update) stays with its callers, so this module — which
 * the reader page and the document runtime reach statically — never pulls the
 * authoring pipeline into their bundles (lib/__tests__/reader-bundle-hygiene).
 *
 * `fetch` and `EventSource` are looked up at call time, never captured.
 */
import type { AnnotationWire } from '@/lib/annotations';
import { SIGN_IN_REQUIRED } from '@artifactbin/contracts/sign-in-required';
import { BackendRequestError } from './errors';
import type { ArtifactBackend, ArtifactVersionSnapshot, BackendTransport, ArtifactVersionSummary, ChosenImage, EditAnswer, FlushResponse, ImageChoice, MembersAnswer } from './types';

import { newIdempotencyKey, retried, watchRetrying } from './retrying';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/**
 * The artifact's authoring requests as raw Responses, for callers whose
 * contract IS the Response (lib/browser-artifact-write: listings, folders and
 * the social preview read its status and body themselves).
 */
export function artifactRequests(id: string) {
  const path = `/api/my/artifacts/${encodeURIComponent(id)}`;
  return {
    head: () => retried(() => fetch(path)),
    version: (n: number) => retried(() => fetch(`${path}/versions/${n}`)),
    htmlUpdate: (body: unknown) => fetch(path, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(body) }),
    patch: (body: unknown) => fetch(path, { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify(body) }),
    revert: (body: unknown) => fetch(`${path}/revert`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) }),
  };
}

/** The composer's refusal sentence: the door's error name, with its detail when it gave one. */
function annotationFailure(status: number, body: unknown): string {
  const fallback = `Could not save comment (${status})`;
  if (!body || typeof body !== 'object') return fallback;
  const { error, detail, details, message } = body as { error?: unknown; detail?: unknown; details?: unknown; message?: unknown };
  // A refusal that carries a sentence for the person is shown as that sentence, never as its code.
  if (typeof message === 'string' && message) return message;
  const named = typeof error === 'string' ? error : fallback;
  const described = typeof detail === 'string'
    ? detail
    : Array.isArray(details) && typeof details[0]?.message === 'string'
      ? details[0].message
      : null;
  return described ? `${named}: ${described}` : named;
}

const answer = async (res: Response): Promise<EditAnswer> =>
  ({ ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as FlushResponse });

export function createHttpBackend(id: string, options: { transport?: BackendTransport } = {}): ArtifactBackend {
  const mine = `/api/my/artifacts/${id}`;
  const { transport } = options;
  // Every request this backend makes goes through its transport when it has one (./types BackendTransport).
  const send = (path: string, init?: RequestInit) => transport ? transport.fetch(path, init) : init ? fetch(path, init) : fetch(path);
  const importImage = async (init: RequestInit, refusal: (res: Response) => Promise<string>, unreachable: string): Promise<ImageChoice> => {
    const res = await send('/api/my/artifacts?visibility=unlisted', { method: 'POST', ...init }).catch(() => null);
    if (!res) return { ok: false, error: unreachable };
    if (!res.ok) return { ok: false, error: await refusal(res) };
    return { ok: true, image: (await res.json()) as ChosenImage };
  };

  return {
    mode: 'online',
    ...createReaderHttpBackend(id, transport ? { transport } : {}),
    ...(transport?.image ? { imageSource: (url: string) => transport.image!(url) } : {}),

    // ── the document ────────────────────────────────────────────────────────
    async documentFrame(ref) {
      try {
        const res = await retried(() => send(`/api/page/frame/${encodeURIComponent(ref)}`, { credentials: 'same-origin', cache: 'no-store' }));
        if (!res.ok) return null;
        const body = await res.json() as { src?: unknown };
        return typeof body.src === 'string' ? body.src : null;
      } catch { return null; }
    },
    importImage(input) {
      /*
       * The URL door: the browser ingests-and-owns it (POST {imageUrl} — the
       * same lib/web-ingest path the agent door runs). Its refusal names the
       * URL and the reason, which is the point, so it is handed back as the
       * sentence to show.
       */
      if ('imageUrl' in input) {
        return importImage(
          { headers: JSON_HEADERS, body: JSON.stringify({ imageUrl: input.imageUrl }) },
          async (res) => {
            const body = (await res.json().catch(() => null)) as { error?: string; details?: string[] } | null;
            return body?.details?.[0] ?? (res.status === 403 ? 'You have reached your artifact limit.' : 'Could not import that image.');
          },
          'Import failed — check your connection and try again.',
        );
      }
      /** The upload door — one type list, one size cap — for every insert and every replace. */
      return importImage(
        { headers: { 'Content-Type': input.file.type }, body: input.file },
        async (res) => {
          const code = await res.json().then((b) => b?.error).catch(() => null);
          return res.status === 413
            ? 'That image is too large to upload.'
            : res.status === 403
              ? 'You have reached your artifact limit.'
              : code === 'invalid_image'
                ? 'That image type is not supported (png, jpeg, webp, gif, svg).'
                : 'Could not upload that image.';
        },
        'Upload failed — check your connection and try again.',
      );
    },
    async versions() {
      const res = await retried(() => send(`${mine}/versions`));
      return res.ok ? ((await res.json()) as { versions: ArtifactVersionSummary[] }).versions : null;
    },
    async version(n) {
      const res = await retried(() => send(`${mine}/versions/${n}`));
      return res.ok ? ((await res.json()) as ArtifactVersionSnapshot) : null;
    },
    async revert(input) {
      return answer(transport ? await send(`/api/my/artifacts/${encodeURIComponent(id)}/revert`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(input) }) : await artifactRequests(id).revert(input));
    },

    // ── comments ────────────────────────────────────────────────────────────
    watchRetrying,
    async createAnnotation(body, idempotencyKey) {
      const res = await retried((key) => send(`${mine}/annotations`, {
        method: 'POST', headers: { ...JSON_HEADERS, 'Idempotency-Key': key! }, body: JSON.stringify(body),
      }), { method: 'POST', idempotencyKey });
      if (res.ok) return (await res.json()) as AnnotationWire;
      const refusal: unknown = await res.json().catch(() => null);
      const code = refusal && typeof refusal === 'object' ? (refusal as { error?: unknown; code?: unknown; edit_id?: unknown }) : {};
      throw new BackendRequestError(
        annotationFailure(res.status, refusal),
        res.status,
        res.status === 401 || code.error === SIGN_IN_REQUIRED || code.code === SIGN_IN_REQUIRED,
        typeof code.error === 'string' ? code.error : undefined,
        typeof code.edit_id === 'string' ? code.edit_id : undefined,
      );
    },
    async actOnAnnotation(annotationId, body) {
      const res = await retried((key) => send(`${mine}/annotations/${annotationId}`, { method: 'POST', headers: { ...JSON_HEADERS, 'Idempotency-Key': key! }, body: JSON.stringify(body) }), { method: 'POST', idempotencyKey: newIdempotencyKey() });
      if (!res.ok) {
        const refusal = await res.json().catch(() => null) as { error?: unknown; message?: unknown; edit_id?: unknown } | null;
        const code = typeof refusal?.error === 'string' ? refusal.error : undefined;
        // A reply's image refusals say what happened; everything else stays the generic sentence.
        const attachment = (code === 'invalid_attachment' || code === 'stale') && typeof refusal?.message === 'string';
        throw new BackendRequestError(attachment ? String(refusal!.message) : `Could not update this comment (${res.status})`, res.status, false, code, typeof refusal?.edit_id === 'string' ? refusal.edit_id : undefined);
      }
      return (await res.json()) as AnnotationWire;
    },
    async setCommentReaction(commentId, body) {
      const res=await retried(()=>send(`${mine}/annotations/${encodeURIComponent(commentId)}/reactions`,{method:'PUT',headers:JSON_HEADERS,body:JSON.stringify(body)}),{method:'PUT',safeToRepeat:true});
      if(!res.ok)throw new BackendRequestError('Could not update your reaction. Try again.',res.status,res.status===401);
      return await res.json() as AnnotationWire;
    },
    async editAnnotation(commentId, body) {
      const res = await retried((key) => send(`${mine}/annotations/${encodeURIComponent(commentId)}`, { method: 'PATCH', headers: { ...JSON_HEADERS, 'Idempotency-Key': key! }, body: JSON.stringify(body) }), { method: 'PATCH', idempotencyKey: newIdempotencyKey() });
      if (!res.ok) {
        const refusal = await res.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
        const code = typeof refusal?.error === 'string' ? refusal.error : undefined;
        throw new BackendRequestError(code === 'annotation_conflict'
          ? 'This conversation changed while you were editing. Your edit is still here; save again to apply it.'
          : `Could not save this edit (${res.status})`, res.status, code === SIGN_IN_REQUIRED || refusal?.code === SIGN_IN_REQUIRED, code);
      }
      return (await res.json()) as AnnotationWire;
    },
    async deleteAnnotation(annotationId) {
      const res = await send(`${mine}/annotations/${annotationId}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('Could not delete this comment. Try again.');
    },
    async uploadCommentImage(form) {
      const response = await send(`${mine}/comment-images`, { method: 'POST', body: form });
      if (!response.ok) {
        const result = await response.json().catch(() => ({})) as { error?: unknown; edit_id?: unknown };
        // `stale` is said for a captured screenshot; CommentCapture restages an attached image against `edit_id` instead.
        throw new BackendRequestError(result.error === 'stale' ? 'The document changed. Your draft is preserved; retake the screenshot.' : result.error === 'quota_exceeded' ? 'Image storage quota reached.' : 'Could not upload the screenshot. Please retry.',
          response.status, false, typeof result.error === 'string' ? result.error : undefined, typeof result.edit_id === 'string' ? result.edit_id : undefined);
      }
      return (await response.json()) as { id: string };
    },
    async members(query, options = {}) {
      const r = await retried(() => send(`/api/my/artifacts/${encodeURIComponent(id)}/members${query === undefined ? '' : `?query=${encodeURIComponent(query)}`}`, { signal: options.signal }), { signal: options.signal });
      return r.ok ? ((await r.json()) as MembersAnswer) : null;
    },
  };
}
