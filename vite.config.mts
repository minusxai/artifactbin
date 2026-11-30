/**
 * The app's PAGES — a Vite + React SPA (web/), client-rendered behind login,
 * over the JSON the server answers at /api/page/*. Documents are not built
 * here: they are server-rendered by the story runtime's own esbuild bundle.
 */
import path from 'node:path';
import { appFontFaceCss } from './services/app/lib/page-styles/app-font-face-css.mjs';
import type { AppFontFace } from './services/app/lib/page-styles/app-fonts';
import tailwindcss from '@tailwindcss/vite';
import solid from 'vite-plugin-solid';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import { describePrecompression, precompressTree } from './services/app/scripts/precompress.mjs';
import { declaredLucideIcons } from './scripts/lib/cached-solid.mjs';
import { slimEntitiesVite } from './scripts/lib/slim-entities.mjs';

const webRoot = path.resolve(import.meta.dirname, 'services/app/web');
const outDir = path.resolve(import.meta.dirname, 'services/app/dist/web');
/** The build's files are public files: served at /af/app/ (services/app/server/public-files, contracts APP_BUILD_PREFIX). */
const APP_ASSETS_DIR = 'af/app';

/**
 * Brotli/gzip siblings for the content-addressed build (server/content-encoding
 * serves them), written by the build that wrote the files — `emptyOutDir`
 * wipes the tree first, so no sibling survives its source.
 */
const precompressAssets = (): Plugin => {
  let writesFiles = true;
  /** The tree this build writes (`--outDir` included: the shell size guard builds into a temporary one). */
  let builtDir = outDir;
  return {
    name: 'artifactbin-precompress',
    apply: 'build',
    configResolved(config) { writesFiles = config.build.write !== false; builtDir = path.resolve(config.root, config.build.outDir); },
    async writeBundle() {
      if (!writesFiles) return;
      this.info(describePrecompression(path.join(path.relative(import.meta.dirname, builtDir), APP_ASSETS_DIR), await precompressTree(path.join(builtDir, APP_ASSETS_DIR))));
    },
  };
};

/**
 * The shell's @font-face rules, from the generated font manifest
 * (services/app/scripts/copy-assets.mjs → lib/app-fonts). They name the
 * content-addressed /af/fonts files the app server serves immutable — the SAME
 * files a story names — rather than Vite /af/app copies of those bytes, so a
 * document read inside the app fetches each face once.
 */
const FONT_MANIFEST = path.resolve(import.meta.dirname, 'services/app/lib/html-systems/font-manifest.json');
const FONT_MARKER = '/* @app-font-faces */';
const appFontFaces = (): Plugin => ({
  name: 'artifactbin-app-font-faces',
  enforce: 'pre',
  transform(code, id) {
    if (!id.split('?')[0].endsWith('/web/shell.css') || !code.includes(FONT_MARKER)) return null;
    const faces = (JSON.parse(readFileSync(FONT_MANIFEST, 'utf8')) as { app: AppFontFace[] }).app;
    const css = appFontFaceCss(faces);
    return { code: code.replace(FONT_MARKER, css), map: null };
  },
});

/**
 * THE COMPONENT LIBRARY'S CHUNKS (services/app/solid/ui). Left to automatic chunking, every small primitive a
 * different set of lazy pages shares becomes its own request (twelve chunks of 0.3–3.5 KB measured; the reader
 * page alone loaded four). The library's modules that nothing needs at startup go into TWO chunks: `ui-reader`,
 * what the document page (the reader, the page-speed budget's prose page) imports, and `ui`, the rest — one
 * chunk for everything costs the reader the bytes of every workspace primitive (+4.8 KB, measured over the
 * 250 KB prose budget). Each takes the modules its library modules import directly that nothing at startup
 * imports either (an icon, the copy helper): otherwise the chunk would import each from wherever automatic
 * chunking put it — the Check icon sat in the 94 KB JSX-parser chunk. Modules the entry imports stay in the
 * entry, so the shell's startup bytes do not grow, and nothing deeper is captured
 * (`includeDependenciesRecursively: false`), so solid-js and the rest stay where they were.
 */
