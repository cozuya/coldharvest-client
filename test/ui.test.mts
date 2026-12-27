// Terminal transcript tests for SHELL-01, LOGIN-00 and GO-10P display (issue #2 B03), against the
// built CLI in subprocesses. Real-terminal cases run under util-linux `script`, which provides a PTY.
import { fixtureToolchain } from './helpers/toolchain.mts';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { eastAsianWidth } from 'get-east-asian-width';
import { configuredHome, assertLoginRequest } from './helpers/development.mts';
import { displayPath } from '../src/text.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'dist', 'cli.js');
const guard = path.join(root, 'test', 'helpers', 'ui-linux-host.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-ui-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const tools = fixtureToolchain(tmp, { packageManagers: false });
const ESC = String.fromCharCode(0x1b);
const ANSI = new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, 'g');
const hasScript = spawnSync('script', ['--version'], { encoding: 'utf8' }).status === 0;
// A controlled PATH: Node and the system tools only, never a developer's own `ch` shortcut.
const basePath = tools.searchPath();
let count = 0;

// The fixed local backend: a pong fixture in its own process (these tests block on spawnSync).
const backendLog = path.join(tmp, 'backend-requests.jsonl');
fs.writeFileSync(backendLog, '');
let backend: ChildProcess | undefined;
let backendPort = 0;
before(async () => {
  backend = spawn(process.execPath, [path.join(root, 'test', 'helpers', 'pong-backend.mjs'), backendLog]);
  backendPort = await new Promise<number>((resolve, reject) => {
    backend?.stdout?.once('data', (chunk: Buffer) => resolve(Number(String(chunk).trim())));
    backend?.once('error', reject);
  });
});
after(() => backend?.kill('SIGTERM'));
function backendRequests(): string[] {
  return fs
    .readFileSync(backendLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string);
}

function freshDir(label: string) {
  const dir = path.join(tmp, `${label} ${count++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Runs the built CLI with stdout/stderr redirected to pipes, an isolated home, and only the fixed
// local backend (the pong fixture) reachable.
function run(args: string[], { cwd = freshDir('cwd'), env = {} as NodeJS.ProcessEnv, argv0 = cli } = {}) {
  const home = freshDir('home');
  if (args[0] === 'go') configuredHome(home, path.join(home, 'config'));
  const marker = path.join(tmp, `network ${count++}.log`);
  const requestsBefore = backendRequests().length;
  const result = spawnSync(process.execPath, ['--import', guard, argv0, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: basePath,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, 'config'),
      XDG_DATA_HOME: path.join(home, 'data'),
      XDG_STATE_HOME: path.join(home, 'state'),
      XDG_CACHE_HOME: path.join(home, 'cache'),
      CH_TEST_NETWORK_MARKER: marker,
      CH_TEST_BACKEND_PORT: String(backendPort),
      ...env,
    },
  });
  return {
    ...result,
    home,
    cwd,
    // Any connection other than the fixed local backend, and the bootstrap requests this run made.
    networkAttempts: fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '',
    backendRequests: backendRequests().slice(requestsBefore),
  };
}

// Runs the built CLI on a real pseudo-terminal of the given width.
function runTty(args: string[], { columns = 60, env = {} as NodeJS.ProcessEnv } = {}) {
  const quoted = [process.execPath, '--import', guard, cli, ...args]
    .map((a) => `'${a.replace(/'/g, `'\\''`)}'`)
    .join(' ');
  const home = freshDir('tty-home');
  const accounts = configuredHome(home);
  // The two questions about automatic checks are answered: nobody is at this terminal to answer them.
  fs.writeFileSync(
    path.join(path.dirname(accounts), 'launch-checks.json'),
    JSON.stringify({ novelty: false, verify: false }),
    { mode: 0o600 }
  );
  const result = spawnSync('script', ['-qec', `stty cols ${columns} rows 40; ${quoted}`, '/dev/null'], {
    // A question nobody answers fails the test here instead of holding the whole suite.
    timeout: 60000,
    cwd: freshDir('tty'),
    encoding: 'utf8',
    env: {
      PATH: basePath,
      TERM: 'xterm-256color',
      HOME: home,
      CH_TEST_BACKEND_PORT: String(backendPort),
      ...env,
    },
  });
  // Apply carriage returns as a terminal would: what follows the last one on a line overwrote the rest.
  const text = result.stdout.replace(/\r\n/g, '\n');
  const plain = text
    .split('\n')
    .map((line) => line.split('\r').at(-1) ?? '')
    .join('\n')
    .replace(ANSI, '');
  return { status: result.status, raw: text, plain };
}

