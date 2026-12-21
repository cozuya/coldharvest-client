// The packed, installed client against local HTTP fixtures (issue #2 B05): the real `coldharvest` and
// `ch` commands from a disposable npm prefix, run from outside the checkout. A test-only preload
// (via NODE_OPTIONS) points the compiled-in http://127.0.0.1:3030 at a fixture and refuses every other
// connection. Fixtures are synthetic development-login receipts, not real research data.
import { fixtureToolchain } from '../helpers/toolchain.mts';
import { loginReply, configuredHome, assertLoginRequest, noWebsiteReply } from '../helpers/development.mts';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '../../scripts/build.mts';
import { installLayout } from '../../scripts/install-local.mts';
import { packLocal } from '../../scripts/pack-local.mts';
import { npmEnvironment, runNpm } from '../../scripts/package-contents.mts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-installed-go-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const tools = fixtureToolchain(tmp);
const guard = path.join(ROOT, 'test', 'helpers', 'network-guard.mjs');
const layout = installLayout(tools.prefix());
const searchPath = tools.searchPath(layout.binDir);
const elsewhere = path.join(tmp, 'somewhere else');
const hasScript = spawnSync('script', ['--version'], { encoding: 'utf8' }).status === 0;
const ESC = String.fromCharCode(0x1b);
let count = 0;

before(() => {
  fs.mkdirSync(elsewhere);
  const packed = tools.withPath(() => packLocal(path.join(tmp, 'pack')));
  runNpm(
    ['install', '--global', '--prefix', layout.prefix, '--no-audit', '--no-fund', '--prefer-offline', packed.tarball],
    {
      cwd: elsewhere,
      env: { ...npmEnvironment(), PATH: searchPath },
    }
  );
  // 0.1.25: npm runs no install script of ours; the first command adds ch.
  const first = spawnSync(path.join(layout.binDir, 'coldharvest'), ['--help'], {
    cwd: elsewhere,
    env: { PATH: searchPath, HOME: path.join(tmp, 'first-home') },
    encoding: 'utf8',
  });
  assert.equal(first.status, 0, first.stderr);
  assert(fs.existsSync(path.join(layout.binDir, 'ch')), 'the installed shortcut is available');
});

type Reply = (response: http.ServerResponse, body: string) => void;

async function fixture(reply: Reply | null) {
  const requests: string[] = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk;
    });
    request.on('end', () => {
      requests.push(`${request.method} ${request.url} ${request.headers['content-type']} ${body}`);
      if (reply && request.url === '/v2/dev/account-authorization') noWebsiteReply(response);
      else reply?.(response, body);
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

const pong: Reply = (response, body) => {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify(loginReply(body)));
};

// Every connection other than the redirected fixed endpoint is refused and recorded here.
const networkLog = (env: NodeJS.ProcessEnv) => env.CH_TEST_NETWORK_MARKER ?? '';

function environment(port: number, ready = false): NodeJS.ProcessEnv {
  const home = path.join(tmp, `home-${count++}`);
  fs.mkdirSync(home);
  if (ready) configuredHome(home);
  return {
    PATH: searchPath,
    HOME: home,
    NODE_OPTIONS: `--import ${JSON.stringify(guard)}`,
    CH_TEST_BACKEND_PORT: String(port),
    CH_TEST_NETWORK_MARKER: path.join(tmp, `network ${count++}.log`),
  };
}

// Runs an installed command by name from outside the checkout and collects its output.
function installed(command: string, args: string[], port: number) {
  const env = environment(port);
  const child = spawn(command, args, { cwd: elsewhere, env });
  let stdout = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk;
  });
  // 'close' (not 'exit') fires only after the output streams have been fully read.
  const exit = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
  // No other connection was attempted (the guard records and refuses any).
  const noOtherNetwork = () => assert.equal(fs.existsSync(networkLog(env)), false, 'no other connection');
  return { child, exit, stdout: () => stdout, noOtherNetwork };
}

