import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

// Walk actual static imports, not filename spelling or bundle-size guesses.
// Dynamic imports are the intended boundary; package internals are irrelevant.
function staticGraph(entry: string) {
  const root = path.resolve(import.meta.dirname, '../..');
  const seen = new Set<string>();
  function visit(file: string) {
    if (seen.has(file)) return;
    seen.add(file);
    const tree = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    for (const node of tree.statements) {
      if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
      if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) continue;
      if (!node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)) continue;
      const name = node.moduleSpecifier.text;
      if (!name.startsWith('.') && !name.startsWith('@/')) continue;
      const target = name.startsWith('@/') ? path.join(root, name.slice(2)) : path.resolve(path.dirname(file), name);
      const resolved = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'].map(ext => target + ext).find(p => /\.[tj]sx?$/.test(p) && existsSync(p));
      if (resolved) visit(resolved);
    }
  }
  visit(path.join(root, entry));
  return [...seen].map(file => path.relative(root, file));
}

it('keeps app pages and the document runtime outside the initial static graph', () => {
  // From the real entry: main.tsx imports App.tsx and the shell modules it runs before it (heal-address, served-frame).
  const graph = staticGraph('solid/main.tsx');
  expect(graph).toContain('solid/App.tsx');
  expect(graph).toContain('solid/components/PageChrome.tsx');
  expect(graph.filter(file => file.startsWith('solid/pages/'))).toEqual([]);
  expect(graph).not.toContain('solid/pages/Document.tsx');
  expect(graph).not.toContain('solid/editor/InPlaceEditor.tsx');
});
