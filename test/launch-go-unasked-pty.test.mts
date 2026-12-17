// #192 W8: `go --yes` and `go --json` never ask a question, on a real pseudo-terminal too. An agent working in a
// terminal could otherwise answer a prompt (the guest notice's Continue accepts the Terms) for the person; instead the
// command stops for them, and only `--accept-terms` accepts.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { EXIT } from '../src/exit-codes.ts';
import { LaunchAccounts, launchAccountFile } from '../src/launch/accounts.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';
import { runInPty } from './helpers/pty.mts';

const href = (file: string) => JSON.stringify(pathToFileURL(path.resolve(file)).href);
// The script ends with CODE=<exit code> and exits 0 itself: a question left waiting for an answer times the run out.
const script = `import { launchCommand } from ${href('src/launch/commands.ts')};
import { LOCAL_DEVELOPMENT } from ${href('src/profile.ts')};
const [home, options] = JSON.parse(process.argv.at(-1));
const env = { TERM: 'xterm', NO_COLOR: '1', HOME: home, XDG_CONFIG_HOME: home + '/config', XDG_STATE_HOME: home + '/state', XDG_DATA_HOME: home + '/data', XDG_CACHE_HOME: home + '/cache' };
const requests = [];
const httpClient = { request: async (url) => { requests.push(url.pathname); throw new Error('This test has no network.'); } };
const code = await launchCommand(
  { kind: 'go', path: null, ...options },
  { invocationCwd: home, commandName: 'ch', version: '0.0.0-test', profile: LOCAL_DEVELOPMENT, env, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr },
  { platform: 'linux', httpClient }
);
process.stdout.write('\\nREQUESTS=' + JSON.stringify(requests) + '\\nCODE=' + code + '\\n');
process.exit(0);
`;

