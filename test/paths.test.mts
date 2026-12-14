import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { resolveResultsPath } from '../src/paths.ts';

const cwd = path.resolve('/work/invoked here');

test('relative results paths resolve against the invocation directory', () => {
  assert.equal(resolveResultsPath(cwd, './results/example'), path.join(cwd, 'results', 'example'));
  assert.equal(resolveResultsPath(cwd, '../research/example'), path.resolve(cwd, '..', 'research', 'example'));
  assert.equal(resolveResultsPath(cwd, '.'), cwd);
  assert.equal(resolveResultsPath(cwd, 'math'), path.join(cwd, 'math'), 'a bare word is a directory, not a discipline');
});

test('spaces and literal characters are preserved; absolute paths stand alone', () => {
  assert.equal(resolveResultsPath(cwd, 'my results/run 1'), path.join(cwd, 'my results', 'run 1'));
  assert.equal(resolveResultsPath(cwd, '~/x'), path.join(cwd, '~', 'x'), 'no shell expansion of a quoted tilde');
  const absolute = path.resolve('/elsewhere/out');
  assert.equal(resolveResultsPath(cwd, absolute), absolute);
});

test('resolution is independent of the process working directory', () => {
  const other = path.resolve('/some/other/place');
  assert.equal(resolveResultsPath(other, './r'), path.join(other, 'r'));
  assert.notEqual(resolveResultsPath(cwd, './r'), path.resolve('./r'));
});

test('invalid inputs are rejected rather than guessed', () => {
  assert.throws(() => resolveResultsPath('relative/cwd', 'x'), /absolute/);
  assert.throws(() => resolveResultsPath(cwd, ''), /empty/);
});
