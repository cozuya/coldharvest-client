// #134: setup's guided install of a missing or too old native harness, with a stubbed installer.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  checkHarnesses,
  harnesses,
  installArgv,
  olderThan,
  resolveExecutable,
  signInArgv,
  terminalRunner,
  type HarnessPrompts,
  type HarnessProvider,
  type HarnessStatus,
} from '../src/launch/harness-setup.ts';

const signal = new AbortController().signal;

function fixture(
  initial: Record<HarnessProvider, HarnessStatus>,
  answers: Partial<{ install: boolean; afterFailure: ('retry' | 'skip')[]; signIn: boolean }> = {},
  run: (argv: readonly string[]) => { code: number | null; error: string | null; becomes?: HarnessStatus } = () => ({
    code: 0,
    error: null,
  })
) {
  const status = { ...initial };
  const lines: string[] = [];
  const ran: string[][] = [];
  const asked: string[] = [];
  const failures = [...(answers.afterFailure ?? [])];
  const prompts: HarnessPrompts = {
    install: async (provider, _found, command) => {
      asked.push(`install ${provider}: ${command}`);
      return answers.install ?? false;
    },
    afterFailure: async (provider, _command, step) => {
      asked.push(`failure ${provider} ${step}`);
      return failures.shift() ?? 'skip';
    },
    signIn: async (provider, command) => {
      asked.push(`sign-in ${provider}: ${command}`);
      return answers.signIn ?? false;
    },
  };
  return {
    lines,
    ran,
    asked,
    setup: {
      status: async (provider: HarnessProvider) => status[provider],
      prompts,
      line: async (text: string) => void lines.push(text),
      run: async (argv: readonly string[]) => {
        ran.push([...argv]);
        const { becomes, ...result } = run(argv);
        if (becomes) status[argv.includes('@openai/codex@0.177.1') ? 'openai' : 'anthropic'] = becomes;
        return result;
      },
    },
  };
}
const both = [
  { provider: 'openai' as const, mode: 'subscription' },
  { provider: 'anthropic' as const, mode: 'api_key' },
];

test('versions compare by their numeric parts; unorderable labels are never called older', () => {
  assert.ok(olderThan('0.162.9', '0.163.0'));
  assert.ok(!olderThan('0.163.0', '0.163.0'));
  assert.ok(!olderThan('0.164.0', '0.163.0'));
  assert.ok(olderThan('2.0.9', '2.1.284'));
  assert.ok(!olderThan('2.1.300-beta', '2.1.284'));
  assert.ok(!olderThan('10.0.0', '9.9.9'));
  assert.ok(olderThan('v2.1.300', '2.1.314'));
  assert.ok(!olderThan('v2.1.400', '2.1.314'));
  assert.ok(!olderThan('nightly', '2.1.314'));
  assert.ok(!olderThan('', '0.177.1'));
  // The #134 design: setup offers Claude Code 2.1.314 (the computation-solve requirement) and Codex 0.177.1 (the
  // first that runs gpt-6.3-astra on a ChatGPT account).
  assert.deepEqual([harnesses.openai.minimum, harnesses.anthropic.minimum], ['0.177.1', '2.1.314']);
  assert.ok(olderThan('0.174.0', harnesses.openai.minimum));
  assert.ok(olderThan('2.1.284', harnesses.anthropic.minimum));
  assert.ok(olderThan('0.164.0', harnesses.openai.minimum));
});

test('the install and sign-in commands are exact, with no sudo or --force', () => {
  assert.deepEqual(installArgv('openai'), ['npm', 'install', '--global', '@openai/codex@0.177.1']);
  assert.deepEqual(installArgv('anthropic'), ['npm', 'install', '--global', '@anthropic-ai/claude-code@2.1.314']);
  assert.deepEqual(signInArgv('openai'), ['codex', 'login']);
  assert.deepEqual(signInArgv('anthropic'), ['claude']);
  for (const provider of ['openai', 'anthropic'] as const)
    for (const argv of [installArgv(provider), signInArgv(provider)])
      assert.ok(!argv.some((part) => /sudo|--force|^-f$/.test(part)));
});

test('installed harnesses in range, and an unreadable version, are left alone', async () => {
  const f = fixture({ openai: { installed: true, version: '0.177.1' }, anthropic: { installed: true, version: null } });
  assert.deepEqual(await checkHarnesses(both, f.setup, signal), both);
  assert.deepEqual([f.asked, f.ran, f.lines], [[], [], []]);
});

test('a missing harness whose install is declined is set aside; the other provider continues', async () => {
  const f = fixture({ openai: { installed: false }, anthropic: { installed: true, version: '2.1.314' } });
  assert.deepEqual(await checkHarnesses(both, f.setup, signal), [both[1]]);
  assert.deepEqual(f.asked, ['install openai: npm install --global @openai/codex@0.177.1']);
  assert.deepEqual(f.ran, []);
  assert.match(f.lines[0]!, /Codex isn't installed or isn't on PATH/);
  assert.deepEqual(f.lines.slice(-2), [
    'Codex is set aside for this setup. Install it with this command, then run setup again:',
    'npm install --global @openai/codex@0.177.1',
  ]);
});

