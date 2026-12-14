// #157: instructions name the command that works where this run was launched: `npx coldharvest` through npx.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchedByNpx, npxCommand, usableCommandName } from '../src/context.ts';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

test('a run through npx is told to type npx coldharvest', async () => {
  const cached = '/home/someone/.npm/_npx/1a2b3c/node_modules/.bin/coldharvest';
  assert.equal(launchedByNpx(cached, {}), true);
  assert.equal(
    launchedByNpx('C:\\Users\\someone\\AppData\\Local\\npm-cache\\_npx\\1a2b\\node_modules\\.bin\\coldharvest', {}),
    true
  );
  // `npm exec` / npx of an installed package: npm says it is executing one.
  const npm = { npm_command: 'exec', npm_config_user_agent: 'npm/11.6.2 node/v24.12.0 linux x64 workspaces/false' };
  assert.equal(launchedByNpx('/project/node_modules/.bin/coldharvest', npm), true);
  // Neither a global install nor another package manager's exec is npx.
  assert.equal(launchedByNpx('/usr/local/bin/coldharvest', {}), false);
  assert.equal(
    launchedByNpx('/usr/local/bin/coldharvest', {
      npm_command: 'run-script',
      npm_config_user_agent: npm.npm_config_user_agent,
    }),
    false
  );
  assert.equal(
    launchedByNpx('/project/node_modules/.bin/coldharvest', {
      npm_command: 'exec',
      npm_config_user_agent: 'pnpm/11.25.0 npm/? node/v24.12.0',
    }),
    false
  );
  assert.equal(launchedByNpx(undefined, {}), false);
  // npm's variables are inherited by whatever an npx-started program runs: an installed command stays itself.
  assert.equal(launchedByNpx('/usr/local/bin/ch', npm), false);
  // Only npm's cache layout counts, not any directory named `_npx`.
  assert.equal(launchedByNpx('/opt/_npx/bin/coldharvest', {}), false);
  assert.equal(await usableCommandName(cached, '/usr/bin'), 'npx coldharvest');
  assert.equal(await usableCommandName('/usr/local/bin/coldharvest', '/usr/bin'), 'coldharvest');
});

test('c#160: npm exec is recognized by npm_execpath when the user agent is customized', () => {
  const local = '/project/node_modules/.bin/coldharvest';
  const execpath = '/usr/lib/node_modules/npm/bin/npm-cli.js';
  assert.equal(
    launchedByNpx(local, { npm_command: 'exec', npm_config_user_agent: 'corp-proxy/1', npm_execpath: execpath }),
    true
  );
  assert.equal(
    launchedByNpx(local, { npm_command: 'exec', npm_execpath: '/usr/lib/node_modules/npm/bin/npx-cli.js' }),
    true
  );
  // Another package manager's exec, whatever it calls itself, is not npm.
  assert.equal(
    launchedByNpx(local, {
      npm_command: 'exec',
      npm_config_user_agent: 'pnpm/11',
      npm_execpath: '/opt/pnpm/bin/pnpm.cjs',
    }),
    false
  );
  assert.equal(launchedByNpx(local, { npm_command: 'run-script', npm_execpath: execpath }), false);
});

