// #169: the standalone archive as a user receives it: built for an unreachable https origin, extracted elsewhere and
// run through a `ch` link with no Node on PATH. Only loopback is reached. It needs the pinned Node 24.12.0, so it is
// not in the integration suite (whose current-Node lane runs any 24.x): .github/workflows/standalone.yml runs it on
// each target's runner before packing, and `node --test test/standalone/archive.test.mts` runs it here.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { launcherOnlyPath, packStandalone, toolEnvironment } from '../../scripts/pack-binary.mts';
import { RELEASE_VERSION } from '../../scripts/pack-release.mts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-standalone-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('the standalone archive runs with no Node on PATH and talks only to its origin', async () => {
  const port = await new Promise<number>((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = server.address() as net.AddressInfo;
      server.close(() => resolve(free));
    });
  });
  const origin = `https://127.0.0.1:${port}`;
  const packed = packStandalone(origin, path.join(tmp, 'pack'));
  assert.equal(
    path.basename(packed.archive),
    `coldharvest-${RELEASE_VERSION}-${process.platform}-${process.arch}.tar.gz`
  );
  const place = path.join(tmp, 'somewhere else');
  fs.mkdirSync(place);
  assert.equal(spawnSync('tar', ['-xzf', packed.archive, '-C', place], { env: toolEnvironment() }).status, 0);
  const top = path.join(place, packed.name);
  assert.deepEqual(fs.readdirSync(top).sort(), ['bin', 'lib', 'runtime']);
  assert.deepEqual(fs.readdirSync(path.join(top, 'runtime')).sort(), ['LICENSE', 'node']);
  assert.ok(
    !fs.existsSync(path.join(top, 'lib', 'dist', 'development')),
    'the release package, not the development one'
  );
  // #167: the client knows it runs from an archive, so its update advice is the releases page and not npm. Read from
  // where the files are: true under the archive's own Node, false when another Node runs the same files.
  const installedFrom = (node: string) =>
    spawnSync(
      node,
      [
        '--input-type=module',
        '-e',
        `import(${JSON.stringify(pathToFileURL(path.join(top, 'lib', 'dist', 'context.js')).href)}).then((m) => console.log(m.standaloneInstall()))`,
      ],
      { env: toolEnvironment(), encoding: 'utf8' }
    ).stdout.trim();
  assert.equal(installedFrom(path.join(top, 'runtime', 'node')), 'true');
  assert.equal(installedFrom(process.execPath), 'false');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  fs.symlinkSync(path.join(top, 'bin', 'coldharvest'), path.join(home, 'bin', 'coldharvest'));
  fs.symlinkSync(path.join(top, 'bin', 'coldharvest'), path.join(home, 'bin', 'ch'));
  const env = {
    HOME: home,
    PATH: `${path.join(home, 'bin')}:${launcherOnlyPath(path.join(tmp, 'tools'))}`,
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_STATE_HOME: path.join(home, 'state'),
    XDG_CACHE_HOME: path.join(home, 'cache'),
    NO_COLOR: '1',
    TERM: 'dumb',
  };
  assert.notEqual(spawnSync('/bin/sh', ['-c', 'command -v node'], { env }).status, 0, 'no Node on PATH');
  const ch = (...args: string[]) => {
    const result = spawnSync('ch', args, { env, cwd: home, encoding: 'utf8', timeout: 120_000 });
    return { status: result.status, output: result.stdout + result.stderr };
  };
  assert.deepEqual(ch('--version'), { status: 0, output: `${RELEASE_VERSION}\n` });
  const help = ch('--help');
  assert.equal(help.status, 0, help.output);
  assert.match(help.output, new RegExp(`Service: ${origin.replace(/\./g, '\\.')}$`, 'm'));
  assert.doesNotMatch(help.output, /LOCAL DEVELOPMENT|127\.0\.0\.1:3030/);
  const login = ch('login');
  assert.match(login.output, /Could not connect to ColdHarvest\./);
  assert.match(login.output, new RegExp(`Endpoint: ${origin.replace(/\./g, '\\.')}`));
  const go = ch('go');
  assert.equal(go.status, 3, go.output);
  assert.match(go.output, /Run coldharvest login to begin\./);
  assert.doesNotMatch(login.output + go.output, /\n\s+at /, 'no stack trace');
});
