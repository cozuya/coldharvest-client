// The built CLI's development login (issue #5 B02): exit statuses, signals, and the terminal
// spinner. The CLI always targets its compiled-in http://127.0.0.1:3030; a test-only preload points
// that one connection at a local fixture and refuses any other outbound connection.
import { fixtureToolchain } from './helpers/toolchain.mts';
import {
  loginReply,
  configuredHome,
  assertLoginRequest,
  settingsReply,
  sessionReply,
  noWebsiteReply,
} from './helpers/development.mts';
import { createHash } from 'node:crypto';
import {
  researchErrorStatus,
  researchOperations,
  registryWorkTypeSchema,
  registryFieldSchema,
  registryProviderSchema,
} from '@coldharvest/contracts/go-v2';
import { fixtureId } from '@coldharvest/contracts/go-v2/fixtures';
import { LAUNCH_CONTRIBUTION_VERSION } from '../src/launch/commands.ts';
import { DEVELOPMENT_TERMS_VERSION as TERMS_VERSION } from '../src/profile.ts';
import { harnesses } from '../src/launch/harness-setup.ts';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'dist', 'cli.js');
const redirect = path.join(root, 'test', 'helpers', 'network-guard.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-go-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const tools = fixtureToolchain(tmp, { packageManagers: false });
// #134: setup reads each enabled harness's version; the isolated PATH has synthetic ones at the versions setup
// offers, so no install is offered (and nothing from the host is found).
const harnessBin = path.join(tmp, 'harness-bin');
fs.mkdirSync(harnessBin);
for (const [name, version] of [
  ['codex', `codex-cli ${harnesses.openai.minimum}`],
  ['claude', `${harnesses.anthropic.minimum} (Claude Code)`],
])
  fs.writeFileSync(path.join(harnessBin, name!), `#!/bin/sh\necho '${version}'\n`, { mode: 0o755 });
const basePath = tools.searchPath(harnessBin);
const ESC = String.fromCharCode(0x1b);
const hasScript = spawnSync('script', ['--version'], { encoding: 'utf8' }).status === 0;
let count = 0;

// Server PG1: the hosted service's refusal before launch, as it words it.
const prelaunchWords =
  "ColdHarvest isn't open yet. Until launch only the operator's account can sign in; public results stay readable at coldharvest.io.";

async function fixture(mode: 'pong' | 'hang') {
  const requests: string[] = [];
  // Client-go E: new guests the service refuses over their Terms version (PROTOCOL_UNSUPPORTED) before it accepts one.
  // `bareGuest`: a new guest has the service's real defaults, no provider access (cozuya/coldharvest launch auth).
  // `prelaunch`: the hosted service before launch (server PG1) refuses every guest, every login and every
  // authenticated request with one 403 FORBIDDEN in its own words.
  const control = { refuseGuests: 0, throttleGuests: 0, bareGuest: false, prelaunch: false };
  const bare = <T extends { settings: { preferences: object } }>(reply: T): T =>
    control.bareGuest
      ? {
          ...reply,
          settings: {
            ...reply.settings,
            preferences: { ...reply.settings.preferences, providers: [], defaultProvider: null },
          },
        }
      : reply;
  let closed = 0;
  let acknowledged: ReturnType<typeof settingsReply>['settings'] | undefined;
  const content = new Map<string, Buffer>();
  const entry = (record: { key: string }) => {
    const bytes = Buffer.from(JSON.stringify(record)),
      id = fixtureId(100 + content.size);
    content.set(id, bytes);
    return {
      key: record.key,
      record: { id, sha256: createHash('sha256').update(bytes).digest('hex'), byteLength: bytes.byteLength },
    };
  };
  const registries = researchOperations.registries.response.parse({
    protocol: 'go-v2',
    nextCursor: null,
    workTypes: [
      entry(
        registryWorkTypeSchema.parse({
          key: 'open_problem',
          label: 'Open problem',
          status: 'active',
          definition: 'Synthetic work type.',
        })
      ),
    ],
    fields: [
      entry(
        registryFieldSchema.parse({
          id: fixtureId(99),
          key: 'mathematics',
          label: 'Mathematics',
          aliases: [],
          parentIds: [],
          status: 'active',
        })
      ),
    ],
    providers: ['anthropic', 'openai'].map((key) =>
      entry(
        registryProviderSchema.parse({
          key,
          label: key === 'openai' ? 'OpenAI' : 'Anthropic',
          status: 'active',
          accessModes: ['subscription', 'api_key'],
        })
      )
    ),
  });
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk;
    });
    request.on('end', () => {
      requests.push(`${request.method} ${request.url} ${body}`);
      if (mode === 'pong') {
        setTimeout(() => {
          const url = new URL(request.url!, 'http://fixture.invalid');
          if (
            control.prelaunch &&
            (['/v2/dev/guest', '/v2/dev/login'].includes(url.pathname) || request.headers.authorization)
          ) {
            response.writeHead(researchErrorStatus.FORBIDDEN, { 'content-type': 'application/json' });
            response.end(
              JSON.stringify({
                protocol: 'go-v2',
                requestId: fixtureId(902),
                error: { code: 'FORBIDDEN', message: prelaunchWords, currentRevision: null, retryAfterSeconds: null },
              })
            );
          } else if (request.method === 'POST' && url.pathname === '/v2/dev/account-authorization') {
            noWebsiteReply(response);
          } else if (request.method === 'GET' && url.pathname === '/v2/registries') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify(registries));
          } else if (request.method === 'GET' && /^\/v2\/artifacts\/[^/]+\/content$/.test(url.pathname)) {
            const bytes = content.get(url.pathname.split('/')[3]!);
            assert(bytes, 'only referenced registry content is requested');
            const start = Number(url.searchParams.get('offset')),
              length = Number(url.searchParams.get('bytes'));
            response.writeHead(200, { 'content-type': 'application/octet-stream' });
            response.end(bytes.subarray(start, start + length));
          } else if (request.method === 'POST' && url.pathname === '/v2/settings') {
            const reply = settingsReply(body);
            acknowledged = reply.settings;
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify(reply));
          } else if (request.method === 'POST' && url.pathname === '/v2/dev/guest' && control.refuseGuests > 0) {
            control.refuseGuests--;
            response.writeHead(researchErrorStatus.PROTOCOL_UNSUPPORTED, { 'content-type': 'application/json' });
            response.end(
              JSON.stringify({
                protocol: 'go-v2',
                requestId: fixtureId(900),
                error: {
                  code: 'PROTOCOL_UNSUPPORTED',
                  message:
                    'Update the ColdHarvest CLI to continue: a new guest must accept the current Terms of Use, which this version does not show.',
                  currentRevision: null,
                  retryAfterSeconds: null,
                },
              })
            );
          } else if (request.method === 'POST' && url.pathname === '/v2/dev/guest' && control.throttleGuests > 0) {
            // C2: the hosted rehearsal's new-guest budget, as the service words it; its wait is past this client's.
            control.throttleGuests--;
            response.writeHead(researchErrorStatus.RATE_LIMITED, {
              'content-type': 'application/json',
              'retry-after': '3552',
            });
            response.end(
              JSON.stringify({
                protocol: 'go-v2',
                requestId: fixtureId(901),
                error: {
                  code: 'RATE_LIMITED',
                  message: 'Too many new guest installs from this address. Sign in, or retry later',
                  currentRevision: null,
                  retryAfterSeconds: 3552,
                },
              })
            );
          } else if (request.method === 'POST' && url.pathname === '/v2/dev/guest') {
            // #157: a guest login answers as a development login does.
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify(bare(loginReply(body, false, true))));
          } else if (request.method === 'GET' && url.pathname === '/v2/novelty/lanes') {
            // go-v2.55: setup asks for the lanes to check whether a Claude subscription includes Mythos 5.2. None are
            // offered here, so the check is skipped and no provider is called (automated suites make no provider calls).
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ protocol: 'go-v2', lanes: [] }));
          } else if (request.method === 'GET' && url.pathname === '/v2/session') {
            const reply = bare(sessionReply(false));
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify(acknowledged ? { ...reply, settings: acknowledged } : reply));
          } else {
            assert.equal(`${request.method} ${url.pathname}`, 'POST /v2/dev/login');
            const reply = loginReply(body);
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify(acknowledged ? { ...reply, settings: acknowledged } : reply));
          }
        }, 300);
      }
    });
  });
  server.on('connection', (socket) => socket.on('close', () => closed++));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    control,
    closed: () => closed,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function env(port: number, extra: NodeJS.ProcessEnv = {}) {
  const marker = path.join(tmp, `network ${count++}.log`);
  const home = path.join(tmp, `home-${count++}`);
  fs.mkdirSync(home);
  if (extra.TERM) configuredHome(home);
  return {
    marker,
    env: { PATH: basePath, HOME: home, CH_TEST_BACKEND_PORT: String(port), CH_TEST_NETWORK_MARKER: marker, ...extra },
  };
}

