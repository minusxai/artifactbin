/**
 * THE DEPRECATED `ref:` FORM LIVES IN ONE PLACE. services/contracts/src/legacy-ref-alias.ts is the only product source
 * that may understand or produce `ref:<id>`; every reader goes through the one reference parser
 * (@artifactbin/utils/artifact-address) and every writer writes `/a/<id>` or `/a/<id>/raw`.
 *
 * In code, a `ref:` inside a string, template, regular expression or JSX text is refused; comments are not code. In
 * the author skill's prose and examples (Markdown, HTML), `ref:` is refused anywhere: an agent reads all of it.
 * Tests, fixtures and gates keep writing `ref:` on purpose: they prove the alias still works.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../../..');
const ALIAS = 'services/contracts/src/legacy-ref-alias.ts';
const PRODUCT = [
  ...['contracts', 'utils', 'auth', 'browser', 'connectors', 'events', 'sql'].map(name => `services/${name}/src`),
  ...['lib', 'app', 'server', 'solid', 'web', 'src', 'scripts', 'skills'].map(name => `services/app/${name}`),
];
const CODE = /\.(?:[cm]?[jt]sx?)$/;
const PROSE = /\.(?:md|html)$/;
const TOKEN = /(?<![A-Za-z0-9_$-])ref:/;
const isTest = (file: string) => /(?:^|\/)(?:__tests__|testing)\//.test(file) || /\.test\.[cm]?[jt]sx?$/.test(file);

/** The repository's own source (tracked or new, never ignored build output) under the product directories. */
const files = (): string[] => execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...PRODUCT], { cwd: ROOT, encoding: 'utf8' })
  .split('\0').filter(file => file && (CODE.test(file) || PROSE.test(file)) && fs.existsSync(path.join(ROOT, file)));

/** Each `ref:` a code file's strings, templates, regular expressions or JSX text hold, with its line. */
function codeTokens(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /x$/.test(file) ? ts.ScriptKind.TSX : file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isRegularExpressionLiteral(node) || ts.isJsxText(node)) && TOKEN.test(node.getText(source)))
      found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} ${node.getText(source).slice(0, 80)}`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function proseTokens(file: string, text: string): string[] {
  return text.split('\n').flatMap((line, index) => TOKEN.test(line) ? [`${file}:${index + 1} ${line.trim().slice(0, 80)}`] : []);
}

describe('the deprecated ref: alias', () => {
  it('is handled only in its own module', () => {
    const offenders = files().filter(file => file !== ALIAS && !isTest(file)).flatMap(file => {
      const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
      if (!text.includes('ref:')) return [];
      return CODE.test(file) ? codeTokens(file, text) : file.startsWith('services/app/skills/') ? proseTokens(file, text) : [];
    });
    expect(offenders).toEqual([]);
  });

  it('is never what a gate expects the product to answer', () => {
    // Gates run on main only: a gate comparing a reply with `ref:` reddened main after the writers moved to `/a/`.
    const gates = execFileSync('git', ['ls-files', '-z', '--', 'scripts/gates'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(file => CODE.test(file));
    const expecting = /(?:===|!==|toBe\(|toEqual\()\s*[`'"]ref:/;
    expect(gates.flatMap(file => fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n').flatMap((line, index) => expecting.test(line) ? [`${file}:${index + 1}`] : []))).toEqual([]);
  });

  it('catches the shapes it guards against', () => {
    // The check itself: each of these is `ref:` logic, and a comment is not.
    const sample = [
      "const a = value.startsWith('ref:');",
      'const b = /^ref:([A-Za-z0-9]+)$/;',
      'const c = `ref:${id}`;',
      'const d = <p>ref:{id}</p>;',
      '// a comment naming ref:abc is fine',
      'const e = { ref: id, href: "x", xref: 1 };',
    ].join('\n');
    expect(codeTokens('sample.tsx', sample).map(line => line.split(' ')[0])).toEqual(['sample.tsx:1', 'sample.tsx:2', 'sample.tsx:3', 'sample.tsx:4']);
  });
});