// Joins wrapped Clack lines back into prose: guide/border glyphs and padding removed.
function prose(text: string) {
  return text
    .split('\n')
    .map((line) => line.replace(/^[│┌└◇├╰╮╯─\s]+|[│╮╯─\s]+$/g, ''))
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ');
}

test('bare invocation shows the LOCAL DEVELOPMENT welcome offline', () => {
  const r = run([]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.networkAttempts, '');
  assert.deepEqual(r.backendRequests, []);
  assert.equal(
    r.stdout,
    [
      'ColdHarvest — LOCAL DEVELOPMENT',
      '',
      'Connect to the local development account.',
      'coldharvest go: Let ColdHarvest choose a problem',
      'coldharvest run CH-N: Work on a catalog problem by number',
      'coldharvest setup: Change providers and fields',
      'coldharvest --help: See all commands',
      '',
      'Run `coldharvest login` to begin.',
      '',
    ].join('\n')
  );
  assert.equal(r.stdout.includes(ESC), false, 'redirected output has no colour or cursor control');
});

test('help lists accurate syntax and separate alias commands', () => {
  const r = run(['--help']);
  assert.equal(r.status, 0);
  assert.equal(r.networkAttempts, '');
  for (const line of [
    'Usage:',
    '  coldharvest [command]',
    '  alias status         Report whether the optional ch shortcut is usable.',
    '  alias install        Create the ch shortcut only if no other ch exists.',
    '  alias remove         Remove only ColdHarvest’s own ch shortcut.',
    '  novelty [CH-number, attempt ID or prefix] [--doi <id>] [--formalizer openai|anthropic] [--yes]',
    '                       --doi adds a paper for review. Its identifier becomes public.',
    '  novelty <run number or result ID> [--formalizer openai|anthropic] [--yes]',
    '  verify [CH-number, attempt ID or prefix] [--formalizer openai|anthropic] [--yes]',
    '  verify <run number or result ID> [--formalizer openai|anthropic] [--yes]',
    '  sync [--path <directory> [--attempt <ID>]] [--relocate]',
    '  close                Choose an open run to discard, then confirm.',
    '  resume [--now]',
    '                       Continue paused runs one at a time on the computer that started them.',
    '                       After a usage limit it waits for the reset; --now tries sooner.',
    '  check                Run one small task per subscription route in the latest default-slot plan',
  ])
    assert(r.stdout.split('\n').includes(line), line);
  // HW-C (go-v2.39): `run` is open to every participant and listed; `target` stays admin-only and unlisted.
  assert.match(
    r.stdout,
    /^ {2}run <CH-number or problem ID> \[--fresh\] \[--yes\] \[--hint <text>\] \[--hint-file <path>\]\n.*already tried it/ms
  );
  assert.doesNotMatch(r.stdout, /^ {2}target\b/m);
  const aliasLines = r.stdout.split('\n').filter((line) => line.startsWith('  alias '));
  assert.ok(
    aliasLines.every((line) => !line.includes('|')),
    'alias actions are listed separately'
  );
  assert.equal(r.stdout.includes(ESC), false);
});

test('version is the package version without network or session', () => {
  const r = run(['--version']);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string };
  assert.deepEqual([r.status, r.stdout, r.networkAttempts, r.backendRequests], [0, `${pkg.version}\n`, '', []]);
  assert.deepEqual(fs.readdirSync(r.home), []);
});