function exited(child: import('node:child_process').ChildProcess) {
  // 'close' (not 'exit') fires only after the output streams have been fully read.
  return new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
}

async function until(condition: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('the built CLI logs in to the fixed endpoint with a validated development receipt', async (t) => {
  const server = await fixture('pong');
  t.after(server.close);
  const { env: childEnv, marker } = env(server.port);
  const child = spawn(process.execPath, ['--import', redirect, cli, 'login'], { cwd: tmp, env: childEnv });
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk;
  });
  assert.equal(await exited(child), 0);
  assert.equal(
    stdout,
    [
      'ColdHarvest — LOCAL DEVELOPMENT',
      'Connecting to local development account…',
      'Development receipt saved.',
      'LOCAL DEVELOPMENT — not a GitHub session',
      'Account: synthetic-developer',
      'Run coldharvest setup in an interactive terminal to configure providers and disclosures.',
      '',
    ].join('\n')
  );
  assert.equal(server.requests.length, 2);
  assert.match(server.requests[0]!, /^POST \/v2\/dev\/account-authorization /);
  assertLoginRequest(server.requests[1]!);
  assert.equal(fs.existsSync(marker), false, 'no other connection was attempted');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`${signal} during the request aborts it promptly and exits 130`, async (t) => {
    const server = await fixture('hang');
    t.after(server.close);
    const child = spawn(process.execPath, ['--import', redirect, cli, 'login'], {
      cwd: tmp,
      env: env(server.port).env,
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk;
    });
    const exit = exited(child);
    await until(() => server.requests.length === 1);
    const started = Date.now();
    child.kill(signal);
    assert.equal(await exit, 130);
    assert(Date.now() - started < 2000, 'prompt');
    assert.match(stdout, /Cancelled\. No further requests were made\.\n$/);
    await until(() => server.closed() > 0);
    assert.equal(server.requests.length, 1, 'no follow-up request');
  });
}

