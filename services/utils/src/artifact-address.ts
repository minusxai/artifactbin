import {legacyRefAlias,legacyRefScan} from '@artifactbin/contracts/legacy-ref-alias';
/*
 * The ID and path grammar of ./artifact-reference (contracts ARTIFACT_ID_PATTERN, artifactIdFromPath), restated here
 * rather than imported: the app shell imports that module eagerly, and a lazy chunk importing it too splits it into a
 * chunk of its own that the shell's preload lists then name (scripts/__tests__/shell-size.test.mjs). The utils test
 * pins the two to the same answers.
 */
const ARTIFACT_ID_PATTERN=/^[A-Za-z0-9]{6,12}$/;
const artifactIdFromPath=(path:string):string|null=>{
 const segment=/^\/(?:a|@[^/]+)\/([^/]+)\/?$/.exec(path)?.[1];if(segment===undefined)return null;
 try{return /^([A-Za-z0-9]{6,12})(?:-(.*))?$/.exec(decodeURIComponent(segment))?.[1]??null;}catch{return null;}
};
/**
 * THE ONE ARTIFACT-REFERENCE PARSER: how a page, a comment, a dataset cell or a request names another artifact.
 *
 * - `dataset`: a dataset link's address, root-relative: `/a/<id>`, also `/a/<id>-slug` and `/@handle/<id>-slug`.
 * - `bytes`: an artifact's bytes (an image, a PDF, a file): `/a/<id>/raw`, with an optional query (`?w=640`) and hash.
 *   The server stamps the current version (`?v=`) where it serves the page, so a written `v` is never trusted.
 *
 * A deprecated `ref:<id>` is rewritten to the address it stands for first (@artifactbin/contracts/legacy-ref-alias),
 * so it parses exactly as that address does. Anything else, an absolute URL included, is not a reference: null.
 */
export type ArtifactReferenceUse='dataset'|'bytes';
export interface ArtifactReference {id:string;/** `bytes` only: the query after `/raw`, without `?`. */search:string;/** `bytes` only: `#…` or ''. */hash:string}
const BYTES_ADDRESS=/^\/a\/([A-Za-z0-9]{6,12})\/raw(?:\?([^#]*))?(#.*)?$/;
const ROOTED=/^\/(?![\\/])/;
export function parseArtifactReference(value:string,use:ArtifactReferenceUse):ArtifactReference|null{
 const address=legacyRefAlias(value,use)??value;
 if(!ROOTED.test(address))return null;
 if(use==='bytes'){const match=BYTES_ADDRESS.exec(address);return match?{id:match[1]!,search:match[2]??'',hash:match[3]??''}:null;}
 if(/[?#]/.test(address))return null;
 const id=artifactIdFromPath(address);return id?{id,search:'',hash:''}:null;
}

/** Whether a value is written as an artifact reference at all (`/a/…`, or the deprecated form), well formed or not:
 * one that does not parse names no artifact and is never fetched as a URL. */
export function looksLikeArtifactReference(value:string):boolean{
 return legacyRefScan.shaped(value)||/^\/a\//.test(value);
}

/** The address a writer gives a reference: `/a/<id>` for a dataset link, `/a/<id>/raw` for bytes. */
export function artifactAddress(id:string,use:ArtifactReferenceUse):string{
 if(!ARTIFACT_ID_PATTERN.test(id))throw new Error('Invalid artifact ID');
 return `/a/${id}${use==='bytes'?'/raw':''}`;
}

/**
 * Why a value written where a reference goes names an artifact the wrong way, or null: an absolute or `//host`
 * address (references are root-relative, so they work on every host a page is served from), a page's address where
 * its bytes are loaded, or its bytes where a dataset is linked.
 */
export function artifactReferenceProblem(value:string,use:ArtifactReferenceUse):string|null{
 const absolute=/^(?:[a-z][a-z\d+.-]*:)?\/\/[^/?#]*(\/[^]*)?$/i.exec(value)?.[1];
 if(use==='dataset'&&absolute){const id=parseArtifactReference(absolute,'dataset')?.id??parseArtifactReference(absolute,'bytes')?.id;if(id)return `${value} is a full URL: link the dataset by its address on this site, /a/${id}`;}
 if(use==='dataset'){const id=parseArtifactReference(value,'bytes')?.id;if(id)return `${value} names the dataset's bytes: link the dataset itself, /a/${id}`;}
 if(use==='bytes'){const id=parseArtifactReference(value,'dataset')?.id;if(id)return `${value} is the artifact's page, not its bytes: write /a/${id}/raw`;}
 return null;
}