const UI_MODULE = /[\\/]services[\\/]app[\\/]solid[\\/]ui[\\/][^\\/]+\.tsx?$/;
const READER_SHARED = [
  'solid/document/DocumentChrome.tsx', 'solid/document/DocumentBarActions.tsx',
  'solid/document/comment-access.ts', 'solid/document/reactions.ts',
  'solid/document/create-reader-presence.ts',
  'lib/html-presence/preferences.ts', 'lib/html-presence/reader-session.ts',
  'lib/html-presence/model.ts', 'lib/html-presence/contract.ts',
  'solid/components/TrustedUi.tsx', 'solid/editor/create-live-artifact.ts', 'solid/lib/document-navigation.ts',
  'lib/artifact-backend/reader-http.ts', 'lib/artifact-backend/api.ts', 'lib/annotations/pages.ts', 'lib/http/retry-lazily.ts',
  'lib/islands/trusted-overlay-host.ts', 'lib/story-runtime/document-endpoint.ts', 'lib/document-serving/artifact-pwa.ts',
  'lib/http/login-href.ts', 'lib/document/display-title.ts', 'lib/edit-protocol/index.ts',
];
const isReaderShared = (id: string) => READER_SHARED.some(suffix => id.replaceAll('\\', '/').endsWith('/services/app/' + suffix));
const READER_PAGE = /[\\/]services[\\/]app[\\/]solid[\\/]pages[\\/]Document\.tsx$/;
type ModuleInfoOf = (id: string) => { isEntry: boolean; importers: readonly string[]; dynamicImporters: readonly string[] } | null;
/** Whether `id` is statically imported, directly or not, by a module `reaches` accepts. */
const staticallyImportedBy = (id: string, getModuleInfo: ModuleInfoOf, reaches: (id: string, isEntry: boolean) => boolean): boolean => {
  const seen = new Set([id]);
  for (const at of seen) {
    const info = getModuleInfo(at);
    if (reaches(at, !!info?.isEntry)) return true;
    for (const importer of info?.importers ?? []) seen.add(importer);
  }
  return false;
};
/**
 * The app entry's small HTTP leaves, which lazy pages import too: left alone, each is a chunk of its own, and the retry
 * door's dynamic import moves the bundler's preload helper out of the entry into a third (+0.6 KB on size target 4,
 * measured). One chunk holds them.
 */
const ENTRY_HTTP = /[\\/]services[\\/]app[\\/]lib[\\/]http[\\/](?:live-stream|retry-lazily)\.ts$|vite[\\/]preload-helper/;
const REFERENCE_GRAMMAR = /services\/(?:utils\/src\/artifact-address|contracts\/src\/legacy-ref-alias|app\/lib\/markdown\/href)\.ts$/;
export const uiChunkName = (id: string, ctx: { getModuleInfo: ModuleInfoOf }): string | null => {
  const getModuleInfo: ModuleInfoOf = (module) => ctx.getModuleInfo(module);
  const info = getModuleInfo(id);
  // The one artifact-reference grammar travels with lib/markdown's address rules, which load wherever a reference is
  // read: a chunk the shell's preload table already names, never one more (scripts/__tests__/shell-size.test.mjs).
  if (REFERENCE_GRAMMAR.test(id)) return 'href';
  if (ENTRY_HTTP.test(id) && staticallyImportedBy(id, getModuleInfo, (_, isEntry) => isEntry)) return 'http';
  // Every static reader dependency was already required before its frame. Keep those
  // shared leaves together rather than one compressed stream per local/hosted importer.
  if (isReaderShared(id) && !info?.dynamicImporters.length && !staticallyImportedBy(id, getModuleInfo, (_, isEntry) => isEntry) && staticallyImportedBy(id, getModuleInfo, at => READER_PAGE.test(at))) return 'reader';
  const library = UI_MODULE.test(id) || !!info?.importers.some((importer) => UI_MODULE.test(importer));
  // A module some page imports lazily (DocumentSharing's `import('../ui/Select')`) keeps its own chunk: inside
  // a group it would need a namespace object, whose bundler helper lives in the JSX-parser chunk.
  if (!library || info?.dynamicImporters.length || staticallyImportedBy(id, getModuleInfo, (_, isEntry) => isEntry)) return null;
  return staticallyImportedBy(id, getModuleInfo, (at) => READER_PAGE.test(at)) ? 'ui-reader' : 'ui';
};

export default defineConfig({
  root: webRoot,
  // The bare `lucide-solid` import is only the icons the app declares (services/app/solid/lucide-solid.d.ts). Dev ESM
  // would otherwise request every icon in the barrel, overflowing live-session request queues; a build would load and
  // Solid-transform all ~2,000 of them to keep a few dozen (2,671 transforms, 55% of the build's 3.5s, locally), which
  // made the shell size guard the slowest file of its pr fast runner (15.6s on CI). An icon missing from the list fails
  // the build by name, as it fails the type check.
  // markdown-it's `entities` import resolves to lib/markdown's slim decoder (comments read Markdown through it), as in
  // every build that bundles the module.
  plugins: [slimEntitiesVite(), declaredLucideIcons(import.meta.dirname), appFontFaces(), solid({ include: [/\/services\/app\/(?!node_modules\/).*\.(?:tsx|jsx)$/, /\/node_modules\/@solidjs\/router\/.*\.jsx$/, /\/node_modules\/lucide-solid\/.*\.jsx$/], hot: false }), tailwindcss(), precompressAssets()],
  resolve: {
    alias: [
      { find: '@', replacement: path.resolve(import.meta.dirname, 'services/app') },
    ],
  },
  build: {
    outDir, assetsDir: APP_ASSETS_DIR, emptyOutDir: true, sourcemap: false, manifest: true,
    rolldownOptions: {
      input: {
        'solid-app': path.join(webRoot, 'solid-app.html'),
      },
      // The shell's /af/fonts files are the app server's (appFontFaces above), never Vite assets.
      external: [/^\/af\/fonts\//],
      output: { codeSplitting: { groups: [{ name: uiChunkName, includeDependenciesRecursively: false }] } },
    },
  },
  server: { middlewareMode: true },
  appType: 'custom',
});