test('login saves a protected development receipt without fabricating consent or research', () => {
  const r = run(['login']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.networkAttempts, '');
  assert.equal(r.backendRequests.length, 2);
  assert.match(r.backendRequests[0]!, /^POST \/v2\/dev\/account-authorization /);
  assertLoginRequest(r.backendRequests[1]!);
  assert.match(r.stdout, /LOCAL DEVELOPMENT — not a GitHub session/);
  assert.match(r.stdout, /Run coldharvest setup in an interactive terminal/);
  const file = path.join(r.home, 'config/coldharvest/local-development/launch-accounts.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(state.accounts[0].disclosures.contribution, null);
  assert(!r.stdout.includes(state.accounts[0].receipt));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(r.cwd), [], 'no .ch or research files');
});

test('go resolves a relative path but creates no workspace when the server cannot start research', () => {
  const base = freshDir('project root');
  const work = path.join(base, 'work dir');
  fs.mkdirSync(work);
  fs.mkdirSync(path.join(base, 'research results'));
  const r = run(['go', '../research results/example'], { cwd: work });
  assert.equal(r.status, 4, r.stderr);
  assert.equal(r.networkAttempts, '');
  // The session read every signed-in command starts with, the solver seed switched on for this configured account
  // (#157), the usual durations a start is said with (go-v2.53), then the start itself.
  assert.deepEqual(
    r.backendRequests.map((request) => request.split(' ').slice(0, 2).join(' ')),
    [
      'GET /v2/session',
      'GET /v2/workflows/latest',
      ...[2, 3, 4, 5].map((n) => 'GET /v2/workflows/latest?slot=' + n),
      'POST /v2/settings',
      'GET /v2/estimates/stages',
      'POST /v2/target-requests',
    ]
  );
  const expected = path.join(base, 'research results', 'example');
  assert(r.stdout.includes(`Results path: ${JSON.stringify(expected)}\n`), r.stdout);
  assert.match(r.stdout, /POLICY_UNAVAILABLE/);
  assert.match(r.stdout, /start was rejected/);
  // The rejected start left nothing to continue.
  const resumed = run(['resume'], {
    cwd: work,
    env: {
      HOME: r.home,
      XDG_CONFIG_HOME: path.join(r.home, 'config'),
      XDG_STATE_HOME: path.join(r.home, 'state'),
    },
  });
  assert.equal(resumed.status, 0, resumed.stdout);
  assert.match(resumed.stdout, /Nothing to resume/);
  assert.deepEqual(fs.readdirSync(path.join(base, 'research results')), []);
  assert.deepEqual(fs.readdirSync(work), []);
  assert.equal(fs.existsSync(path.join(root, 'research results')), false, 'never resolved against the package');
  const dot = run(['go', '.'], { cwd: work });
  assert(dot.stdout.includes(`Results path: ${JSON.stringify(work)}\n`));
  const absolute = run(['go', '--', '-odd/abs'], { cwd: work });
  assert(absolute.stdout.includes(`Results path: ${JSON.stringify(path.join(work, '-odd', 'abs'))}\n`));
  const none = run(['go'], { cwd: work });
  assert.equal(none.stdout.includes('Results path'), false);
});

test('commands that do not need the current directory work after it is deleted', () => {
  const parent = freshDir('deleted cwd');
  const home = freshDir('deleted-home');
  configuredHome(home);
  const script = (args: string) =>
    spawnSync('/bin/sh', ['-c', `mkdir gone && cd gone && rmdir ../gone && "$NODE" --import "$GUARD" "$CLI" ${args}`], {
      cwd: parent,
      encoding: 'utf8',
      env: {
        PATH: basePath,
        HOME: home,
        NODE: process.execPath,
        CLI: cli,
        GUARD: guard,
        CH_TEST_BACKEND_PORT: String(backendPort),
      },
    });
  const version = script('--version');
  assert.equal(version.status, 0, version.stderr);
  assert.equal(script('--help').status, 0);
  const relative = script('go ./results');
  assert.equal(relative.status, 2);
  assert.match(relative.stdout, /current directory no longer exists/);
  const absolute = script(`go '${path.join(parent, 'abs')}'`);
  assert.equal(absolute.status, 4, absolute.stderr);
  assert.match(absolute.stdout, /Results path: [\s\S]*POLICY_UNAVAILABLE/);
});