test('c#160: from npx, instructions name the package npx was given: a local file by its absolute path', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'ch-npx-spec-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = (key: string, dependency?: unknown) => {
    const dir = path.join(root, 'cache', '_npx', key);
    mkdirSync(path.join(dir, 'node_modules', '.bin'), { recursive: true });
    if (dependency !== undefined)
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { coldharvest: dependency } }));
    return path.join(dir, 'node_modules', '.bin', 'coldharvest');
  };
  // `npx ./coldharvest-0.1.0.tgz` from <root>/work: npm records the file relative to its cache entry.
  assert.equal(
    npxCommand(entry('a', 'file:../../../release/coldharvest-0.1.0.tgz')),
    `npx file:${path.join(root, 'release', 'coldharvest-0.1.0.tgz')}`
  );
  assert.equal(
    npxCommand(entry('b', 'file:../../../My Builds/coldharvest-0.1.0.tgz')),
    `npx 'file:${path.join(root, 'My Builds', 'coldharvest-0.1.0.tgz')}'`
  );
  // The registry's package, by version, range or tag.
  for (const [key, spec] of Object.entries({ c: '^0.1.0', d: '0.1.0', e: 'latest' }))
    assert.equal(npxCommand(entry(key, spec)), 'npx coldharvest');
  assert.equal(npxCommand(entry('f', 'github:cozuya/coldharvest-client')), 'npx github:cozuya/coldharvest-client');
  // Never printed: a download with credentials or a signed query, or a location with terminal control characters.
  for (const [key, spec] of Object.entries({
    i: 'https://user:secret@example.org/coldharvest-0.1.0.tgz',
    j: 'https://ghp_token@github.com/cozuya/coldharvest-client.git',
    k: 'https://downloads.example.org/coldharvest-0.1.0.tgz?X-Amz-Signature=abc',
    l: 'file:../../../evil\u001b]0;title\u0007.tgz',
    m: 'file:../../../line\nbreak.tgz',
    n: 'file:../../../\u202Egpj.tgz',
  }))
    assert.equal(npxCommand(entry(key, spec)), 'npx coldharvest', spec);
  // Nor any web download (an entitlement token can sit in its path), nor a location with an invisible or separator
  // character the terminal would not show as written.
  for (const [key, spec] of Object.entries({
    o: 'https://dl.cloudsmith.io/AbCdEf0123456789/org/repo/raw/coldharvest-0.1.0.tgz',
    p: 'git+ssh://git@github.com/cozuya/coldharvest-client.git',
    s: 'https:/downloads.example.org/coldharvest-0.1.0.tgz?sig=abc',
    t: 'git+https:/example.org/private.git',
    q: 'file:../../../line\u2028sep.tgz',
    r: 'file:../../../vs\uFE0F.tgz',
  }))
    assert.equal(npxCommand(entry(key, spec)), 'npx coldharvest', spec);
  // Unreadable or unexpected: the published name.
  assert.equal(npxCommand(entry('g')), 'npx coldharvest');
  assert.equal(npxCommand(entry('h', 7)), 'npx coldharvest');
  assert.equal(npxCommand('/project/node_modules/.bin/coldharvest'), 'npx coldharvest');
});

test('the built command launched from an npx cache names npx coldharvest in its instructions', {
  skip: process.platform === 'win32',
}, (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'ch-npx-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, '_npx', '1a2b3c', 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  symlinkSync(cli, path.join(bin, 'coldharvest'));
  const home = path.join(root, 'home');
  mkdirSync(home);
  const run = spawnSync(process.execPath, [path.join(bin, 'coldharvest')], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_STATE_HOME: path.join(home, '.local/state'),
      NO_COLOR: '1',
    },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Run `npx coldharvest login` to begin\./);
});

test('c#160: the npx command named for a local package file runs it again with real npm', {
  skip:
    (process.platform === 'win32' ||
      spawnSync('npm', ['--version']).status !== 0 ||
      spawnSync('npx', ['--version']).status !== 0) &&
    'npm and npx are not available',
}, (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'ch-npx-real-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = path.join(root, 'My Builds');
  mkdirSync(pkg);
  writeFileSync(
    path.join(pkg, 'package.json'),
    JSON.stringify({ name: 'coldharvest', version: '0.0.0-npx', bin: { coldharvest: 'cli.js' } })
  );
  writeFileSync(path.join(pkg, 'cli.js'), '#!/usr/bin/env node\nconsole.log(process.argv[1]);\n', { mode: 0o755 });
  const env = { ...process.env, npm_config_cache: path.join(root, 'cache'), npm_config_update_notifier: 'false' };
  const packed = spawnSync('npm', ['pack', '--silent'], { cwd: pkg, encoding: 'utf8', env });
  assert.equal(packed.status, 0, packed.stderr);
  const work = path.join(root, 'work');
  mkdirSync(work);
  // npm resolves a relative package file against its project folder (the nearest one with a package.json), not the
  // current folder: one here makes `work` that folder, as a participant's project would be.
  writeFileSync(path.join(work, 'package.json'), '{}');
  // Offline: npm installs the local file into its npx cache and runs its bin; nothing is fetched.
  const npx = (spec: string) => spawnSync('npx', ['--offline', '--yes', spec], { cwd: work, encoding: 'utf8', env });
  const first = npx('../My Builds/coldharvest-0.0.0-npx.tgz');
  assert.equal(first.status, 0, first.stderr);
  const named = npxCommand(first.stdout.trim());
  assert.match(named, /^npx 'file:\/.*\/My Builds\/coldharvest-0\.0\.0-npx\.tgz'$/);
  // The named command, as a shell would pass it, runs the same package from any folder.
  const again = spawnSync('npx', ['--offline', '--yes', named.slice("npx '".length, -1)], {
    cwd: root,
    encoding: 'utf8',
    env,
  });
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout.trim(), /_npx[\\/][^\\/]+[\\/]node_modules[\\/]\.bin[\\/]coldharvest$/);
});
