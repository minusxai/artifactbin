/** Image bindings resolve data, never executable expressions or unchecked URLs. */
import {parseArtifactReference} from '@artifactbin/utils/artifact-reference';
/** Exact uploaded-image reference (`/a/<id>/raw`, the one reference parser); malformed values never become browser
 * requests. */
export const imageReferenceId=(value:unknown):string|null=>typeof value==='string' ? parseArtifactReference(value,'bytes')?.id??null : null;
