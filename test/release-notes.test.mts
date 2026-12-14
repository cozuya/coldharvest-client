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
  // The release being packed has committed notes (release-notes/X.Y.Z.md, published by release.yml) with the same
  // list. Earlier releases' notes keep the requirements they shipped with.
  const notes = fs.readdirSync(path.join(root, 'release-notes'));
  for (const file of notes) assert.match(file, /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?\.md$/);
  const version = /^export const RELEASE_VERSION = '([^']+)';$/mu.exec(read('scripts/pack-release.mts'))![1]!;
  for (const file of [version + '.md']) {
    assert.ok(notes.includes(file), file);
    assert.ok(
      read(path.join('release-notes', file)).includes(
        `What you need:\n\n${readme.replace(node, '- Node.js 24.12 or later, for the npm install (not for a standalone archive);\n')}\n`
      ),
      file
    );
  }
  // The release's own notes (docs/release.md): the list with Node.js said to be for the npm install only.
  assert.ok(
    read('docs/release.md').includes(
      `What you need:\n\n${readme.replace(node, '- Node.js 24.12 or later, for the npm install (not for a standalone archive);\n')}\nNOTES\n`
    ),
    'docs/release.md'
  );
});
