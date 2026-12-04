import type { DefaultTreeAdapterMap } from 'parse5';
import type { PortableDocument } from './portable-contract';
import type { HtmlJsonObject } from '@artifactbin/contracts/html-page';
export interface HtmlRuntimeConfig {
  /** Server-verified imported source; preserve its annotation invalidation lifecycle. */
  annotationObservation?: 'imported-source-v1';
  pageId: string;
  /**
   * A draft (lib/page-drafts): a reader's own unpublished page on a draft origin. Its `sql` reads the tables it carries
   * (`offline-data`), answered in the frame by the hosted engine (`/af/offline-sql.js`); it keeps the hosted runtime,
   * libraries and components, and its parent relays nothing of a document's.
   */
  draft?: boolean;
  /** A draft's `default:` link names, and whether its embedding app allowed them to read live (through the parent's relay). */
  draftConnections?: readonly string[];
  draftLive?: boolean;
  /** The saved version this page is (annotations anchor to it, presence and reads classify against it). */
  revision: string;
  /**
   * The page's live revision within `revision` (lib/artifacts current-page): served pages hold their regions' unsaved
   * live text, and (revision, live) orders them, so the frame follows live text exactly as it follows versions.
   */
  live?: number;
  /** Source-owned identities, supplied by assembly before author code runs. */
  savedNodeIds?: readonly string[];
  /** A draft's: each identity -> its start tag's [line, column] (1-based) in the source its host sent (a selection's `source`). */
  sourcePositions?: Readonly<Record<string, readonly [number, number]>>;
  /** Every linked name the page declares (its dataset and default-connection links), in source order. */
  backends: readonly string[];
  /** Stored dataset links: their generated roots are flat remote fields (apollo `datasets`). */
  datasets?: readonly string[];
  /** Link name -> the dataset's ID, for invalidation notifications. */
  bindings?: Readonly<Record<string, string>>;
  /** Exact platform origin. Never a credential or a URL carrying one. */
  appOrigin?: string;
  /** Served on a anonymous owner host, unframed: reads go to this page's own host as a signed-out viewer (domain-reads). */
  domainReads?: true;
  /**
   * Served at the document's guest embed origin (`<af-embed>` in another document, server/pages-host), as nobody: no
   * frame door, reader commands, uploads or writes; `sql` reads at its own origin's guest door (./domain-reads), and the
   * core reports the document's height to the embedding page (./embedded-document).
   */
  embedded?: true;
  /**
   * The app's origin where no `appOrigin` is given (a publishing host): where a link to another page opens (an
   * `<af-embed>` card, lib/html-components embed). Never a credential.
   */
  platformOrigin?: string;
  /**
   * With `domainReads`, on a publishing host: each live dataset link's shared revision for this page's guest, taken
   * before the page was sent, so before any of its reads (lib/html-publication `htmlSharedRevisions`). The guest event
   * stream opens with a `data` frame naming every link's revision; only a link whose revision differs from this reads
   * again (domain-reads `followDomainEvents`). A render kept for later carries an older stamp, which only re-reads.
   */
  dataRevisions?: Readonly<Record<string, string>>;
  /** Default publication destination for an unpublished file, never a published association. */
  publishOrigin?: string;
  /**
   * The files the page's publication recorded: the path a script fetches each by (relative to the page) -> where it is
   * read (the page's asset door, or an offline copy's bytes). The core's fetch maps exactly these (./page-fetch).
   */
  files?: Readonly<Record<string, string>>;
  /** The https origins the page declares in `csp-connect`: its core sends a GET to one through the page's fetch door (./page-fetch). */
  connect?: readonly string[];
  /**
   * A served page's runtime modules at their content addresses (RUNTIME_ADDRESS_PREFIX, ./runtime-addresses.server):
   * the core maps each `@afbin/*` runtime specifier there, so the core, its import map, the preload links and every
   * module's bare imports name one address per module. Absent (drafts, exports): the flat RUNTIME_MODULE_PATHS.
   */
  modules?: Readonly<Partial<Record<RuntimeModule, string>>>;
  /** `@afbin/<name>` -> platform library URL, resolved server-side from the page's recorded pins. */
  libraries?: Readonly<Record<string, string>>;
  initialState?: HtmlJsonObject;
  /** The version's script fingerprint (lib/html-autofix scriptFingerprint): equal values run identical code, so a new version may be morphed in place. */
  scriptFingerprint?: string;
  /** What the core sets on <html> at load (D4): the design system, when the page has one, and the default colour mode. The viewer's own choice (`?mx-mode=`, reader messages) wins over `mode`. */
  appearance?: { designSystem?: string; mode: 'light' | 'dark'; lightOnly?: true };
  /** Local preview marker; never an account capability or executable data transport. */
  localPreview?: object;
}
export interface HtmlAssemblyInput {
  html: string;
  /** A hosted reader's trusted presentation tags, applied before the final serialization. */
  decorate?: (document: DefaultTreeAdapterMap['document']) => void;
  config: HtmlRuntimeConfig;
  /** Self-contained classic JS. Runs before every authored script. */
  core: string;
  /** Hosted platform stylesheet (lib/html-systems), linked before authored styles. Omitted offline: exports inline the active system. */
  systemsHref?: string;
  /** The owner's saved design system, which wins over the page's own meta. */
  designSystem?: string | null;
  /** Fresh per-render, page-local admission for generated platform core/importmap only. */
  platformScriptNonce?: string;
  /** Ids in `html` the live composition gave blocks typed since the last save (lib/artifacts current-page): provisional, so left out of savedNodeIds (a comment never anchors to one). */
  unsavedNodeIds?: ReadonlySet<string>;
  /** Author module carried only by portable exports; hosted pages fetch its immutable asset on import. */
  apollo?: string;
  /** Reader module embedded only in self-contained portable exports. */
  reader?: string;
  /** Shared offline chrome, with the same platform components and compiled stylesheet. */
  chrome?: string;
  portableEngine?: string;
  /** `@afbin/collab`, embedded only in portable exports of a page that imports it (read-only there: no network). */
  collab?: string;
  /** `@afbin/state`, embedded in every portable export (the embedded `@afbin/apollo` imports it). */
  state?: string;
  /**
   * `@afbin/offline-sql` (./offline-sql: the SQLite engine and its wasm), embedded only in a portable export that
   * carries `offlineData`. A draft (`config.draft`) loads the same module from its hosted address instead
   * (DRAFT_SQL_ENGINE_PATH); a published page never loads an engine.
   */
  offlineSql?: string;
  /** The rows the downloading reader's `sql` reads through the page (lib/dataset-access offlinePageSqlData), in an offline export; a draft's own CSV tables (`config.draft`). */
  offlineData?: { tables: ReadonlyArray<{ schema: string; name: string; columns: ReadonlyArray<{ name: string; type: string }>; rows: ReadonlyArray<Readonly<Record<string, unknown>>>; file?: string }> };
  /** Canonical source and nonsecret published identity carried by downloaded files. */
  portable?: PortableDocument;
  /** Embedded assets work without a network; connection is a separate explicit capability. */
  /** Portable HTML is emitted as UTF-8 with an early in-document encoding declaration. */
  offline?: boolean;
}

