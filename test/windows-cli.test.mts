import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EXIT } from '../src/exit-codes.ts';
import { isWslWindowsPath, wslDriveMountAt, wslDriveMountWithin } from '../src/windows.ts';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const guard = fileURLToPath(new URL('./helpers/network-guard.mjs', import.meta.url));
const preload = (source: string) => 'data:text/javascript,' + encodeURIComponent(source);
const windows = preload(
  "import { registerHooks } from 'node:module';" +
    "Object.defineProperty(process, 'platform', { value: 'win32' });" +
    "registerHooks({ resolve(s, c, next) { if (s === './app.js' || s === './context.js') throw new Error('Started runtime'); return next(s, c); } });"
);
const wslProbe = preload(
  "import child from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';" +
    'child.spawnSync = (binary, args, opts) => {' +
    "  if (!binary.endsWith('System32\\\\wsl.exe') || args.join(' ') !== '--list --quiet' || Object.keys(opts.env).join() !== 'SystemRoot') throw new Error('Unexpected WSL probe');" +
    '  const list = process.env.CH_TEST_WSL_LIST;' +
    "  return list ? { status: 0, stdout: Buffer.from(list, 'utf16le') } : { status: 1, stdout: Buffer.alloc(0) };" +
    '}; syncBuiltinESMExports();'
);

function wslMounts(...paths: string[]) {
  const mountInfo = [
    '1 0 8:1 / / rw - ext4 /dev/sda rw',
    ...paths.map(
      (mount, index) => index + 2 + ' 1 0:72 / ' + mount.replaceAll(' ', '\\040') + ' rw - 9p C: rw,aname=drvfs'
    ),
  ].join('\n');
  return preload(
    "import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module';" +
      'const readFile = fs.readFile;' +
      "fs.readFile = (file, ...options) => file === '/proc/self/mountinfo' ? Promise.resolve(" +
      JSON.stringify(mountInfo) +
      ') : readFile(file, ...options);' +
      'syncBuiltinESMExports();'
  );
}

const mountedDrives = wslMounts('/mnt/c', '/mnt/d');

function run(home: string, args: string[], hooks: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(
    process.execPath,
    ['--import', guard, ...hooks.flatMap((hook) => ['--import', hook]), cli, ...args],
    {
      cwd: home,
      timeout: 15000,
      encoding: 'utf8',
      env: {
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, 'config'),
        XDG_STATE_HOME: path.join(home, 'state'),
        CH_TEST_NETWORK_MARKER: path.join(home, 'network.log'),
        CI: '1',
        ...env,
      },
    }
  );
}

test('native Windows refuses every command before importing the runtime', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ch-win-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const args of [
    [],
    ['--help'],
    ['--version'],
    ['login'],
    ['logout'],
    ['setup'],
    ['go'],
    ['run', 'CH-4'],
    ['target'],
    ['resume'],
    ['close'],
    ['check'],
    ['novelty'],
    ['verify'],
    ['publish'],
    ['publish', 'draft', '00000000-0000-4000-8000-000000000042'],
    ['sync'],
    ['seed', '1'],
    ...['status', 'install', 'remove'].map((action) => ['alias', action]),
    ['--bogus'],
  ]) {
    const result = run(home, args, [windows, wslProbe], { SystemRoot: 'C:\\Windows' });
    assert.equal(result.status, EXIT.unsupportedPlatform, result.stderr || args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /ColdHarvest runs inside WSL on Windows/);
    assert.match(result.stderr, /wsl --install in an administrator PowerShell/);
    assert.match(result.stderr, /Node 24 and pnpm, run pnpm install --frozen-lockfile, then pnpm install:local/);
  }
  assert.deepEqual(await readdir(home), []);
});

test('native Windows detects an installed WSL distribution without forwarding', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ch-wsl-installed-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const result = run(home, ['go'], [windows, wslProbe], {
    SystemRoot: 'C:\\Windows',
    CH_TEST_WSL_LIST: 'Ubuntu\r\n',
  });
  assert.equal(result.status, EXIT.unsupportedPlatform, result.stderr);
  assert.match(result.stderr, /WSL is installed. Open your WSL terminal/);
  assert.match(result.stderr, /pnpm install:local/);
  assert.match(result.stderr, /Run the same command there with coldharvest/);
  assert.doesNotMatch(result.stderr, /wsl --install/);
  const docker = run(home, ['go'], [windows, wslProbe], {
    SystemRoot: 'C:\\Windows',
    CH_TEST_WSL_LIST: 'docker-desktop\r\ndocker-desktop-data\r\n',
  });
  assert.equal(docker.status, EXIT.unsupportedPlatform, docker.stderr);
  assert.match(docker.stderr, /wsl --install/);
  assert.deepEqual(await readdir(home), []);
});

