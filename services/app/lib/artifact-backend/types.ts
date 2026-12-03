import type {PresenceIdentity,PresenceFrame,PresencePublication} from '@/lib/html-presence';
import type { CommentReactionInput, AnnotationCommentWire } from '@artifactbin/contracts/annotation-comment';
import type { DocumentGraph, GraphPatch } from '@artifactbin/contracts/document-update';
import type { MembershipStatus } from '@artifactbin/contracts/membership';
import type { AnnotationWire } from '@/lib/annotations';
import type { ArtifactDataEvent, ArtifactLiveEvent, ArtifactVersionPing } from '@/lib/html-reader/contract';
import type { LiveSourceFactory } from '@/lib/http/live-stream';

/** Features a backend may not offer. Online, every one is available. */
export type BackendFeature =
  | 'runQueries'      // draft query runs, the query notebook's table reads
  | 'webAssets'       // importing a web image/font/PDF, uploading an image, icons (/prepare)
  | 'versions'        // version history and restore
  | 'mentions'        // @mention lookup of members
  | 'commentImages'   // screenshots attached to comments
  | 'commentReactions' // account reactions; unavailable in downloaded files
  | 'live';           // the live event stream

/** Aborts a read whose answer nobody wants any more. */
interface RequestOptions { signal?: AbortSignal }

/** The authoring head: GET /api/my/artifacts/<id>, as its browser readers use it. */
export interface ArtifactHead {
  document?: DocumentGraph;
  id: string;
  format?: string;
  /** Conditional-write token for non-document metadata. */
  state?: string;
  title: string | null;
  description?: string | null;
  markup: string | null;
  /** Complete native HTML returned by the original authoring head endpoint. */
  html?: string;
  theme: string | null;
  version: number;
  /** An HTML page's live revision: `html` and `title` hold its regions' unsaved live text at it (lib/artifacts current-page). */
  live?: number;
  /** Head pointer of the edit protocol — every edit this session sends carries it. */
  edit_id: string;
  template?: string | null;
  colorMode?: string | null;
  sharing_revision?: number;
  ancestor_ids?: string[];
  refs?: Array<{ id: string; kind: string; title?: string | null }>;
}

/** The body of an /edits (or /revert) answer, as use-live-edits reads it. */
export interface FlushResponse {
  /** The whole graph: a whole replacement, or an answer that asked for it (`?echo=full`). */
  document?: DocumentGraph;
  /** Otherwise the patch itself, applied at `version - 1`; the editor advances the graph it prepared against. */
  patch?: GraphPatch;
  /**
   * The patch landed on a newer head: the patches of the versions between (each applied at `version - 1`), in order.
   * Absent with `patch` on a newer head: the editor reads the head itself.
   */
  remote_patches?: Array<{ version: number; patch: GraphPatch }>;
  title?: string | null; theme?: string | null; template?: string | null; colorMode?: string | null;
  edit_id: string;
  version: number;
  markup?: string | null;
  error?: string;
  /** The validator's own diagnostics — precise enough for the author to act on. */
  details?: Array<{ message?: string }>;
  source?: string;
  detail?: string;
}

/**
 * A write's answer: the status decides (ok, `identical`, a refusal with
 * diagnostics); the body is `{}` when it was not JSON. A write that never
 * reached the server REJECTS instead — that is the "offline — will retry" path.
 */
export interface EditAnswer { ok: boolean; status: number; body: FlushResponse }

/** A row of history: what changed and when, without the content. */
export interface ArtifactVersionSummary {
  version: number;
  title: string | null;
  description: string | null;
  format: string;
  /** The handle of who made this state, or null (a token, an unnamed account, an older row). */
  by: string | null;
  created_at: string;
}

/** One archived version, with everything needed to RENDER it. */
export interface ArtifactVersionSnapshot {
  /** Authenticated historical authoring graph, when the stored version carries one. */
  document?: DocumentGraph;
  version: number;
  format?: string;
  html: string;
  title?: string | null; description?: string | null;
  markup: string | null;
  meta: {
    template?: string | null;
    theme?: string | null;
    colorMode?: 'light' | 'dark' | null;
    compiledCss?: string | null;
  };
}

/** An image the editor's upload/import doors minted. */
export interface ChosenImage {
  id: string;
  rawUrl?: string;
}
/** A door's answer: the image, or the sentence to show next to what caused the refusal. */
export type ImageChoice = { ok: true; image: ChosenImage } | { ok: false; error: string };

/** A person the @mention pickers offer. */
export interface MemberPerson { user_id: string; username: string; name: string | null }
/** GET /members: `people` answers a `query`; `mentions` is the saved mentions' statuses. */
export interface MembersAnswer {
  people?: MemberPerson[];
  mentions?: Record<string, MembershipStatus>;
}


/**
 * What the live stream delivers. The stream carries PINGS; the frame itself is
 * read with `liveFrame()`, and annotations with `listAnnotations('open')`.
 */
interface LiveHandlers {
  onPresence?: (frame: PresenceFrame) => void;
  /** A head ping (`{editId, version, by}`), parsed; the subscriber validates it. */
  onPing: (ping: ArtifactVersionPing) => void;
  /** A dataset under this document changed (a named `data` frame), parsed. */
  onData: (event: ArtifactDataEvent) => void;
  /** The annotations changed (owner-credentialed connections only). */
  onAnnotations: () => void;
  /** The page came back (visible, online) while the stream still looked alive: check the head with `liveFrame()`. */
  onWake?: () => void;
  /** A gap can hide a membership change, including a revocation that refuses the next connection. */
  onConnectionChange?: () => void;
}