for (const options of [{ yes: true }, { json: true }, { yes: true, json: true }] as const)
  test(`go ${Object.keys(options)
    .map((flag) => '--' + flag)
    .join(' ')} in a terminal asks nothing: a new guest stops for a person to accept the terms`, {
    skip: process.platform === 'win32',
  }, async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-go-unasked-'));
    try {
      const raw = runInPty(script, [JSON.stringify([home, options])], 'CODE=', []);
      const text = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replaceAll('\r', '');
      assert.match(text, new RegExp(`CODE=${EXIT.setup}\\n`), text);
      // Nothing was asked and nothing reached the service: no guest was created.
      assert.doesNotMatch(text, /Continue as a guest\?|Enter Confirm|[│◆◇] +(?:Yes|No)\b/, text);
      assert.match(text, /REQUESTS=\[\]/, text);
      assert.doesNotMatch(text, /accept-terms/, text);
      if ('json' in options) {
        const summary = JSON.parse(text.split('\n').find((line) => line.startsWith('{"format"'))!);
        assert.deepEqual([summary.outcome, summary.action, summary.next], ['needs_terms', 'ask_human', null]);
      } else assert.match(text, /Run ch login to begin\./, text);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

// #192 W8: the sign-in an agent hands to a person (`login --no-wait`, then a plain `login` once it is approved) asks
// nothing either: on a fresh account the contribution consent is left for `go`, which stops for the person.
const login = `import { launchCommand } from ${href('src/launch/commands.ts')};
import { parseArguments } from ${href('src/args.ts')};
import { LOCAL_DEVELOPMENT } from ${href('src/profile.ts')};
const [env, argv] = JSON.parse(process.argv.at(-1));
const requests = [];
const json = (value) => ({ status: 200, body: Buffer.from(JSON.stringify(value)), mediaType: 'application/json', requestIdHeader: null });
const httpClient = { request: async (url, message) => {
  requests.push(url.pathname);
  const body = JSON.parse(Buffer.from(message.body).toString());
  if (url.pathname === '/v2/dev/account-authorization')
    return json({ deviceCode: 'chd_' + 'A'.repeat(43), userCode: 'BCDFGHJK', verificationUri: 'http://127.0.0.1:3030/cli/authorize', verificationUriComplete: 'http://127.0.0.1:3030/cli/authorize?code=BCDFGHJK&research=account&request=00000000-0000-4000-8000-000000000001', interval: 1, expiresIn: 600 });
  // The person approved the code in their browser.
  if (url.pathname === '/v2/dev/account-login')
    return json({ login: { protocol: 'go-v2', idempotencyKey: body.idempotencyKey, replayed: false, kind: 'local_development', participant: { id: '00000000-0000-4000-8000-00000000a11c', handle: 'synthetic' }, receipt: 'R'.repeat(43), validUntil: '2100-01-01T00:00:00.000Z', settings: { revision: 1, preferences: { workTypes: ['open_problem'], fields: { selection: 'all_active' }, providers: [], defaultProvider: null, solverSeed: 'unset' } }, capabilities: { adminScout: false } } });
  throw new Error('unexpected request ' + url.pathname);
} };
const parsed = parseArguments(['login', ...argv]);
const code = await launchCommand(parsed.command, { invocationCwd: env.HOME, commandName: 'ch', version: '0.0.0-test', profile: LOCAL_DEVELOPMENT, env, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr }, { platform: 'linux', httpClient });
process.stdout.write('\\nREQUESTS=' + JSON.stringify(requests) + '\\nCODE=' + code + '\\n');
process.exit(0);
`;

test('login --no-wait, then login once it is approved, in a terminal asks nothing and records no consent', {
  skip: process.platform === 'win32',
}, async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-login-unasked-'));
  const env = {
    TERM: 'xterm',
    NO_COLOR: '1',
    HOME: home,
    XDG_CONFIG_HOME: home + '/config',
    XDG_STATE_HOME: home + '/state',
    XDG_DATA_HOME: home + '/data',
    XDG_CACHE_HOME: home + '/cache',
  };
  const plain = (raw: string) => raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replaceAll('\r', '');
  try {
    const handed = plain(runInPty(login, [JSON.stringify([env, ['--no-wait']])], 'CODE=', []));
    assert.match(handed, /Terminal code: BCDFGHJK/, handed);
    assert.match(handed, /REQUESTS=\["\/v2\/dev\/account-authorization"\]\nCODE=0\n/, handed);
    // A question left waiting for an answer would time this run out.
    const finished = plain(runInPty(login, [JSON.stringify([env, []])], 'CODE=', []));
    assert.match(finished, /REQUESTS=\["\/v2\/dev\/account-login"\]\nCODE=0\n/, finished);
    assert.doesNotMatch(finished, /Continue\?|Enter Confirm|[│◆◇] +(?:Yes|No)\b/, finished);
    const account = await new LaunchAccounts(launchAccountFile(env, LOCAL_DEVELOPMENT)).active();
    assert.equal(account?.accountId, '00000000-0000-4000-8000-00000000a11c');
    assert.equal(account?.disclosures.contribution, null);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

// #179: a standalone archive carries its own Node.js, so its guest notice names its own sign-in command, not npx or npm.
test('a standalone archive’s guest notice names its own login command', async (t) => {
  const { launchCommand } = await import('../src/launch/commands.ts');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-go-standalone-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  let out = '';
  const write = (text: string) => void (out += text);
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_STATE_HOME: path.join(home, 'state'),
    XDG_DATA_HOME: path.join(home, 'data'),
    XDG_CACHE_HOME: path.join(home, 'cache'),
  };
  for (const standalone of [true, false]) {
    out = '';
    await launchCommand(
      { kind: 'go', path: null, acceptTerms: true, yes: true } as never,
      {
        invocationCwd: home,
        commandName: 'coldharvest',
        version: '0.0.0-test',
        profile: LOCAL_DEVELOPMENT,
        standalone,
        env,
        stdout: { write },
        stderr: { write },
      },
      {
        platform: 'linux',
        httpClient: {
          request: async () => {
            throw new Error('This test has no network.');
          },
        },
      }
    );
    assert.match(out, /Accepted with --accept-terms\./, out);
    if (standalone) {
      assert.match(out, /create an account at coldharvest\.io, then run `coldharvest login`\./, out);
      assert.doesNotMatch(out, /npx|npm install/, out);
    } else
      assert.match(
        out,
        /then run `npx coldharvest login` \(or `coldharvest login` after `npm install -g coldharvest`\)\./
      );
  }
});