// Runs the CLI on a pseudo-terminal; `input` is typed into it after the fixture sees the request.
async function tty(
  port: number,
  { input = '', extra = {} as NodeJS.ProcessEnv } = {},
  server?: { requests: string[] }
) {
  const command = `stty cols 60 rows 30; exec '${process.execPath}' --import '${redirect}' '${cli}' login`;
  const child = spawn('script', ['-qec', command, '/dev/null'], {
    cwd: tmp,
    env: { ...env(port, { TERM: 'xterm-256color' }).env, TERM: 'xterm-256color', ...extra },
  });
  let raw = '';
  child.stdout.on('data', (chunk: Buffer) => {
    raw += chunk;
  });
  const exit = exited(child);
  if (input && server) {
    await until(() => server.requests.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 200)); // let the spinner draw
    child.stdin.write(input);
  }
  return { code: await exit, raw: raw.replace(/\r/g, '') };
}

function cursorRestored(raw: string) {
  return raw.lastIndexOf(`${ESC}[?25h`) > raw.lastIndexOf(`${ESC}[?25l`);
}

test('on a terminal the spinner runs during the request and ends on a durable line', {
  skip: !hasScript && 'needs util-linux script',
}, async (t) => {
  const server = await fixture('pong');
  t.after(server.close);
  const result = await tty(server.port);
  assert.equal(result.code, 0, result.raw);
  const visible = result.raw.replace(new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, 'g'), '');
  assert.match(
    visible,
    /[◒◐◓◑•oO0] {2}Connecting to local development account… · \d+s/,
    'the shared status region was drawn'
  );
  assert.match(visible, /◇ {2}Development receipt saved.\n/, 'the request collapsed to one durable step line');
  assert(cursorRestored(result.raw), 'the cursor is shown again');
  const plain = await tty(server.port, { extra: { NO_COLOR: '1' } });
  assert.equal(plain.code, 0);
  assert.equal(new RegExp(`${ESC}\\[[0-9;]*m`).test(plain.raw), false, 'NO_COLOR: no colour sequences');
});

