// The live-backend target's own flow (pnpm test:live) against local fixtures. The test-only preload
// points the fixed endpoint at a fixture and refuses everything else, so no real backend is touched.
import { fixtureToolchain } from '../helpers/toolchain.mts';
import { loginReply, assertLoginRequest, noWebsiteReply } from '../helpers/development.mts';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '../../scripts/build.mts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-live-flow-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const tools = fixtureToolchain(tmp);
const guard = path.join(ROOT, 'test', 'helpers', 'network-guard.mjs');
const pathGuard = path.join(tmp, 'installed-path-guard.mjs');
fs.writeFileSync(
  pathGuard,
  `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
if (process.argv[1] && fs.realpathSync.native(process.argv[1]).endsWith('/coldharvest/dist/cli.js')) {
  assert(!(process.env.PATH ?? '').split(path.delimiter).includes(path.dirname(process.execPath)),
    'installed login must not reintroduce the ambient directory beside Node');
  fs.writeFileSync(process.env.CH_TEST_TOOLCHAIN_MARKER, 'checked');
}
`
);

let count = 0;
// The live target's own run directories under its private TMPDIR (npm and Node may add caches there).
const leftovers = (dir: string) => {
  try {
    return fs.readdirSync(path.join(dir, `coldharvest-live-check-${process.getuid?.() ?? 'user'}`));
  } catch {
    return [];
  }
};

async function fixture(answer: boolean) {
  const requests: string[] = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk;
    });
    request.on('end', () => {
      requests.push(`${request.method} ${request.url} ${body}`);
      if (!answer) return;
      if (request.method === 'POST' && request.url === '/v2/dev/account-authorization') {
        noWebsiteReply(response);
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(loginReply(body)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// Runs the live target in its own process group (as a terminal would) with a private TMPDIR.
function live(port: number, args: string[] = [], scratch = path.join(tmp, `tmpdir ${count++}`)) {
  fs.mkdirSync(scratch, { recursive: true });
  const marker = path.join(tmp, `network ${count++}.log`);
  const pathMarker = path.join(tmp, `path ${count++}.log`);
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'live-check.mts'), ...args], {
    cwd: tmp,
    detached: true,
    env: {
      ...tools.environment(),
      TMPDIR: scratch,
      NODE_OPTIONS: `--import ${JSON.stringify(guard)} --import ${JSON.stringify(pathGuard)}`,
      CH_TEST_GUARD_SKIP_NPM: '1', // npm may reach its registry/cache; the client may not
      CH_TEST_BACKEND_PORT: String(port),
      CH_TEST_NETWORK_MARKER: marker,
      CH_TEST_TOOLCHAIN_MARKER: pathMarker,
    },
  });
  // Never leave a detached group running if an assertion fails part-way.
  const kill = () => {
    if (!child.pid) return; // never signal group 0, which would be this test runner's own group
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // already gone
    }
  };
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk;
  });
  child.stderr.resume();
  let signal: NodeJS.Signals | null = null;
  const exit = new Promise<number | null>((resolve) =>
    child.on('close', (code, killedBy) => {
      signal = killedBy;
      resolve(code);
    })
  );
  return { child, exit, stdout: () => stdout, scratch, marker, pathMarker, kill, signal: () => signal };
}

test('a development receipt from the installed client passes and records both commits', async (t) => {
  const server = await fixture(true);
  t.after(server.close);
  const backend = path.join(tmp, 'backend checkout');
  fs.mkdirSync(backend);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  spawnSync('git', ['-C', backend, 'init', '-q'], { env });
  spawnSync(
    'git',
    [
      '-C',
      backend,
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'x',
    ],
    { env }
  );
  const run = live(server.port, ['--backend-checkout', backend]);
  t.after(run.kill);
  assert.equal(await run.exit, 0, run.stdout());
  assert.equal(fs.readFileSync(run.pathMarker, 'utf8'), 'checked', 'the installed login guard ran');
  assert.match(run.stdout(), /^Client commit: {2}[0-9a-f]{40}/m);
  assert.match(run.stdout(), /^Backend commit: [0-9a-f]{40}$/m);
  assert.match(run.stdout(), /Development receipt saved./);
  assert.match(run.stdout(), /^LIVE_LOGIN_PASS/m);
  assert.equal(server.requests.length, 2);
  assert.match(server.requests[0]!, /^POST \/v2\/dev\/account-authorization /);
  assertLoginRequest(server.requests[1]!);
  assert.deepEqual(leftovers(run.scratch), [], 'disposable files removed');
  assert.equal(fs.existsSync(run.marker), false, 'no other connection');
});