test('an older harness is offered the supported version; declining keeps the installed one', async () => {
  const f = fixture({
    openai: { installed: true, version: '0.177.2' },
    anthropic: { installed: true, version: '2.1.284' },
  });
  assert.deepEqual(await checkHarnesses(both, f.setup, signal), both);
  assert.match(f.lines[0]!, /Claude Code 2\.1\.284 is older than the supported version, 2\.1\.314/);
  assert.deepEqual(f.asked, ['install anthropic: npm install --global @anthropic-ai/claude-code@2.1.314']);
  assert.deepEqual(f.ran, []);
});

test('a failed install (unwritable prefix) prints the command and error, retries, then sets the provider aside', async () => {
  const f = fixture(
    { openai: { installed: false }, anthropic: { installed: true, version: '2.1.314' } },
    { install: true, afterFailure: ['retry', 'skip'] },
    () => ({ code: 243, error: 'exit status 243' })
  );
  assert.deepEqual(await checkHarnesses(both, f.setup, signal), [both[1]]);
  assert.equal(f.ran.length, 2);
  assert.deepEqual(f.ran[0], installArgv('openai'));
  const failure = f.lines.filter((line) => line.startsWith('The install did not finish'));
  assert.equal(failure.length, 2);
  assert.match(failure[0]!, /exit status 243.*run: npm install --global @openai\/codex@0\.177\.1/);
  assert.match(failure[0]!, /never use sudo/);
  assert.deepEqual(
    f.asked.filter((line) => line.startsWith('failure')),
    ['failure openai install', 'failure openai install']
  );
});

test('a successful install re-detects the harness and hands a subscription route to its own sign-in', async () => {
  const f = fixture(
    { openai: { installed: false }, anthropic: { installed: true, version: '2.1.314' } },
    { install: true, signIn: true },
    (argv) =>
      argv[0] === 'npm'
        ? { code: 0, error: null, becomes: { installed: true, version: '0.177.1' } }
        : { code: 0, error: null }
  );
  assert.deepEqual(await checkHarnesses(both, f.setup, signal), both);
  assert.deepEqual(f.ran, [installArgv('openai'), ['codex', 'login']]);
  assert.ok(f.lines.includes('Codex 0.177.1 is installed.'));
  assert.ok(f.asked.includes('sign-in openai: codex login'));
});

test('an API-key route is not handed to the harness sign-in; an install that leaves the harness missing is a failure', async () => {
  const f = fixture(
    { openai: { installed: true, version: '0.177.1' }, anthropic: { installed: false } },
    { install: true, signIn: true, afterFailure: ['skip'] },
    () => ({ code: 0, error: null })
  );
  assert.deepEqual(await checkHarnesses(both, f.setup, signal), [both[0]]);
  assert.match(
    f.lines.find((line) => line.startsWith('The install did not finish'))!,
    /Claude Code is still not usable/
  );
  const g = fixture(
    { openai: { installed: true, version: '0.177.1' }, anthropic: { installed: false } },
    { install: true, signIn: true },
    () => ({ code: 0, error: null, becomes: { installed: true, version: '2.1.314' } })
  );
  assert.deepEqual(await checkHarnesses(both, g.setup, signal), both);
  assert.deepEqual(g.ran, [installArgv('anthropic')]);
  assert.ok(!g.asked.some((line) => line.startsWith('sign-in')));
});

test('a provider listed with two access modes is checked and asked about once', async () => {
  const f = fixture({ openai: { installed: false }, anthropic: { installed: true, version: '2.1.314' } });
  const twice = [
    { provider: 'openai' as const, mode: 'subscription' },
    { provider: 'openai' as const, mode: 'api_key' },
    both[1]!,
  ];
  assert.deepEqual(await checkHarnesses(twice, f.setup, signal), [both[1]]);
  assert.equal(f.asked.length, 1);
});

test('skipping after a failed upgrade sets the provider aside even though the older harness is still installed', async () => {
  const f = fixture(
    { openai: { installed: true, version: '0.164.0' }, anthropic: { installed: true, version: '2.1.314' } },
    { install: true, afterFailure: ['skip'] },
    () => ({ code: 1, error: 'exit status 1' })
  );
  assert.deepEqual(await checkHarnesses(both, f.setup, signal), [both[1]]);
  assert.match(f.lines.at(-2)!, /Codex is set aside for this setup/);
});