test('Ctrl+C on a terminal cancels the request, restores the cursor, and exits 130', {
  skip: !hasScript && 'needs util-linux script',
}, async (t) => {
  const server = await fixture('hang');
  t.after(server.close);
  const result = await tty(server.port, { input: String.fromCharCode(3) }, server);
  assert.equal(result.code, 130, result.raw);
  const lines = result.raw.replace(new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, 'g'), '').replace(/\n│ {2}/g, ' ');
  assert.match(lines, /■ {2}Connecting to local development account · request cancelled/);
  assert(cursorRestored(result.raw));
  assert.equal(result.raw.includes('Development receipt saved.'), false);
  assert.equal(server.requests.length, 1);
});

test('interactive setup masks keys, records both modes/default, and repeats neither disclosure on login', {
  skip: !hasScript && 'needs util-linux script',
  timeout: 15000,
}, async (t) => {
  const server = await fixture('pong');
  t.after(server.close);
  const childEnv = env(server.port).env; // fresh account with no acknowledgements
  const command = `stty cols 80 rows 40; exec '${process.execPath}' --import '${redirect}' '${cli}' login`;
  const child = spawn('script', ['-qec', command, '/dev/null'], {
    cwd: tmp,
    env: { ...childEnv, TERM: 'xterm-256color' },
  });
  t.after(() => child.kill('SIGKILL'));
  let raw = '';
  child.stdout.on('data', (chunk: Buffer) => {
    raw += chunk;
  });
  const exit = exited(child);
  async function answer(prompt: string, input: string) {
    await until(() => raw.includes(prompt));
    child.stdin.write(input);
  }
  await answer('Contribute under this policy?', '\u001b[D\r');
  // #156 (B2): provider access is asked first. Anthropic subscription on; OpenAI subscription off; OpenAI API key on.
  await answer('Which providers do you want to use', ' \u001b[B\u001b[B \u001b[B \r');
  // #157: the only active work type is chosen without a question.
  await answer('Where should we look by default', '\r');
  await answer('Which provider should be the default?', '\u001b[B\r'); // OpenAI -> Anthropic
  // #156 (H8): the prompt names the command this run was invoked by, not a `ch` it may not have.
  assert.match(raw, /This provider solves problems for coldharvest go/);
  assert.match(raw, /Claude Code · Anthropic subscription/);
  assert.match(raw, /Codex · OpenAI subscription/);
  assert.match(raw, /OpenAI API key · billed per use/);
  const key = 'synthetic-terminal-secret';
  await answer('Enter your OpenAI API key.', `${key}\r`);
  await answer('Acknowledge this advisory?', '\u001b[D\r');
  await answer('run a novelty check automatically?', '\r');
  await answer('run a Lean check automatically?', '\r');
  assert.equal(await exit, 0, raw);
  // go-v2.55: the Anthropic subscription's Mythos check found no route to run on, so nothing was dispatched.
  assert.match(
    raw
      .replace(new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, 'g'), '')
      .replace(/[│\r\n]+/g, ' ')
      .replace(/\s+/g, ' '),
    /Whether your Claude plan includes Mythos 5\.2 was not checked; the last answer stands\./
  );
  // #157: setup no longer asks where go looks or about the solver seed: the seed inventory, and on.
  assert.doesNotMatch(raw, /Where go looks|solver seed/);
  assert(!raw.includes(key), 'password is never echoed');
  assert.match(
    raw
      .replace(new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, 'g'), '')
      .replace(/[│\r\n]+/g, ' ')
      .replace(/\s+/g, ' '),
    // The go-v2 notice (owner's wording): everything the research produces is public, nothing stays private.
    /Everything a run uses and produces is archived and public by default: its exact prompts and model inputs, any hint or target description you type, findings, ratings, and partial or failed results with their files \(the website does not show the prompts ColdHarvest supplies\)\. Your provider credentials stay on this machine, and no credential is ever uploaded as research\./
  );
  assert.match(raw, /about \$30/);
  const state = JSON.parse(
    fs.readFileSync(path.join(childEnv.HOME!, '.config/coldharvest/local-development/launch-accounts.json'), 'utf8')
  );
  const account = state.accounts[0];
  // The choices were saved at the service, and its acknowledged settings are what the account now holds.
  const saves = server.requests.filter((request) => request.startsWith('POST /v2/settings '));
  assert.equal(saves.length, 1);
  const saved = JSON.parse(saves[0]!.slice('POST /v2/settings '.length));
  assert.deepEqual(saved.settings.change.providers, [
    { provider: 'anthropic', mode: 'subscription' },
    { provider: 'openai', mode: 'api_key' },
  ]);
  assert.deepEqual([saved.settings.change.defaultProvider, saved.settings.change.solverSeed], ['anthropic', 'on']);
  assert.deepEqual(account.settings.preferences.providers, saved.settings.change.providers);
  assert.equal(account.keys.openai, key);
  assert.equal(account.targetSource, undefined);
  const refresh = spawn(process.execPath, ['--import', redirect, cli, 'login'], { cwd: tmp, env: childEnv });
  let output = '';
  refresh.stdout.on('data', (chunk: Buffer) => {
    output += chunk;
  });
  assert.equal(await exited(refresh), 0);
  // The API-key route has its key on this machine and its notice accepted: the stored setup is ready, and
  // this second login repeats neither notice.
  assert.match(output, /Stored setup is ready/);
  assert(!output.includes('$30'));
  assert(!output.includes('Contribute under'));
  assert(!output.includes(key));
  assert.equal(server.requests.filter((request) => request.startsWith('POST /v2/dev/login ')).length, 2);
  assert.equal(server.requests.filter((request) => request.startsWith('GET /v2/registries ')).length, 1);
  assert.equal(server.requests.filter((request) => request.startsWith('GET /v2/novelty/lanes ')).length, 1);
  assert.equal(
    server.requests.length,
    11,
    'two authorization probes, two logins, one settings, one registry page, four content reads and one lanes read'
  );
});

