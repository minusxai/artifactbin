import {describe, expect, it} from 'vitest';
import {artifactIdFromPath, artifactIdFromPathPrefix, artifactIdFromSegment} from '../src/artifact-reference';
import {artifactAddress, artifactReferenceProblem, parseArtifactReference} from '../src/artifact-address';
import {legacyRefAlias, legacyRefScan} from '@artifactbin/contracts/legacy-ref-alias';

describe('artifactIdFromSegment', () => {
  it('takes the id and drops the title decoration', () => {
    expect(artifactIdFromSegment('Ab3xK9')).toBe('Ab3xK9');
    expect(artifactIdFromSegment('Ab3xK9-eating-healthy')).toBe('Ab3xK9');
    expect(artifactIdFromSegment('Ab3xK9012345')).toBe('Ab3xK9012345');
    expect(artifactIdFromSegment('short')).toBeNull();
  });
});

describe('artifactIdFromPath — a reference the user typed', () => {
  it('reads both canonical shapes', () => {
    expect(artifactIdFromPath('/a/Ab3xK9')).toBe('Ab3xK9');
    expect(artifactIdFromPath('/@owner/Ab3xK9-eating-healthy')).toBe('Ab3xK9');
  });

  it('stays strict: the artifact must be the last segment', () => {
    expect(artifactIdFromPath('/@owner/Ab3xK9-eating-healthy/edit')).toBeNull();
    expect(artifactIdFromPath('/a/Ab3xK9/raw')).toBeNull();
  });
});

/**
 * A browser session reports whatever page it is ON, and an artifact's address is
 * a PREFIX of its sub-routes — `/@owner/<id>-<slug>/edit` is what the app
 * redirects an owned document's edit URL to (server/app.ts). The session page
 * list carries `artifact_id`, so the prefix shapes must resolve too.
 */
describe('artifactIdFromPathPrefix — a page a browser is on', () => {
  it('reads the id when the address continues', () => {
    expect(artifactIdFromPathPrefix('/@owner/Ab3xK9-eating-healthy/edit')).toBe('Ab3xK9');
    expect(artifactIdFromPathPrefix('/a/Ab3xK9/raw')).toBe('Ab3xK9');
    expect(artifactIdFromPathPrefix('/a/Ab3xK9012345/edit')).toBe('Ab3xK9012345');
  });

  it('still reads the canonical shapes, and nothing else', () => {
    expect(artifactIdFromPathPrefix('/a/Ab3xK9')).toBe('Ab3xK9');
    expect(artifactIdFromPathPrefix('/@owner/Ab3xK9-eating-healthy')).toBe('Ab3xK9');
    expect(artifactIdFromPathPrefix('/settings/profile')).toBeNull();
    expect(artifactIdFromPathPrefix('/a/short/edit')).toBeNull();
  });
});