test('instructions name ch only when typing ch would run this CLI', () => {
  // The npm layout: canonical `coldharvest` and the owned `ch` shortcut side by side.
  const bin = freshDir('bin');
  const shortcut = path.join(bin, 'ch');
  const canonical = path.join(bin, 'coldharvest');
  fs.symlinkSync(cli, shortcut);
  fs.symlinkSync(cli, canonical);
  const offPath = run([], { argv0: shortcut });
  assert.match(offPath.stdout, /Run `coldharvest login` to begin\./, 'an off-PATH shortcut is not usable by name');
  const onPath = { PATH: [bin, basePath].join(path.delimiter) };
  assert.match(run([], { argv0: shortcut, env: onPath }).stdout, /Run `ch login` to begin\./);
  assert.match(
    run([], { argv0: canonical, env: onPath }).stdout,
    /Run `ch login` to begin\./,
    'also when started canonically'
  );
  assert.match(run(['--help'], { argv0: canonical, env: onPath }).stdout, /^ {2}ch \[command\]$/m);
  assert.match(run(['bogus'], { argv0: canonical, env: onPath }).stderr, /^Usage: ch \[command\]$/m);
  // Without a shortcut beside the running command, `ch` cannot be ours and PATH is not probed.
  assert.match(run([], { env: onPath }).stdout, /Run `coldharvest login` to begin\./);
  // A different ch earlier on PATH wins when the user types `ch`; it is never executed by the check.
  const other = freshDir('other bin');
  const executed = path.join(tmp, `foreign ch ran ${count++}`);
  fs.writeFileSync(path.join(other, 'ch'), `#!/bin/sh\ntouch '${executed}'\n`, { mode: 0o755 });
  const shadowed = run([], { argv0: canonical, env: { PATH: [other, bin, basePath].join(path.delimiter) } });
  assert.match(shadowed.stdout, /Run `coldharvest login` to begin\./);
  assert.equal(fs.existsSync(executed), false);
});

test('a results path with control or invisible characters is shown exactly, escaped', () => {
  const work = freshDir('escapes');
  const odd = `a\nb${String.fromCharCode(0x202e)}c${ESC}[2J`;
  const r = run(['go', odd], { cwd: work });
  assert.equal(r.status, 4);
  const shown = JSON.stringify(path.join(work, odd)).replace(String.fromCharCode(0x202e), '\\u202e');
  assert(r.stdout.includes(`Results path: ${shown}\n`), r.stdout);
  assert.equal(r.stdout.includes(ESC), false);
  assert.equal(r.stdout.includes(String.fromCharCode(0x202e)), false);
  const long = 'x'.repeat(1200);
  assert(run(['go', long], { cwd: work }).stdout.includes(path.join(work, long)), 'never truncated');
});

test('usage errors exit 2 with usage and never echo terminal controls', () => {
  for (const args of [['bogus'], ['--bogus'], ['login', 'extra'], ['go', 'a', 'b'], ['alias'], [`${ESC}[2Jx`]]) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /^Usage: coldharvest \[command\]$/m);
    assert.equal(r.stderr.includes(ESC), false);
  }
});

test('verify requires local login before any network access', () => {
  for (const args of [['verify'], ['verify', 'CH-40', '--yes']]) {
    const r = run(args);
    assert.equal(r.status, 3, args.join(' '));
    assert.match(r.stdout, /login to begin/);
    assert.equal(r.networkAttempts, '');
  }
});

test('sync requires local login before any network access (#67 H03)', () => {
  for (const args of [['sync'], ['sync', '--path', '.']]) {
    const r = run(args);
    assert.equal(r.status, 3, args.join(' '));
    assert.equal(r.networkAttempts, '');
  }
});

test('run requires local login before any network or provider access', () => {
  const r = run(['run', '7']);
  assert.equal(r.status, 3);
  assert.equal(r.networkAttempts, '');
});

test('resume requires local login before any network or provider access', () => {
  const r = run(['resume']);
  assert.equal(r.status, 3);
  assert.match(r.stdout, /Run coldharvest login to begin/);
  assert.equal(r.networkAttempts, '');
  assert.deepEqual(r.backendRequests, []);
});