test('#157: a signed-out first go shows the anonymous notice and cancel contacts nothing; setup shows it for a new guest', {
  skip: !hasScript && 'needs util-linux script',
  timeout: 20000,
}, async (t) => {
  const server = await fixture('pong');
  t.after(server.close);
  const childEnv = env(server.port).env;
  const accountsFile = path.join(childEnv.HOME!, '.config/coldharvest/local-development/launch-accounts.json');
  const visible = (raw: string) =>
    raw
      .replace(new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, 'g'), '')
      .replace(/[│\r\n]+/g, ' ')
      .replace(/\s+/g, ' ');
  const start = (command: string) => {
    const child = spawn(
      'script',
      [
        '-qec',
        `stty cols 100 rows 40; exec '${process.execPath}' --import '${redirect}' '${cli}' ${command}`,
        '/dev/null',
      ],
      { cwd: tmp, env: { ...childEnv, TERM: 'xterm-256color' } }
    );
    t.after(() => child.kill('SIGKILL'));
    const io = { raw: '', exit: exited(child) };
    child.stdout.on('data', (chunk: Buffer) => {
      io.raw += chunk;
    });
    const answer = async (prompt: string, input: string) => {
      await until(() => io.raw.includes(prompt)).catch(() => {
        throw new Error(`No "${prompt}" in: ${visible(io.raw)}`);
      });
      child.stdin.write(input);
    };
    return { io, answer };
  };
  // Cancel: nothing is sent and nothing is saved.
  const cancelled = start('go');
  await cancelled.answer('Continue as a guest?', '\u001b[C\r');
  assert.equal(await cancelled.io.exit, 3, cancelled.io.raw);
  assert.match(
    visible(cancelled.io.raw),
    /Your runs are public\. Until you sign in they are shown as \"anonymous\": create an account at coldharvest\.io, then run `npx coldharvest login` \(or `coldharvest login` after `npm install -g coldharvest`\)\. Research uses your selected subscription or API access\. Everything a run uses and produces is archived and public by default: its exact prompts and model inputs, any hint or target description you type, findings, ratings, and partial or failed results with their files \(the website does not show the prompts ColdHarvest supplies\)\. Your provider credentials stay on this machine, and no credential is ever uploaded as research\. By continuing, you accept the Terms of Use at coldharvest\.io\/terms and the Privacy Policy at coldharvest\.io\/privacy\./
  );
  assert.match(visible(cancelled.io.raw), /Nothing was started/);
  assert.doesNotMatch(cancelled.io.raw, /Start as a guest or sign in/);
  assert.equal(server.requests.length, 0, server.requests.join('\n'));
  assert.equal(
    fs.existsSync(accountsFile) ? JSON.parse(fs.readFileSync(accountsFile, 'utf8')).guest : undefined,
    undefined
  );
  // #156 E2-5: a signed-out `target` (admin-only) is refused before the notice, and contacts nothing.
  const target = start('target');
  assert.equal(await target.io.exit, 3, target.io.raw);
  assert.match(visible(target.io.raw), /This command isn't available yet\. Use \S+ go \(or \S+ go --choose/);
  assert.doesNotMatch(target.io.raw, /Continue\?|Your runs are public/);
  assert.equal(server.requests.length, 0, server.requests.join('\n'));
  // #179 (owner decision): publishing is for administrators, and a guest never is one: signed out, `publish` and its
  // route check are refused the same way, naming nothing else.
  for (const command of ['publish', 'check --publish']) {
    const refused = start(command);
    assert.equal(await refused.io.exit, 3, refused.io.raw);
    assert.match(visible(refused.io.raw), /This command isn't available\./);
    assert.doesNotMatch(refused.io.raw, /Continue\?|Your runs are public|login/);
  }
  assert.equal(server.requests.length, 0, server.requests.join('\n'));
  // Client-go E: a new guest the service refuses over its Terms version says to update, and its attempt is retired, so
  // the next accepted notice sends a new request instead of repeating the refused one.
  server.control.refuseGuests = 1;
  const refused = start('setup');
  await refused.answer('Continue as a guest?', '\r');
  assert.notEqual(await refused.io.exit, 0, refused.io.raw);
  // C2: in the service's own words, then how to update.
  assert.match(
    visible(refused.io.raw),
    /Update the ColdHarvest CLI to continue: a new guest must accept the current Terms of Use, which this version does not show\. To update: rebuild this checkout from the latest main, then run the command again\./
  );
  assert.doesNotMatch(visible(refused.io.raw), /PROTOCOL_UNSUPPORTED/);
  assert.equal(JSON.parse(fs.readFileSync(accountsFile, 'utf8')).guest, undefined);
  // C2: a refused new-guest budget says what the service said (a stop is added), and when to try again.
  server.control.throttleGuests = 1;
  const throttled = start('setup');
  await throttled.answer('Continue as a guest?', '\r');
  assert.notEqual(await throttled.io.exit, 0, throttled.io.raw);
  assert.match(
    visible(throttled.io.raw),
    /Too many new guest installs from this address\. Sign in, or retry later\. Try again in about 60 minutes, or sign in: \S+ login\./
  );
  assert.doesNotMatch(visible(throttled.io.raw), /did not authorize|limiting requests from this client/);
  // C6: a rerun inside the window is answered from the kept hold, in the same words, without a request.
  const guestPosts = () => server.requests.filter((request) => request.startsWith('POST /v2/dev/guest ')).length;
  const before = guestPosts();
  const held = start('setup');
  await held.answer('Continue as a guest?', '\r');
  assert.notEqual(await held.io.exit, 0, held.io.raw);
  assert.match(
    visible(held.io.raw),
    /Sign in, or retry later\. Try again in about 60 minutes, or sign in: \S+ login\./
  );
  assert.equal(guestPosts(), before);
  // The window passes (the hold is a file in the profile state's service-holds folder).
  const holds = (fs.readdirSync(childEnv.HOME!, { recursive: true }) as string[]).filter((file) =>
    /(?:^|\/)service-holds\/[0-9a-f]{32}\.json$/.test(file)
  );
  assert.equal(holds.length, 1);
  fs.rmSync(path.join(childEnv.HOME!, holds[0]!));
  // Client-go E: an explicit setup that starts a new guest shows the notice too, since its Continue accepts the
  // Terms of Use; that also gives the contribution consent, which setup then does not ask again.
  const accepted = start('setup');
  await accepted.answer('Continue as a guest?', '\r');
  // The stored OpenAI subscription stays selected; Anthropic's subscription is added.
  await accepted.answer('Which providers do you want to use', ' \r');
  await accepted.answer('Where should we look by default', '\r');
  await accepted.answer('Which provider should be the default?', '\r');
  assert.equal(await accepted.io.exit, 0, accepted.io.raw);
  assert.match(
    visible(accepted.io.raw),
    /By continuing, you accept the Terms of Use at coldharvest\.io\/terms and the Privacy Policy at coldharvest\.io\/privacy\./
  );
  assert.doesNotMatch(visible(accepted.io.raw), /Contribute under this policy\?/);
  // #157: with one active work type there is no work type question, and every field stays selected.
  assert.doesNotMatch(accepted.io.raw, /Work types? to research/);
  assert.doesNotMatch(visible(accepted.io.raw), /check automatically/);
  const guestLogins = server.requests
    .filter((request) => request.startsWith('POST /v2/dev/guest '))
    .map((request) => JSON.parse(request.slice('POST /v2/dev/guest '.length)));
  assert.equal(guestLogins.length, 3);
  // The new guest is requested with the Terms version the notice accepted, under a new key after the refusal. A
  // throttled request is not refused for good: its attempt is kept and sent again as it was.
  assert.notEqual(guestLogins[0].idempotencyKey, guestLogins[1].idempotencyKey);
  assert.equal(guestLogins[1].acceptedTermsVersion, TERMS_VERSION);
  assert.deepEqual(guestLogins[2], guestLogins[1]);
  const state = JSON.parse(fs.readFileSync(accountsFile, 'utf8'));
  assert.equal(state.guest.participantId, state.active);
  const guest = state.accounts.find((account: { accountId: string }) => account.accountId === state.active);
  assert.equal(guest.disclosures.contribution, LAUNCH_CONTRIBUTION_VERSION);
  assert.deepEqual(
    [guest.settings.preferences.workTypes, guest.settings.preferences.fields],
    [['open_problem'], { selection: 'all_active' }]
  );
  // The stored row first, the one selected after it.
  assert.deepEqual(guest.settings.preferences.providers, [
    { provider: 'openai', mode: 'subscription' },
    { provider: 'anthropic', mode: 'subscription' },
  ]);
});

test("server PG1: before launch, a new guest and a login are refused in the service's own words", {
  skip: !hasScript && 'needs util-linux script',
  timeout: 20000,
}, async (t) => {
  const server = await fixture('pong');
  t.after(server.close);
  server.control.prelaunch = true;
  const childEnv = env(server.port).env;
  const visible = (raw: string) =>
    raw
      .replace(new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, 'g'), '')
      .replace(/[│\r\n]+/g, ' ')
      .replace(/\s+/g, ' ');
  const start = (command: string) => {
    const child = spawn(
      'script',
      [
        '-qec',
        `stty cols 100 rows 40; exec '${process.execPath}' --import '${redirect}' '${cli}' ${command}`,
        '/dev/null',
      ],
      { cwd: tmp, env: { ...childEnv, TERM: 'xterm-256color' } }
    );
    t.after(() => child.kill('SIGKILL'));
    const io = { raw: '', exit: exited(child) };
    child.stdout.on('data', (chunk: Buffer) => {
      io.raw += chunk;
    });
    const answer = async (prompt: string, input: string) => {
      await until(() => io.raw.includes(prompt)).catch(() => {
        throw new Error(`No "${prompt}" in: ${visible(io.raw)}`);
      });
      child.stdin.write(input);
    };
    return { io, answer };
  };
  const words = new RegExp(prelaunchWords.replace(/[.?()]/g, '\\$&'));
  for (const command of ['go', 'run CH-1', 'login']) {
    const refused = start(command);
    if (command !== 'login') await refused.answer('Continue as a guest?', '\r');
    assert.notEqual(await refused.io.exit, 0, refused.io.raw);
    const shown = visible(refused.io.raw);
    assert.match(shown, words, command);
    assert.doesNotMatch(shown, /FORBIDDEN|did not authorize|Error:|at .*\.js:\d+/, command);
  }
  // Each refusal was the service's answer to a new guest or a login; no research was asked for. The refused guest is
  // one attempt, kept and sent again as it was (the next command, and a login reconciling it first), never a new guest
  // per command.
  assert.deepEqual(
    server.requests.map((request) => request.split(' ').slice(0, 2).join(' ')),
    [
      'POST /v2/dev/guest',
      'POST /v2/dev/guest',
      'POST /v2/dev/guest',
      'POST /v2/dev/account-authorization',
      'POST /v2/dev/login',
    ]
  );
  const guests = server.requests
    .filter((request) => request.startsWith('POST /v2/dev/guest '))
    .map((request) => JSON.parse(request.slice('POST /v2/dev/guest '.length)).idempotencyKey);
  assert.equal(new Set(guests).size, 1);
});

