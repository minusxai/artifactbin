/** The publish use cases: what routes, the operations registry and scripts import from lib/publish/publish. */
export { forkArtifact, forkRefusal } from './fork';
export type { ForkOverrides } from './fork';
export { preflightPublication } from './publication-preflight';
export { createArtifactFromBody, refreshAssetsFor, replaceArtifactWithBody } from './requests';
/** The operator migration giving each page its own copy of a file it shares (scripts/migrate-page-file-followers). */
export { splitSharedPageFiles } from './split-files';

/** Trusted offline composition uses the same dependency preparation as normal publication. */
export {preparePublicationBundle} from './bundle';