describe('parseArtifactReference — the one reference grammar', () => {
  const id = (value: string, use: 'dataset' | 'bytes') => parseArtifactReference(value, use)?.id ?? null;
  it('reads a dataset link by its address, every canonical shape', () => {
    for (const value of ['/a/Ab3xK9', '/a/Ab3xK9-sales-2024', '/@owner/Ab3xK9-sales']) expect(id(value, 'dataset')).toBe('Ab3xK9');
  });
  it('reads bytes at /a/<id>/raw, keeping the query and hash a writer added', () => {
    expect(parseArtifactReference('/a/Ab3xK9/raw', 'bytes')).toEqual({id: 'Ab3xK9', search: '', hash: ''});
    expect(parseArtifactReference('/a/Ab3xK9/raw?w=640&v=9#page=2', 'bytes')).toEqual({id: 'Ab3xK9', search: 'w=640&v=9', hash: '#page=2'});
  });
  it('reads the deprecated ref: alias exactly as the address it stands for', () => {
    expect(parseArtifactReference('ref:Ab3xK9', 'dataset')).toEqual(parseArtifactReference('/a/Ab3xK9', 'dataset'));
    expect(parseArtifactReference('ref:Ab3xK9', 'bytes')).toEqual(parseArtifactReference('/a/Ab3xK9/raw', 'bytes'));
    expect(legacyRefAlias('ref:Ab3xK9', 'bytes')).toBe('/a/Ab3xK9/raw');
    expect(legacyRefAlias('ref:Ab3', 'bytes')).toBeNull();
  });
  it('keeps the two uses apart: a page address is no bytes, bytes are no dataset link', () => {
    expect(id('/a/Ab3xK9', 'bytes')).toBeNull();
    expect(id('/a/Ab3xK9/raw', 'dataset')).toBeNull();
    expect(id('/a/Ab3xK9?x=1', 'dataset')).toBeNull();
    expect(id('/a/Ab3xK9/edit', 'dataset')).toBeNull();
  });
  it('is no reference when absolute, protocol-relative or another path', () => {
    for (const value of ['https://artifactbin.dev/a/Ab3xK9', '//artifactbin.dev/a/Ab3xK9/raw', '/\\host/a/Ab3xK9/raw', './a/Ab3xK9', 'a/Ab3xK9', '/b/Ab3xK9', 'ref:', ''])
      for (const use of ['dataset', 'bytes'] as const) expect(id(value, use)).toBeNull();
  });
  it('says how to write a reference written the wrong way', () => {
    expect(artifactReferenceProblem('https://artifactbin.dev/a/Ab3xK9', 'dataset')).toMatch(/full URL.*\/a\/Ab3xK9$/);
    expect(artifactReferenceProblem('//artifactbin.dev/a/Ab3xK9-sales', 'dataset')).toMatch(/\/a\/Ab3xK9$/);
    expect(artifactReferenceProblem('/a/Ab3xK9/raw', 'dataset')).toMatch(/link the dataset itself, \/a\/Ab3xK9$/);
    expect(artifactReferenceProblem('/a/Ab3xK9', 'bytes')).toMatch(/page, not its bytes: write \/a\/Ab3xK9\/raw$/);
    expect(artifactReferenceProblem('/a/Ab3xK9', 'dataset')).toBeNull();
    expect(artifactReferenceProblem('/a/Ab3xK9/raw', 'bytes')).toBeNull();
    expect(artifactReferenceProblem('https://example.com/cat.png', 'bytes')).toBeNull();
  });
  it('reads a dataset address exactly as artifactIdFromPath does (the grammar it restates)', () => {
    for (const path of ['/a/Ab3xK9', '/a/Ab3xK9/', '/a/Ab3xK9-sales', '/@owner/Ab3xK9-x-y', '/a/Ab3xK9%2Dsales', '/a/short', '/a/Ab3xK9/raw', '/a/%E0%A4%A', '/b/Ab3xK9', '/a/', '/@o/Ab3xK9012345', '/@o/Ab3xK90123456'])
      expect(parseArtifactReference(path, 'dataset')?.id ?? null, path).toBe(artifactIdFromPath(path));
  });
  it('writes the address for a use', () => {
    expect(artifactAddress('Ab3xK9', 'dataset')).toBe('/a/Ab3xK9');
    expect(artifactAddress('Ab3xK9', 'bytes')).toBe('/a/Ab3xK9/raw');
    expect(() => artifactAddress('../x', 'bytes')).toThrow();
  });
});

describe('legacyRefScan — finding the deprecated form in stored text', () => {
  it('finds ids in JSON and HTML, and builds the SQL pattern for named ids', () => {
    expect(legacyRefScan.idsIn('{"a":"<img src=\\"ref:Ab3xK9\\">","memberOf":["ref:Zz9yX8"]}')).toEqual(['Ab3xK9', 'Zz9yX8']);
    expect(legacyRefScan.sqlPattern(['Ab3xK9', 'Ab3xK9012345', '../x'])).toBe('ref:(Ab3xK9(?=[^A-Za-z0-9]|$)|Ab3xK9012345)');
    expect(legacyRefScan.sqlPattern([])).toBe('$^');
    expect(legacyRefScan.sqlNeedle(['Ab3xK9'])).toBe('ref:Ab3xK9');
    expect(legacyRefScan.sqlNeedle(['Ab3xK9', 'Zz9yX8'])).toBe('ref:');
  });
});