test('#156 (B2): a new guest that cancels its first setup gets every first-run question on its next go', {
  skip: !hasScript && 'needs util-linux script',
  timeout: 20000,
}, async (t) => {
  const server = await fixture('pong');
  t.after(server.close);
  server.control.bareGuest = true;
  const childEnv = env(server.port).env;
  const start = (command: string) => {
    const child = spawn(
      'script',
      [
        '-qec',
        `stty cols 100 rows 40; exec '${process.execPath}' --import '${redirect}' '${cli}' ${command}`,
        '/dev/null',
      ],
      { cwd: tmp, env: { ...childEnv, TERM: 'xterm-256color' } }
    );
    t.after(() => child.kill('SIGKILL'));
    const io = { raw: '', exit: exited(child) };
    child.stdout.on('data', (chunk: Buffer) => {
      io.raw += chunk;
    });
    const answer = async (prompt: string, input: string) => {
      await until(() => io.raw.includes(prompt)).catch(() => {
        throw new Error(`No "${prompt}" in: ${io.raw}`);
      });
      child.stdin.write(input);
    };
    return { io, answer };
  };
  // The first go creates the guest; its setup asks provider access first, and is cancelled there.
  const first = start('go');
  await first.answer('Continue as a guest?', '\r');
  await first.answer('Which providers do you want to use', '\u0003');
  assert.notEqual(await first.io.exit, 0, first.io.raw);
  assert.doesNotMatch(first.io.raw, /Where should we look by default/);
  assert.doesNotMatch(first.io.raw, /check automatically/);
  // The retained guest was never set up: the next go asks access and then fields again, not only what is missing.
  const second = start('go');
  await second.answer('Which providers do you want to use', ' \r');
  await second.answer('Where should we look by default', '\u0003');
  assert.notEqual(await second.io.exit, 0, second.io.raw);
  assert.doesNotMatch(second.io.raw, /check automatically/);
  assert.doesNotMatch(second.io.raw, /Continue\?/);
  assert.equal(server.requests.filter((request) => request.startsWith('POST /v2/settings ')).length, 0);
});

