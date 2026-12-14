import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
/** The README's "What you need" list and the line after it, as one block. */
const readme = /\nWhat you need:\n\n([\s\S]*?\n\nModel use is paid[^\n]*)\n/.exec(read('README.md'))![1]!;
const node = '- Node.js 24.12 or later, for the npm install;\n';

test('#163: the release notes carry the README’s "What you need" list word for word', () => {
  assert.ok(readme.includes(node));
  // The standalone archives' draft notes: the list less Node.js, which the archives carry (at the run block's indent).
  const workflow = read('.github/workflows/standalone.yml').replace(/^ {10}/gm, '');
  assert.ok(workflow.includes(`What you need:\n\n${readme.replace(node, '')}\nNOTES\n`), 'standalone.yml');
  // The release's own notes (docs/release.md): the list with Node.js said to be for the npm install only.
  assert.ok(
    read('docs/release.md').includes(
      `What you need:\n\n${readme.replace(node, '- Node.js 24.12 or later, for the npm install (not for a standalone archive);\n')}\nNOTES\n`
    ),
    'docs/release.md'
  );
});