// Terminal cells for a line, per grapheme, from the Unicode East Asian Width data plus the emoji
// sequences terminals draw two cells wide (presentation selector, keycap, flag pair).
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function cells(line: string) {
  let width = 0;
  for (const { segment } of graphemes.segment(line)) {
    const twoCellEmoji =
      segment.includes(String.fromCharCode(0xfe0f)) ||
      segment.includes(String.fromCharCode(0x20e3)) ||
      /^\p{Regional_Indicator}{2}$/u.test(segment);
    width += twoCellEmoji ? 2 : eastAsianWidth(segment.codePointAt(0) ?? 0);
  }
  return width;
}

// The verbatim lines after "Results path:" in a Clack transcript, joined without trimming.
function shownPath(plain: string) {
  const lines = plain.split('\n');
  const start = lines.findIndex((line) => line.endsWith('Results path:'));
  const end = lines.findIndex((line, i) => i > start && line === '│');
  return lines
    .slice(start + 1, end)
    .map((line) => line.slice(3))
    .join('');
}

test('a 60-column terminal shows every line inside the width with nothing lost', {
  skip: !hasScript && 'needs util-linux script',
}, () => {
  const sun = `☀${String.fromCharCode(0xfe0f)}`;
  const decomposed = `cafe${String.fromCharCode(0x301)}`;
  const resultsRoot = freshDir('tty-results');
  const paths = [
    '/tmp/a long results directory name/with several/nested parts/example',
    `/tmp/${'研究'.repeat(20)}`,
    `/tmp/${sun.repeat(30)}`,
    `/tmp/${String.fromCodePoint(0x1f1fa, 0x1f1f8).repeat(30)}`,
    `/tmp/${String.fromCodePoint(0x1b001).repeat(40)}`,
    `/tmp/${String.fromCodePoint(0x1f202).repeat(30)}`,
    `/tmp/${`1${String.fromCharCode(0xfe0f, 0x20e3)}`.repeat(20)}`,
    `/tmp/x  y/${decomposed}/trailing space /end `,
  ].map((value) => path.join(resultsRoot, value.slice('/tmp/'.length)));
  for (const value of paths) fs.mkdirSync(path.dirname(value), { recursive: true });
  for (const args of [[], ['login'], ...paths.map((p) => ['go', p])]) {
    const r = runTty(args);
    assert.equal(r.status, args[0] === 'go' ? 4 : 0, r.raw);
    for (const line of r.plain.split('\n')) assert(cells(line) <= 60, `${JSON.stringify(line)} exceeds 60 columns`);
    if (args[0] === 'go') {
      const supplied = args[1] ?? '';
      const expected = displayPath(supplied); // its quoting/escaping rules are unit-tested in text.test.mts
      assert.equal(shownPath(r.plain), expected, 'the path is shown exactly: no trimming, normalization, or loss');
    }
    const text = prose(r.plain);
    assert.match(text, /ColdHarvest — LOCAL DEVELOPMENT/);
    if (args[0] === 'login') assert.match(text, /Stored setup is ready\./);
    if (args[0] === 'go') assert.match(text, /POLICY_UNAVAILABLE/);
    if (!args.length) assert.match(text, /Connect to the local development account\./);
  }
});

test('NO_COLOR removes colour in a terminal; words alone carry the meaning', {
  skip: !hasScript && 'needs util-linux script',
}, () => {
  const coloured = runTty([]);
  assert.match(coloured.raw, ANSI, 'a colour terminal gets styling');
  const plain = runTty([], { env: { NO_COLOR: '1' } });
  assert.equal(plain.raw.includes(ESC), false);
  assert.equal(prose(plain.plain), prose(coloured.plain));
});

test('on a very narrow terminal the request status wraps within its region', {
  skip: !hasScript && 'needs util-linux script',
}, () => {
  const r = runTty(['login'], { columns: 30 });
  assert.equal(r.status, 0, r.raw);
  const frames = r.raw
    .split('\n')
    .flatMap((line) => line.split('\r'))
    .map((segment) => segment.replace(ANSI, ''))
    .filter((segment) => /^(?:[◒◐◓◑•oO0] {2}|│ {2})Connecting/.test(segment));
  assert(frames.length > 0, 'the shared live region drew status rows');
  for (const frame of frames) assert(cells(frame) < 30, `${JSON.stringify(frame)} would wrap at 30 columns`);
});
