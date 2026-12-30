import { fixtureToolchain } from './helpers/toolchain.mts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const guard = fileURLToPath(new URL('./helpers/network-guard.mjs', import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'ch-cli-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const tools = fixtureToolchain(tmp, { packageManagers: false });
const run = (args) =>
  spawnSync(process.execPath, ['--import', guard, cli, ...args], {
    encoding: 'utf8',
    timeout: 15000,
    env: {
      PATH: tools.searchPath(),
      HOME: tmp,
      XDG_CONFIG_HOME: path.join(tmp, 'config'),
      XDG_STATE_HOME: path.join(tmp, 'state'),
      CI: '1',
    },
  });
test('the CLI has been built', () => {
  assert.ok(existsSync(cli), 'Run pnpm build before the CLI subprocess tests.');
});
test('help is truthful about this LOCAL DEVELOPMENT build', () => {
  const r = run(['--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^ColdHarvest — LOCAL DEVELOPMENT$/m);
  assert.match(r.stdout, /Select, check novelty, solve independently and critique/);
  for (const action of ['status', 'install', 'remove']) assert.match(r.stdout, new RegExp(`^  alias ${action} `, 'm'));
  const aliasLines = r.stdout.split('\n').filter((line) => line.startsWith('  alias '));
  assert.ok(
    aliasLines.every((line) => !line.includes('|')),
    'alias actions are listed separately'
  );
});
test('the short welcome points to the full command list in --help', () => {
  const bare = run([]);
  const help = run(['--help']);
  assert.equal(bare.status, 0);
  assert.equal(help.status, 0);
  const commands = (text) => new Set([...text.matchAll(/^  ([a-z]+)(?: |$)/gm)].map((match) => match[1]));
  const helpCommands = help.stdout.split('Commands:\n')[1].split('\nOptions:')[0];
  assert.deepEqual(
    commands(helpCommands),
    new Set([
      'login',
      'setup',
      'logout',
      'update',
      'go',
      'run',
      'close',
      'helpers',
      'resume',
      'check',
      'novelty',
      'verify',
      'sync',
      'alias',
    ])
  );
  assert.match(helpCommands, /^  close +Choose an open run to discard, then confirm\.$/m);
  assert.doesNotMatch(helpCommands, /--slot/);
  // #179 (owner decision): publishing is for administrators and is advertised nowhere.
  assert.doesNotMatch(help.stdout, /publish/);
  assert.match(bare.stdout, /coldharvest go: Let ColdHarvest choose a problem/);
  assert.match(bare.stdout, /coldharvest --help: See all commands/);
  assert.doesNotMatch(bare.stdout, /Discard the latest open attempt|Choose an open run to discard|Continue\/stop/);
});

test('version is available without auth or network', () => {
  assert.equal(run(['--version']).stdout.trim(), '0.0.0-dev.0');
});
test('unavailable service and signed-out research commands do not fake success', () => {
  const login = run(['login']);
  assert.equal(login.status, 4);
  assert.match(login.stdout, /Local service request failed/);
  const go = run(['go']);
  assert.equal(go.status, 3);
  assert.match(
    go.stdout,
    process.platform === 'linux' || (process.platform === 'darwin' && process.arch === 'arm64')
      ? /login to begin/
      : /Solves need Linux, WSL2, or Apple silicon macOS/
  );
  const verify = run(['verify', 'CH-40', '--yes']);
  assert.equal(verify.status, 3);
  assert.match(verify.stdout, /login to begin/);
});
test('unknown commands and surplus arguments fail with usage guidance', () => {
  for (const command of [['not-a-command'], ['--bogus'], ['login', 'extra'], ['go', 'a', 'b'], ['alias']]) {
    const r = run(command);
    assert.equal(r.status, 2, command.join(' '));
    assert.match(r.stderr, /--help/);
  }
});
