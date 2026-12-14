// #169: the standalone archive's parts, without building one (test/standalone/archive.test.mts builds one).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  archiveArgs,
  LAUNCHER,
  launcherOnlyPath,
  linksUnder,
  mergeModules,
  standaloneProblem,
  toolEnvironment,
} from '../scripts/pack-binary.mts';
import { standaloneInstall } from '../src/context.ts';

function scratch(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-standalone-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('a standalone archive is built only with the pinned Node, for a supported target', () => {
  assert.equal(standaloneProblem('v24.12.0', 'linux', 'x64'), null);
  assert.equal(standaloneProblem('v24.12.0', 'darwin', 'arm64'), null);
  assert.match(standaloneProblem('v24.13.0', 'linux', 'x64')!, /must be 24\.12\.0 \(this is v24\.13\.0\)/);
  assert.match(standaloneProblem('v24.12.0', 'win32', 'x64')!, /win32-x64 is not a standalone target/);
  // Intel Macs cannot run solves, so no archive is built for them.
  assert.match(standaloneProblem('v24.12.0', 'darwin', 'x64')!, /darwin-x64 is not a standalone target/);
});

test('the launcher runs the Node and client beside it, through any chain of links', (t) => {
  const root = scratch(t);
  const top = path.join(root, 'with space', 'coldharvest-0.1.0-test');
  for (const part of ['bin', 'runtime', 'lib/dist']) fs.mkdirSync(path.join(top, part), { recursive: true });
  fs.writeFileSync(path.join(top, 'bin', 'coldharvest'), LAUNCHER, { mode: 0o755 });
  // A stand-in Node: it reports what it was given.
  fs.writeFileSync(path.join(top, 'runtime', 'node'), '#!/bin/sh\nprintf "%s\\n" "$0" "$@"\n', { mode: 0o755 });
  fs.mkdirSync(path.join(root, 'bin'));
  fs.symlinkSync(path.join(top, 'bin', 'coldharvest'), path.join(root, 'bin', 'coldharvest'));
  fs.symlinkSync('coldharvest', path.join(root, 'bin', 'ch'));
  fs.symlinkSync(path.join(top, 'bin'), path.join(root, 'linked-bin'));
  // Run by a relative path with CDPATH set, where a plain `cd` would print the directory into the result.
  const runs: [string, string][] = [
    [path.join(top, 'bin', 'coldharvest'), root],
    [path.join(root, 'bin', 'ch'), root],
    ['./ch', path.join(root, 'bin')],
    ['bin/coldharvest', top],
    // A link to the bin directory itself, not to the launcher.
    [path.join(root, 'linked-bin', 'coldharvest'), root],
  ];
  for (const [command, cwd] of runs) {
    const result = spawnSync(command, ['go', 'two words'], {
      encoding: 'utf8',
      cwd,
      env: { PATH: launcherOnlyPath(fs.mkdtempSync(path.join(root, 'tools-'))), CDPATH: top },
    });
    assert.equal(result.status, 0, result.stderr);
    const real = fs.realpathSync(top);
    assert.deepEqual(result.stdout.trimEnd().split('\n'), [
      path.join(real, 'runtime', 'node'),
      path.join(real, 'lib', 'dist', 'cli.js'),
      'go',
      'two words',
    ]);
  }
  // #167: the client the launcher runs knows it is an archive's (its update advice is the releases page, not npm),
  // through a linked Node as well; any other Node running the same files, or another layout, is not.
  const cli = path.join(top, 'lib', 'dist', 'cli.js');
  assert.equal(standaloneInstall(path.join(top, 'runtime', 'node'), cli), true);
  fs.symlinkSync(path.join(top, 'runtime', 'node'), path.join(root, 'linked-node'));
  assert.equal(standaloneInstall(path.join(root, 'linked-node'), cli), true);
  assert.equal(standaloneInstall(process.execPath, cli), false);
  assert.equal(
    standaloneInstall(path.join(top, 'runtime', 'node'), path.join(root, 'elsewhere', 'dist', 'cli.js')),
    false
  );
});

test('production modules join the release package without replacing what it bundles, and no link is carried', (t) => {
  const root = scratch(t);
  const from = path.join(root, 'from');
  const into = path.join(root, 'into');
  for (const [dir, file, text] of [
    [from, 'zod/index.js', 'store'],
    [from, 'unified/index.js', 'unified'],
    [from, '@scope/one/index.js', 'one'],
    [from, '@coldharvest/contracts/index.js', 'store'],
    [from, '.pnpm/lock.yaml', 'state'],
    [into, 'zod/index.js', 'bundled'],
    [into, '@coldharvest/contracts/index.js', 'bundled'],
  ] as const) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  fs.mkdirSync(path.join(from, '.bin'));
  fs.symlinkSync('../unified/index.js', path.join(from, '.bin', 'unified'));
  mergeModules(from, into);
  const read = (file: string) => fs.readFileSync(path.join(into, file), 'utf8');
  assert.equal(read('zod/index.js'), 'bundled');
  assert.equal(read('@coldharvest/contracts/index.js'), 'bundled');
  assert.equal(read('unified/index.js'), 'unified');
  assert.equal(read('@scope/one/index.js'), 'one');
  assert.deepEqual(fs.readdirSync(into).sort(), ['@coldharvest', '@scope', 'unified', 'zod']);
  assert.deepEqual(linksUnder(into), []);
  fs.symlinkSync('/etc', path.join(into, '@scope', 'away'));
  assert.deepEqual(linksUnder(into), [path.join('@scope', 'away')]);
});

test('the archive is written with neutral owners, in each tar dialect', () => {
  assert.deepEqual(archiveArgs('linux', 'a.tar.gz', 'stage', 'name'), [
    '-czf',
    'a.tar.gz',
    '--owner=0',
    '--group=0',
    '--numeric-owner',
    '-C',
    'stage',
    'name',
  ]);
  assert.deepEqual(archiveArgs('darwin', 'a.tar.gz', 'stage', 'name'), [
    '-czf',
    'a.tar.gz',
    '--uid',
    '0',
    '--gid',
    '0',
    '-C',
    'stage',
    'name',
  ]);
});

test('the checking PATH holds only the tools the launcher uses, never a Node', (t) => {
  const tools = launcherOnlyPath(path.join(scratch(t), 'tools'));
  assert.deepEqual(fs.readdirSync(tools).sort(), ['dirname', 'readlink', 'sh']);
  assert.notEqual(spawnSync('/bin/sh', ['-c', 'command -v node'], { env: { PATH: tools } }).status, 0);
});

test('packing ignores inherited tar options', () => {
  const env = toolEnvironment({ PATH: '/bin', TAR_OPTIONS: '--exclude=node_modules', POSIXLY_CORRECT: '1' });
  assert.deepEqual(env, { PATH: '/bin' });
});