test('nothing listening is reported as BLOCKED, never as a pass', async (t) => {
  const server = await fixture(true);
  const port = server.port;
  await server.close();
  const run = live(port);
  t.after(run.kill);
  assert.equal(await run.exit, 2);
  assert.equal(fs.existsSync(run.pathMarker), false, 'a blocked target never launched an installed login');
  assert.match(run.stdout(), /^LIVE_BACKEND_BLOCKED: nothing is listening on http:\/\/127\.0\.0\.1:3030\./m);
  assert.equal(run.stdout().includes('LIVE_LOGIN_PASS'), false);
});

test('Ctrl+C stops it at once, and the next run removes what the stopped run left', async (t) => {
  const server = await fixture(false);
  t.after(server.close);
  const run = live(server.port);
  t.after(run.kill);
  // Interrupt while the installed client waits on the silent fixture, after the checkout's build.
  const deadline = Date.now() + 120_000;
  while (server.requests.length === 0) {
    assert(Date.now() < deadline, 'the installed client never sent its request');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(fs.readFileSync(run.pathMarker, 'utf8'), 'checked', 'the interrupted installed login guard ran');
  const started = Date.now();
  assert(run.child.pid, 'the live target is running');
  process.kill(-run.child.pid, 'SIGINT'); // the whole group, as Ctrl+C in a terminal would
  await run.exit;
  assert.equal(run.signal(), 'SIGINT', 'ordinary signal behaviour: it stops immediately');
  assert(Date.now() - started < 5000);
  assert.equal(run.stdout().includes('LIVE_LOGIN_PASS'), false);
  assert.equal(leftovers(run.scratch).length, 1, 'the stopped run left its directory');
  const closed = await fixture(true);
  await closed.close();
  const next = live(closed.port, [], run.scratch); // same TMPDIR, nothing listening
  t.after(next.kill);
  assert.equal(await next.exit, 2);
  assert.match(next.stdout(), /^Removed 1 leftover disposable directory from interrupted runs\.$/m);
  assert.deepEqual(leftovers(run.scratch), []);
});

test('installed PATH guard rejects an ambient Node directory even through an npm bin symlink', () => {
  const root = path.join(tmp, 'path-guard-fixture');
  const bin = path.join(root, 'bin');
  const entry = path.join(root, 'lib/node_modules/coldharvest/dist/cli.js');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(entry, "#!/usr/bin/env node\nconsole.log('synthetic CLI');\n", { mode: 0o700 });
  const command = path.join(bin, 'coldharvest');
  fs.symlinkSync(entry, command);
  const rejectedMarker = path.join(root, 'rejected');
  const rejected = spawnSync(process.execPath, ['--import', pathGuard, command], {
    env: { PATH: path.dirname(process.execPath), CH_TEST_TOOLCHAIN_MARKER: rejectedMarker },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.notEqual(rejected.status, 0, 'the guard must reject a contaminated PATH');
  assert.match(rejected.stderr, /must not reintroduce/);
  assert.equal(fs.existsSync(rejectedMarker), false);
  const acceptedMarker = path.join(root, 'accepted');
  const accepted = spawnSync(process.execPath, ['--import', pathGuard, command], {
    env: tools.environment({ CH_TEST_TOOLCHAIN_MARKER: acceptedMarker }),
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(fs.readFileSync(acceptedMarker, 'utf8'), 'checked');
});