test('WSL identifies Windows-backed custom and bind mounts', () => {
  const mountInfo = [
    '1 0 8:1 / / rw - ext4 /dev/sda rw',
    '2 1 0:72 / /Windows\\040drive rw - 9p C: rw,aname=drvfs;path=C:\\',
    '3 1 0:72 /results /bind rw - 9p C: rw,aname=drvfs;path=C:\\',
    '4 2 8:2 / /Windows\\040drive/linux rw - ext4 /dev/sdb rw',
    '5 1 0:94 / /other rw - 9p none rw,aname=shared',
  ].join('\n');
  assert.equal(wslDriveMountAt('/Windows drive/results', mountInfo), true);
  assert.equal(wslDriveMountAt('/bind/old-results', mountInfo), true);
  assert.equal(wslDriveMountAt('/Windows drive/linux/results', mountInfo), false);
  assert.equal(wslDriveMountAt('/other/files', mountInfo), false);
  assert.equal(wslDriveMountAt('/binding/results', mountInfo), false);
  assert.equal(wslDriveMountAt('/binding/results', ''), undefined);
});

test('WSL drive detection matches the mount root and children', { skip: process.platform !== 'linux' }, async () => {
  const env = { WSL_DISTRO_NAME: 'Fixture' };
  // #114: a fixture mount table, not the host's, whether or not this host has /mnt/c or /mnt/D.
  const table = [
    '1 0 8:1 / / rw - ext4 /dev/sda rw',
    '2 1 0:72 / /mnt/c rw - 9p C: rw,aname=drvfs;path=C:\\',
    '3 1 0:73 / /mnt/D rw - 9p D: rw,aname=drvfs;path=D:\\',
  ].join('\n');
  const options = { mountInfo: async () => table };
  assert.equal(await isWslWindowsPath('/mnt/c', env, options), true);
  assert.equal(await isWslWindowsPath('/mnt/D/a', env, options), true);
  assert.equal(await isWslWindowsPath('/mnt/cache', env, options), false);
  assert.equal(await isWslWindowsPath('/mnt', env, options), false);
  assert.equal(await isWslWindowsPath('/mnt/c/../../home', env, options), false);
});

test('#114: a Linux results folder with a separately Windows-backed subdirectory is refused', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const env = { WSL_DISTRO_NAME: 'Fixture' };
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ch-wsl-within-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const results = path.join(root, 'results folder');
  await mkdir(path.join(results, 'files'), { recursive: true });
  const escaped = (location: string) => location.replaceAll(' ', '\\040');
  const table = [
    '1 0 8:1 / / rw - ext4 /dev/sda rw',
    `2 1 0:72 /runs ${escaped(path.join(results, 'files'))} rw - 9p C: rw,aname=drvfs;path=C:\\`,
  ].join('\n');
  const options = { mountInfo: async () => table };
  assert.equal(wslDriveMountWithin(results, table), true);
  assert.equal(wslDriveMountWithin(path.join(results, 'lean'), table), false);
  assert.equal(wslDriveMountWithin(root + '-other', table), false);
  // A Linux filesystem mounted over the drive at the same point hides it.
  const covered = table + `\n3 2 8:2 / ${escaped(path.join(results, 'files'))} rw - ext4 /dev/sdb rw`;
  assert.equal(wslDriveMountWithin(results, covered), false);
  assert.equal(await isWslWindowsPath(results, env, options), false);
  assert.equal(await isWslWindowsPath(results, env, { ...options, within: true }), true);
  assert.equal(await isWslWindowsPath(path.join(results, 'files', 'solve-1'), env, options), true);
  // A missing folder has nothing mounted below it.
  assert.equal(await isWslWindowsPath(path.join(root, 'missing'), env, { ...options, within: true }), false);
});