/** Code-only immutable build outputs; never page or viewer configuration. */
export interface HtmlRuntimeAssets { core:string; apollo:string; apolloPath:string; reader:string; readerPath:string; systems?:string; chrome?:string; chromePath?:string; portableEngine?:string; portableEnginePath?:string; morph?:string; morphPath?:string; nativeRegions?:string; nativeRegionsPath?:string; nativeMarkdown?:string; nativeMarkdownPath?:string; collab?:string; collabPath?:string; state?:string; statePath?:string; offlineSql?:string;
 /** The document host module (lib/html-reader/host-shell) at /af/host.js: a shell's, never a page's, so it has no RUNTIME_MODULE_PATHS entry. */
 host?:string;
 /** The host comments module (solid/document/browser-host-comments) the host module imports when a shell asks for comments. */
 hostComments?:string;
 /** The host code module (lib/markdown/code-block: Prism and its grammars) the host comments module imports by its pinned address. */
 hostCode?:string }
/**
 * D17: the platform runtime's flat public addresses (core: lib/html-page/core-script), strong ETag and `no-cache`. A
 * served page names this build's copies at `/af/v1/runtime/<sha256>/<file>` instead (`modules`), immutable; another
 * digest there answers a redirect to the flat address, so a page open across a deploy reaches the skew guard.
 */
export const RUNTIME_MODULE_PATHS={apolloPath:'/af/apollo.js',readerPath:'/af/reader.js',chromePath:'/af/chrome.js',portableEnginePath:'/af/portable.js',morphPath:'/af/morph.js',nativeRegionsPath:'/af/native-regions.js',nativeMarkdownPath:'/af/native-markdown.js',collabPath:'/af/collab.js',statePath:'/af/state.js'} as const;
/** A runtime module: its key in RUNTIME_MODULE_PATHS without `Path`, and its source in HtmlRuntimeAssets. */
export type RuntimeModule=keyof typeof RUNTIME_MODULE_PATHS extends `${infer Name}Path`?Name:never;
/** The content-addressed runtime modules: `/af/v1/runtime/<sha256 of the bytes>/<flat file name>`. */
export const RUNTIME_ADDRESS_PREFIX='/af/v1/runtime/';
/** A draft's `sql` engine (`@afbin/offline-sql`, ./offline-sql), served for drafts only (lib/page-drafts): no published page maps it. */
export const DRAFT_SQL_ENGINE_PATH='/af/offline-sql.js';
/** `Symbol.for` key under which core records its build id for the lazy modules' skew guard (build.server). */
export const RUNTIME_BUILD_KEY='afbin.runtime-build';