async function until(condition: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('installed coldharvest login saves a validated receipt in an isolated private home', async (t) => {
  const server = await fixture(pong);
  t.after(server.close);
  const run = installed('coldharvest', ['login'], server.port);
  assert.equal(await run.exit, 0, run.stdout());
  assert.match(run.stdout(), /^ColdHarvest — LOCAL DEVELOPMENT\n/);
  assert.match(run.stdout(), /Development receipt saved\.\nLOCAL DEVELOPMENT — not a GitHub session/);
  assert.equal(server.requests.length, 2);
  assert.match(server.requests[0]!, /^POST \/v2\/dev\/account-authorization /);
  assertLoginRequest(server.requests[1]!, true);
  assert.equal(fs.existsSync(path.join(elsewhere, 'results')), false, 'nothing was created');
  run.noOtherNetwork();
});

test('installed ch reports a backend whose MongoDB is not ready', async (t) => {
  const server = await fixture((response) => {
    response.writeHead(503, { 'content-type': 'application/json' });
    response.end(
      '{"protocol":"go-v2","error":{"code":"MONGO_UNAVAILABLE","message":"Local MongoDB is unavailable.","retryAfterSeconds":null,"currentRevision":null},"requestId":"00000000-0000-4000-8000-000000000009"}'
    );
  });
  t.after(server.close);
  const run = installed('ch', ['login'], server.port);
  assert.equal(await run.exit, 4);
  assert.match(
    run.stdout(),
    // #164: the request ID first, so the line that says what happened (or what to do) ends the output.
    /Request ID: 00000000-0000-4000-8000-000000000009\nLocal MongoDB is unavailable\. \(MONGO_UNAVAILABLE\)\n/
  );
  assert.equal(run.stdout().includes('Development receipt saved.'), false);
  run.noOtherNetwork();
});

test('installed ch explains a backend that is not running', async () => {
  const server = await fixture(null);
  const port = server.port;
  await server.close();
  const run = installed('ch', ['login'], port);
  assert.equal(await run.exit, 4);
  assert.match(run.stdout(), /Could not connect to the local backend\.\nEndpoint: http:\/\/127\.0\.0\.1:3030\n/);
  assert.match(run.stdout(), /then retry ch login\./);
  run.noOtherNetwork();
});

test('Ctrl+C (SIGINT) to installed ch aborts the request and exits 130', async (t) => {
  const server = await fixture(null);
  t.after(server.close);
  const run = installed('ch', ['login'], server.port);
  await until(() => server.requests.length === 1);
  (run.child as ChildProcess).kill('SIGINT');
  assert.equal(await run.exit, 130);
  assert.match(run.stdout(), /Cancelled\. No further requests were made\./);
  assert.equal(server.requests.length, 1);
  run.noOtherNetwork();
});

test('installed ch on a terminal shows the spinner and validated development receipt', {
  skip: !hasScript && 'needs util-linux script',
}, async (t) => {
  const server = await fixture((response, body) => setTimeout(() => pong(response, body), 300));
  t.after(server.close);
  const env = { ...environment(server.port, true), TERM: 'xterm-256color' };
  const child = spawn('script', ['-qec', 'stty cols 60 rows 30; ch login', '/dev/null'], { cwd: elsewhere, env });
  let raw = '';
  child.stdout.on('data', (chunk: Buffer) => {
    raw += chunk;
  });
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  const visible = raw.replace(new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, 'g'), '');
  assert.equal(code, 0, visible);
  assert.match(visible, /[◒◐◓◑•oO0] {2}Connecting to local development account… · \d+s/);
  assert.match(visible, /◇ {2}Development receipt saved\./);
  assert(raw.lastIndexOf(`${ESC}[?25h`) > raw.lastIndexOf(`${ESC}[?25l`), 'the cursor is shown again');
  assert.equal(fs.existsSync(networkLog(env)), false, 'no other connection');
});