/** A reply and/or a state transition; a reply may carry the comment image staged for it. */
export interface AnnotationActionBody { expected_revision?: number; reply?: string; resolve?: boolean; reopen?: boolean; attachment_id?: string; edit_id?: string }

/** One comment's new text; `expected_revision` is the THREAD revision the editor read (AnnotationWire.revision). */
interface AnnotationEditBody { body: string; expected_revision?: number }

export interface ArtifactBackend {
  /** 'offline' inside a downloaded file. */
  readonly mode: 'online' | 'offline';
  /** The reason a feature is unavailable, for display in place; null when it works. */
  unavailable(feature: BackendFeature): string | null;

  // ── the document ──────────────────────────────────────────────────────────
  /** The editor's load (GET /api/my/artifacts/<id>). Null when refused; rejects when unreachable. */
  load(): Promise<ArtifactHead | null>;
  /** Fresh, access-checked frame URL for another document; null when unavailable. */
  documentFrame(ref: string): Promise<string | null>;
  /** Image upload or web-image import from the editor. Refusals resolve as `{ok:false,error}`. */
  importImage(input: { imageUrl: string } | { file: Blob; name: string }): Promise<ImageChoice>;
  /** History rows (GET /versions). Null when refused. */
  versions(): Promise<ArtifactVersionSummary[] | null>;
  /** One archived version (GET /versions/<n>). Null when refused. */
  version(n: number): Promise<ArtifactVersionSnapshot | null>;
  /** Restore a non-document version on its conditional endpoint (POST /revert). */
  revert(input: { version: number; expectedVersion: number; expectedState: string }): Promise<EditAnswer>;
  /**
   * Subscribe to live changes; returns the unsubscribe. A no-op offline.
   * `since` is the served results' mark (ServedResults.since): the stream first
   * reports every dataset that changed after the page's rows were computed.
   */
  /** Ephemeral platform-owned reader session; null when refused or unavailable. */
  publishPresence(input: PresencePublication): Promise<PresenceIdentity | string | null>;
  live(handlers: LiveHandlers, options?: { since?: string }): () => void;
  /** The complete document a ping announced (GET /a/<id>/events/frame). Null when refused. */
  liveFrame(): Promise<ArtifactLiveEvent | null>;
  /** The runtime's data transport (authenticated online, snapshot offline). */

  // ── comments ──────────────────────────────────────────────────────────────
  /** Every page of annotations with this status; OPEN when `status` is omitted (the server's default). */
  listAnnotations(status?: 'open' | 'resolved', options?: RequestOptions): Promise<AnnotationWire[]>;
  /** Rejects with a BackendRequestError (`signInRequired` for a guest). */
  /** Online only: tells a surface while a comment write waits between automatic retries. */
  watchRetrying?(listener: (retrying: boolean) => void): () => void;
  createAnnotation(body: Record<string, unknown>, idempotencyKey: string): Promise<AnnotationWire>;
  /** A reply may carry one staged comment image (`attachment_id`, with the `edit_id` it was staged against). */
  actOnAnnotation(annotationId: string, body: AnnotationActionBody): Promise<AnnotationWire>;
  /** Optional exact permission hint for comments stored in an offline file. The backend still enforces it on delete. */
  canDeleteLocalAnnotation?(annotationId: string): boolean;
  /**
   * Rewrite the text of one comment this viewer wrote — a thread's first comment or a reply — and answer the
   * thread. Rejects with a BackendRequestError: `annotation_conflict` (409) when the thread moved past
   * `expected_revision`, 404 when the comment is gone or not this viewer's.
   */
  setCommentReaction(commentId: string, body: CommentReactionInput): Promise<AnnotationWire>;
  editAnnotation(commentId: string, body: AnnotationEditBody): Promise<AnnotationWire>;
  /**
   * Optional exact authorship hint for comments held outside a server account (an offline file's own, a local
   * preview's). Online, authorship is the comment's `author.user_id`. The backend still enforces it on edit.
   */
  canEditLocalComment?(comment: AnnotationCommentWire): boolean;
  deleteAnnotation(annotationId: string): Promise<void>;
  uploadCommentImage(form: FormData): Promise<{ id: string }>;
  /** `query` omitted reads the saved mentions' statuses; a string (even '') searches people. Null when refused. */
  members(query?: string, options?: RequestOptions): Promise<MembersAnswer | null>;
  /**
   * An address the browser may load by itself for an image the app serves at `url` (a comment's screenshot, a Markdown
   * image's door), read through this backend's transport; null when refused. Absent, `url` is loaded as it is.
   */
  imageSource?(url: string): Promise<string | null>;
}

/**
 * HOW A BACKEND REACHES THE APP: every request it makes, its live stream, and its images. Absent, the browser's own
 * (`fetch` looked up at call time, `EventSource`, an `<img>` at the address). One carrying an acting role (contracts
 * acting) is ./acting-transport: every one of the three then carries the role, and none falls back to the browser's.
 */
export interface BackendTransport {
  fetch(path: string, init?: RequestInit): Promise<Response>;
  /** The live stream's source for a door's address (lib/http/live-stream). */
  source?: LiveSourceFactory;
  /** See ArtifactBackend `imageSource`. */
  image?(url: string): Promise<string | null>;
  /** The access this transport reads at, in a shared stream's key ('' for the reader's own). */
  key: string;
}

/** Initial reader transport; authoring and comment operations load with their own surfaces. */
export type ReaderArtifactBackend = Pick<ArtifactBackend,'load'|'unavailable'|'live'|'liveFrame'|'publishPresence'|'listAnnotations'>;