test('a failed harness sign-in offers retry, and skip sets the provider aside', async () => {
  let signIns = 0;
  const f = fixture(
    { openai: { installed: false }, anthropic: { installed: true, version: '2.1.314' } },
    { install: true, signIn: true, afterFailure: ['retry', 'skip'] },
    (argv) =>
      argv[0] === 'npm'
        ? { code: 0, error: null, becomes: { installed: true, version: '0.177.1' } }
        : (signIns++, { code: 1, error: 'exit status 1' })
  );
  assert.deepEqual(await checkHarnesses(both, f.setup, signal), [both[1]]);
  assert.equal(signIns, 2);
  assert.deepEqual(
    f.asked.filter((line) => line.startsWith('failure')),
    ['failure openai sign-in', 'failure openai sign-in']
  );
  assert.match(
    f.lines.find((line) => line.includes('sign-in did not finish'))!,
    /To sign in yourself, run: codex login/
  );
  assert.deepEqual(f.lines.slice(-2), [
    'Codex is set aside for this setup. Sign in with this command, then run setup again:',
    'codex login',
  ]);
  // A retried sign-in that succeeds keeps the provider.
  let tries = 0;
  const g = fixture(
    { openai: { installed: false }, anthropic: { installed: true, version: '2.1.314' } },
    { install: true, signIn: true, afterFailure: ['retry'] },
    (argv) =>
      argv[0] === 'npm'
        ? { code: 0, error: null, becomes: { installed: true, version: '0.177.1' } }
        : tries++ === 0
          ? { code: 1, error: 'exit status 1' }
          : { code: 0, error: null }
  );
  assert.deepEqual(await checkHarnesses(both, g.setup, signal), both);
});

test('a provider with an API-key row first and a subscription row is still offered the harness sign-in', async () => {
  const f = fixture(
    { openai: { installed: false }, anthropic: { installed: true, version: '2.1.314' } },
    { install: true, signIn: true },
    (argv) =>
      argv[0] === 'npm'
        ? { code: 0, error: null, becomes: { installed: true, version: '0.177.1' } }
        : { code: 0, error: null }
  );
  const rows = [
    { provider: 'openai' as const, mode: 'api_key' },
    { provider: 'openai' as const, mode: 'subscription' },
  ];
  assert.deepEqual(await checkHarnesses(rows, f.setup, signal), rows);
  assert.ok(f.asked.includes('sign-in openai: codex login'));
});

test('install and sign-in run the harness the probe resolves: absolute PATH entries only, from the private directory', {
  skip: process.platform === 'win32',
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-harness-runner-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project'),
    bin = path.join(root, 'bin'),
    probe = path.join(root, 'probe');
  for (const directory of [project, bin, probe]) await fs.mkdir(directory);
  const script = (marker: string) => `#!/bin/sh\necho "${marker} $PWD $*" >> "${path.join(root, 'ran')}"\n`;
  // A project-local program reachable only through relative (`.`) and empty PATH entries.
  await fs.writeFile(path.join(project, 'codex'), script('project'), { mode: 0o755 });
  await fs.writeFile(path.join(bin, 'codex'), script('installed'), { mode: 0o755 });
  // npx and package scripts put absolute `node_modules/.bin` directories first; setup never uses them.
  const shims = path.join(project, 'node_modules', '.bin');
  await fs.mkdir(shims, { recursive: true });
  await fs.writeFile(path.join(shims, 'codex'), script('shim'), { mode: 0o755 });
  const env = { PATH: [shims, '.', '', bin].join(path.delimiter) };
  assert.equal(resolveExecutable('codex', env), path.join(bin, 'codex'));
  assert.equal(resolveExecutable('claude', env), null);
  const previous = process.cwd();
  process.chdir(project);
  try {
    const run = terminalRunner(env, probe);
    assert.deepEqual(await run(['codex', 'login'], new AbortController().signal), { code: 0, error: null });
    assert.deepEqual(await run(['claude'], new AbortController().signal), {
      code: null,
      error: 'claude was not found on PATH',
    });
  } finally {
    process.chdir(previous);
  }
  assert.equal(await fs.readFile(path.join(root, 'ran'), 'utf8'), `installed ${await fs.realpath(probe)} login\n`);
});

test('#192: under go --json an install or sign-in writes its output to stderr, keeping stdout for the summary', {
  skip: process.platform === 'win32',
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-runner-output-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'codex'), '#!/bin/sh\necho "codex says $*"\n', { mode: 0o755 });
  const module = pathToFileURL(path.resolve('src/launch/harness-setup.ts')).href;
  const script = `import { terminalRunner } from ${JSON.stringify(module)};
const env = { PATH: ${JSON.stringify(bin)} };
for (const output of ['stderr', 'inherit']) {
  const result = await terminalRunner(env, ${JSON.stringify(root)}, output)(['codex', output], new AbortController().signal);
  if (result.code !== 0) process.exit(1);
}`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual([child.stdout, child.stderr], ['codex says inherit\n', 'codex says stderr\n']);
});

test('an install that succeeds behind an older copy earlier on PATH keeps the harness instead of looping', async () => {
  const f = fixture(
    { openai: { installed: true, version: '0.164.0' }, anthropic: { installed: true, version: '2.1.314' } },
    { install: true, afterFailure: ['retry'] },
    () => ({ code: 0, error: null })
  );
  assert.deepEqual(await checkHarnesses(both, f.setup, signal), both);
  assert.equal(f.ran.length, 1);
  assert.ok(!f.asked.some((line) => line.startsWith('failure')));
  assert.match(f.lines.at(-1)!, /Codex 0\.177\.1 was installed, but an older copy earlier on PATH is still used/);
});