test('interactive decline and cancellation leave the receipt but no consent', {
  skip: !hasScript && 'needs util-linux script',
  timeout: 15000,
}, async (t) => {
  const server = await fixture('pong');
  t.after(server.close);
  for (const [input, expected] of [
    ['\r', 3],
    ['\u0003', 130],
  ] as const) {
    const childEnv = env(server.port).env;
    const child = spawn(
      'script',
      ['-qec', `stty cols 80 rows 40; exec '${process.execPath}' --import '${redirect}' '${cli}' login`, '/dev/null'],
      {
        cwd: tmp,
        env: { ...childEnv, TERM: 'xterm-256color' },
      }
    );
    t.after(() => child.kill('SIGKILL'));
    let raw = '';
    child.stdout.on('data', (chunk: Buffer) => {
      raw += chunk;
    });
    const exit = exited(child);
    await until(() => raw.includes('Contribute under this policy?'));
    child.stdin.write(input);
    assert.equal(await exit, expected, raw);
    const state = JSON.parse(
      fs.readFileSync(path.join(childEnv.HOME!, '.config/coldharvest/local-development/launch-accounts.json'), 'utf8')
    );
    assert.equal(state.accounts[0].disclosures.contribution, null);
    assert(state.accounts[0].receipt);
    assert(cursorRestored(raw));
  }
});