test('WSL blocks writes on drive mounts and allows redirected read-only help', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ch-wsl-cwd-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const mountedCwd = preload("process.cwd = () => '/mnt/c';");
  const env = { WSL_DISTRO_NAME: 'Fixture' };
  for (const [args, hooks] of [
    [['login'], [mountedCwd]],
    [['publish', 'draft', '00000000-0000-4000-8000-000000000042'], [mountedCwd]],
    [['alias', 'install'], [mountedCwd]],
    [['go', '/mnt/c/results'], []],
    [['sync', '--path', '/mnt/d/results'], []],
  ] as const) {
    const result = run(home, [...args], [mountedDrives, ...hooks], env);
    assert.equal(result.status, EXIT.setup, result.stderr || args.join(' '));
    assert.match(result.stderr, /WSL Linux filesystem/);
    assert.match(result.stderr, /Change to a Linux directory/);
  }
  // #192: `go --json` still ends with its one-line summary on stdout.
  const json = run(home, ['go', '--json', '/mnt/c/results'], [mountedDrives], env);
  assert.equal(json.status, EXIT.setup, json.stderr);
  assert.equal(json.stdout.split('\n').length, 2);
  const summary = JSON.parse(json.stdout);
  assert.deepEqual([summary.outcome, summary.exitCode, summary.next], ['needs_setup', EXIT.setup, null]);
  assert.match(summary.message, /WSL Linux filesystem.*Change to a Linux directory/);
  // #192 W8: so does `login --no-wait --json`, with how the command ended.
  const login = run(home, ['login', '--no-wait', '--json'], [mountedDrives, mountedCwd], env);
  assert.equal(login.status, EXIT.setup, login.stderr);
  assert.deepEqual(JSON.parse(login.stdout), { outcome: 'failed', exitCode: EXIT.setup });
  assert.match(login.stderr, /Change to a Linux directory/);
  const help = run(home, ['--help'], [mountedDrives, mountedCwd], env);
  assert.equal(help.status, EXIT.ok, help.stderr);
  assert.match(help.stderr, /WSL Linux filesystem/);
  assert.match(help.stdout, /Commands:/);
  assert.deepEqual(await readdir(home), []);
});

test('WSL blocks private account and journal paths before session work', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ch-wsl-private-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const [command, variable] of [
    ['login', 'XDG_CONFIG_HOME'],
    ['resume', 'XDG_STATE_HOME'],
  ] as const) {
    const result = run(home, [command], [mountedDrives], {
      WSL_DISTRO_NAME: 'Fixture',
      [variable]: '/mnt/c/coldharvest-fixture',
    });
    assert.equal(result.status, EXIT.setup, result.stdout + result.stderr);
    assert.match(result.stdout, /private files must live on the WSL Linux filesystem/);
  }
  assert.deepEqual(await readdir(home), []);
});

test('WSL checks the private work mount independently and keeps logout local', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ch-wsl-work-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const workspace = path.join(home, 'state', 'coldharvest', 'local-development', 'launch-work');
  await mkdir(workspace, { recursive: true });
  const mountedWork = wslMounts(workspace);
  const env = { WSL_DISTRO_NAME: 'Fixture' };
  const refused = run(home, ['resume'], [mountedWork], env);
  assert.equal(refused.status, EXIT.setup, refused.stdout + refused.stderr);
  assert.match(refused.stdout, /private files must live on the WSL Linux filesystem/);
  assert.deepEqual(await readdir(home), ['state']);

  const route = run(home, ['check'], [mountedWork], env);
  assert.equal(route.status, EXIT.setup, route.stdout + route.stderr);
  assert.match(route.stdout, /private files must live on the WSL Linux filesystem/);

  const logout = run(home, ['logout'], [mountedWork], { ...env, XDG_STATE_HOME: '/mnt/c/other-state' });
  assert.equal(logout.status, EXIT.ok, logout.stdout + logout.stderr);
  assert.match(logout.stdout, /receipt removed/);
  assert.ok(!(await readdir(home)).includes('network.log'));
});

test('WSL checks native capture and publication roots before provider or account work', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ch-wsl-capture-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const [root, args] of [
    ['route-checks', ['check', '--novelty']],
    ['novelty-checks', ['novelty']],
    ['verification', ['verify']],
    ['publication', ['publish']],
  ] as const) {
    const location = path.join(home, 'state', 'coldharvest', 'local-development', root);
    await mkdir(location, { recursive: true });
    const result = run(home, [...args], [wslMounts(location)], { WSL_DISTRO_NAME: 'Fixture' });
    assert.equal(result.status, EXIT.setup, result.stdout + result.stderr);
    assert.match(result.stdout, /private files must live on the WSL Linux filesystem/);
  }
  assert.deepEqual(await readdir(home), ['state']);
});
