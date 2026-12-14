import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fixtureToolchain } from './helpers/toolchain.mts';
import { firstCommand, ensureShortcut } from '../scripts/shortcut.mjs';

function fixture(t: import('node:test').TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-toolchain-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

test('fixture PATH exposes selected tools and separate install prefixes, never their ambient directories', async (t) => {
  const root = fixture(t);
  const tools = fixtureToolchain(root, { pnpm: true });
  assert.equal(await firstCommand('ch', tools.searchPath()), null);
  assert.equal(await firstCommand('coldharvest', tools.searchPath()), null);
  assert.equal(fs.realpathSync(path.join(tools.bin, 'node')), fs.realpathSync(process.execPath));
  const prefixes = [tools.prefix(), tools.prefix()];
  assert.notEqual(prefixes[0], prefixes[1]);
  assert(prefixes.every((prefix) => fs.statSync(path.join(prefix, 'bin')).isDirectory()));
  for (const name of ['node', 'npm', 'pnpm']) {
    const result = spawnSync(name, ['--version'], { env: tools.environment(), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  const archive = new URL('../vendor/coldharvest-contracts-go-v1.4.tgz', import.meta.url);
  const listing = spawnSync('tar', ['-tzf', fileURLToPath(archive)], { env: tools.environment(), encoding: 'utf8' });
  assert.equal(listing.status, 0, listing.stderr);
  assert.match(listing.stdout, /package\/package.json/);
  assert.throws(() => tools.searchPath('.'), /absolute case-owned/);
});

test('a copied running Node beside incompatible ch still creates an uncontaminated toolchain', (t) => {
  const root = fixture(t);
  const host = fixtureToolchain(root, { pnpm: true });
  const ambient = path.join(root, 'ambient tools');
  fs.mkdirSync(ambient);
  const node = path.join(ambient, 'node');
  fs.copyFileSync(process.execPath, node, fs.constants.COPYFILE_FICLONE);
  fs.chmodSync(node, 0o700);
  const alien = path.join(ambient, 'ch');
  const bytes = '#!/bin/sh\nexit 37\n';
  fs.writeFileSync(alien, bytes, { mode: 0o700 });
  const identity = fs.statSync(alien);
  const script = path.join(root, 'probe.mjs');
  fs.writeFileSync(
    script,
    `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fixtureToolchain } from ${JSON.stringify(new URL('./helpers/toolchain.mts', import.meta.url).href)};
const tools = fixtureToolchain(${JSON.stringify(root)}, ${JSON.stringify({ npm: host.npm, pnpm: host.pnpm })});
assert.equal(process.execPath, ${JSON.stringify(node)});
assert.equal(tools.node, process.execPath);
assert.equal(spawnSync('ch', [], {env:tools.environment()}).error?.code, 'ENOENT');
assert.equal(spawnSync('node', ['-p', 'process.execPath'], {env:tools.environment(),encoding:'utf8'}).stdout.trim(), process.execPath);
assert.equal(spawnSync('npm', ['--version'], {env:tools.environment()}).status, 0);
tools.close();
assert.equal(fs.existsSync(tools.root), false);
console.log('isolated');
`
  );
  const result = spawnSync(node, [script], {
    env: { ...process.env, PATH: ambient },
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'isolated');
  assert.equal(fs.readFileSync(alien, 'utf8'), bytes);
  assert.equal(fs.statSync(alien).ino, identity.ino);
  assert.equal(fs.statSync(alien).mode, identity.mode);
});

test('explicit foreign commands remain visible to real shortcut ownership checks and are never executed', async (t) => {
  const root = fixture(t);
  const tools = fixtureToolchain(root, { packageManagers: false });
  const foreign = path.join(root, 'foreign');
  fs.mkdirSync(foreign);
  const marker = path.join(root, 'executed');
  const alien = path.join(foreign, 'ch');
  fs.writeFileSync(alien, `#!/bin/sh\ntouch ${quote(marker)}\n`, { mode: 0o700 });
  const prefix = tools.prefix();
  const target = path.join(prefix, 'client.js');
  fs.writeFileSync(target, '#!/usr/bin/env node\n', { mode: 0o700 });
  const result = await ensureShortcut({
    binDir: path.join(prefix, 'bin'),
    target,
    pathValue: tools.searchPath(foreign, path.join(prefix, 'bin')),
  });
  assert.equal(result.status, 'conflict');
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.existsSync(path.join(prefix, 'bin', 'ch')), false);
  tools.close();
  assert.equal(fs.existsSync(alien), true);
});

test('temporary pnpm shims retain their basedir and offline/cache configuration without exposing adjacent ch', (t) => {
  const root = fixture(t);
  const host = fixtureToolchain(root, { pnpm: true });
  const temporary = path.join(root, "temporary pnpm 'setup");
  fs.mkdirSync(temporary);
  const shim = path.join(temporary, 'pnpm');
  fs.writeFileSync(shim, `#!/bin/sh\ntest -f "$(dirname "$0")/receipt" || exit 9\nexec ${quote(host.pnpm!)} "$@"\n`, {
    mode: 0o700,
  });
  fs.writeFileSync(path.join(temporary, 'receipt'), 'synthetic');
  fs.writeFileSync(path.join(temporary, 'ch'), '#!/bin/sh\nexit 37\n', { mode: 0o700 });
  const tools = fixtureToolchain(root, { pnpm: shim });
  const env = tools.environment({
    NPM_CONFIG_CACHE: path.join(root, 'offline cache'),
    NPM_CONFIG_OFFLINE: 'true',
    PNPM_HOME: temporary,
  });
  assert.equal(env.PNPM_HOME, temporary);
  assert.equal((spawnSync('ch', [], { env }).error as NodeJS.ErrnoException | undefined)?.code, 'ENOENT');
  const cache = spawnSync('npm', ['config', 'get', 'cache'], { env, encoding: 'utf8' });
  assert.equal(cache.status, 0, cache.stderr);
  assert.equal(cache.stdout.trim(), env.NPM_CONFIG_CACHE);
  assert.equal(spawnSync('npm', ['config', 'get', 'offline'], { env, encoding: 'utf8' }).stdout.trim(), 'true');
  assert.equal(spawnSync('pnpm', ['--version'], { env }).status, 0);
});

test('wrong pnpm pin and invalid npm entries fail closed and remove only their new toolchain', (t) => {
  const root = fixture(t);
  const pnpm = path.join(root, 'pnpm');
  fs.writeFileSync(pnpm, '#!/bin/sh\necho 0.0.0\n', { mode: 0o700 });
  assert.throws(() => fixtureToolchain(root, { pnpm }), /repository pin/);
  assert.throws(() => fixtureToolchain(root, { npm: process.execPath, pnpm }), /ENOENT|npm package entry/);
  assert.deepEqual(fs.readdirSync(root), ['pnpm']);
});

test('synchronous pack PATH scope restores the caller environment on success and failure', (t) => {
  const root = fixture(t);
  const tools = fixtureToolchain(root, { packageManagers: false });
  const original = process.env.PATH;
  assert.equal(
    tools.withPath(() => process.env.PATH),
    tools.searchPath()
  );
  assert.equal(process.env.PATH, original);
  assert.throws(
    () =>
      tools.withPath(() => {
        throw new Error('synthetic pack error');
      }),
    /synthetic pack/
  );
  assert.equal(process.env.PATH, original);
});

test('npm-only fixtures do not resolve or invoke an unrelated pnpm', (t) => {
  const root = fixture(t);
  const ambient = path.join(root, 'ambient');
  fs.mkdirSync(ambient);
  const marker = path.join(root, 'pnpm-ran');
  fs.writeFileSync(path.join(ambient, 'pnpm'), `#!/bin/sh\necho invoked > ${quote(marker)}\nexit 9\n`, { mode: 0o700 });
  const previous = process.env.PATH;
  process.env.PATH = ambient;
  try {
    const tools = fixtureToolchain(root);
    assert.equal(tools.pnpm, undefined);
    assert.equal(fs.existsSync(path.join(tools.bin, 'pnpm')), false);
    assert.equal(spawnSync('npm', ['--version'], { env: tools.environment() }).status, 0);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
});
