import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
test('canonical npm bin cannot collide with an unrelated ch bin', () => {
  assert.deepEqual(pkg.bin, { coldharvest: 'dist/cli.js' });
});
test('scaffold is protected from accidental registry publication', () => {
  assert.equal(pkg.private, true);
  assert.equal(pkg.name, 'coldharvest');
});
test('runtime dependencies and development tools use exact pins', () => {
  assert.deepEqual(pkg.bundleDependencies, ['@coldharvest/contracts', 'zod']);
  assert.deepEqual(pkg.dependencies, {
    '@clack/core': '1.6.0',
    '@clack/prompts': '1.9.0',
    '@coldharvest/contracts': 'file:vendor/coldharvest-contracts-go-v2.56.tgz',
    '@xmldom/xmldom': '0.9.12',
    '@zip.js/zip.js': '2.25.0',
    'get-east-asian-width': '1.7.0',
    'github-slugger': '2.0.0',
    'micromark-util-sanitize-uri': '2.0.1',
    parse5: '8.1.1',
    'tar-stream': '3.2.2',
    'remark-gfm': '4.0.1',
    'remark-math': '6.0.0',
    'remark-parse': '11.0.0',
    'remark-rehype': '11.1.2',
    'remark-stringify': '11.0.0',
    unified: '11.0.5',
    zod: '4.6.7',
  });
  assert.deepEqual(pkg.devDependencies, {
    '@biomejs/biome': '2.5.13',
    '@types/hast': '3.0.5',
    '@types/node': '24.13.6',
    '@types/tar-stream': '3.1.5',
    typescript: '7.0.2',
  });
  assert.match(pkg.packageManager, /^pnpm@11\.25\.0\+sha512\.[0-9a-f]{128}$/);
  assert.equal(pkg.engines.node, '>=24.12.0');
});
test('pnpm owns the single committed lockfile', () => {
  assert.equal(existsSync(new URL('../pnpm-lock.yaml', import.meta.url)), true);
  assert.equal(existsSync(new URL('../package-lock.json', import.meta.url)), false);
});
test('package does not include private design, source, or development tooling', () => {
  for (const path of [
    'docs/',
    'src/',
    '.github/',
    'test/',
    '.env',
    'node_modules/',
    'biome.json',
    '.vscode/',
    '.claude/',
    '.codex/',
    'scripts/',
    'scripts/format.mts',
    'scripts/hooks-doctor.mts',
  ]) {
    assert.equal(pkg.files.includes(path), false, path);
  }
  assert.deepEqual(pkg.files, [
    'dist/',
    'scripts/postinstall.mjs',
    'scripts/shortcut.mjs',
    'README.md',
    'LICENSE',
    'NOTICE',
    'vendor/coldharvest-contracts-go-v2.56.tgz',
  ]);
});
test('local packaging commands exist and never publish', () => {
  for (const name of ['pack:local', 'install:local', 'test:integration'])
    assert.equal(typeof pkg.scripts[name], 'string', name);
  for (const script of Object.values(pkg.scripts)) assert.doesNotMatch(script, /\bpublish\b/);
});
