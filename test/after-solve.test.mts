import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, mkdir, mkdtemp, rm, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LaunchAccounts, launchAccountStateSchema } from '../src/launch/accounts.ts';
import { parseArguments } from '../src/args.ts';
import { outputFixtures } from '@coldharvest/contracts/go-v2/fixtures';
import type { NoveltyCheck } from '@coldharvest/contracts/go-v2';
import type { NoveltyIndexEntry } from '../src/launch/novelty-index.ts';
import { EXIT } from '../src/exit-codes.ts';
import { attemptRetry } from '../src/launch/commands.ts';
import {
  checkFlags,
  resumedCheckFlags,
  checkChoices,
  solvedRun,
  afterSolve,
  leanLock,
  supportedEndCard,
} from '../src/launch/after-solve.ts';

test('old settings stay unanswered without a terminal, then setup remembers both choices', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'checks-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, 'accounts.json');
  const store = new LaunchAccounts(file);
  assert.deepEqual(await checkChoices(store, undefined), { novelty: false, verify: false, forceVerify: false });
  assert.deepEqual(await store.checkDefaults(), {});
  const defaults: boolean[] = [];
  const ask = async (question: string, help: string, initial: boolean) => {
    assert.match(help, question.includes('Lean') ? /hour.*memory.*usage/ : /minutes.*light usage/);
    defaults.push(initial);
    return !initial;
  };
  await checkChoices(store, ask, { novelty: false });
  assert.deepEqual(await store.checkDefaults(), { verify: true });
  await checkChoices(store, ask);
  const reread = new LaunchAccounts(file);
  await checkChoices(reread, ask);
  assert.deepEqual(defaults, [false, true]);
  await checkChoices(reread, ask, {}, true);
  assert.deepEqual(defaults, [false, true, false, true]);
  assert.deepEqual(await store.checkDefaults(), { novelty: true, verify: false });
});
test('setup keeps the strict 0.1.32 accounts file readable and stores check defaults separately', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'checks-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, 'launch-accounts.json');
  const store = new LaunchAccounts(file);
  const client = { name: 'coldharvest' as const, version: '0.1.32', contractRevision: 'go-v2.81' };
  const login = await store.loginAttempt(client);
  const before = await readFile(file, 'utf8');
  await checkChoices(store, async (_question, _help, initial) => initial, {}, true);
  const after = await readFile(file, 'utf8');
  assert.equal(after, before);
  const state = launchAccountStateSchema.parse(JSON.parse(after));
  assert.deepEqual(state.loginAttempt, login);
  const sidecar = path.join(home, 'launch-checks.json');
  assert.equal((await stat(sidecar)).mode & 0o777, 0o600);
  const answers = { novelty: true, verify: false };
  assert.deepEqual(await new LaunchAccounts(file).checkDefaults(), answers);
  const legacy = { ...state, checkDefaults: { verify: true } };
  assert.equal(launchAccountStateSchema.safeParse(legacy).success, false);
  await writeFile(file, JSON.stringify(legacy));
  assert.deepEqual(await store.loginAttempt(client), login);
  assert.deepEqual(launchAccountStateSchema.parse(JSON.parse(await readFile(file, 'utf8'))), state);
  assert.deepEqual(await store.checkDefaults(), answers);
});

test('go and run reject opposite flags and override either answer without saving', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'checks-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new LaunchAccounts(path.join(home, 'accounts.json'));
  for (const argv of [['go'], ['run', 'CH-1']])
    for (const key of ['novelty', 'verify'] as const) {
      for (const value of [true, false]) {
        const flag = '--' + (value ? '' : 'no-') + key;
        assert.equal(parseArguments([...argv, flag, '--' + (value ? 'no-' : '') + key]).ok, false);
        const parsed = parseArguments([...argv, flag]);
        assert.ok(parsed.ok && (parsed.command.kind === 'go' || parsed.command.kind === 'run'));
        for (const saved of [false, true]) {
          const prior = { novelty: saved, verify: saved };
          await store.saveCheckDefaults(prior);
          const result = await checkChoices(store, async () => assert.fail(), parsed.command.afterSolve);
          assert.deepEqual(result, { ...prior, [key]: value, forceVerify: key === 'verify' && value });
          assert.equal(checkFlags(parsed.command.afterSolve), ' ' + flag);
          assert.equal(
            attemptRetry({ kind: 'run', target: 1, fresh: false, afterSolve: { [key]: value } }, true),
            'run 1 --yes ' + flag
          );
          assert.equal(resumedCheckFlags(result, prior), saved !== value || result.forceVerify ? ' ' + flag : '');
          assert.equal(resumedCheckFlags({ ...prior, forceVerify: false }, prior), '');
          assert.deepEqual(await store.checkDefaults(), prior);
        }
      }
    }
});

const both = { novelty: true, verify: true, forceVerify: false };
const solve = {
  resultRevisionId: 'result',
  outcome: 'standard_met',
  review: 'supports',
  targetMatch: 'exact',
} as const;
function entry(fields = {}) {
  return {
    eligibleResultId: 'result',
    attemptId: 'attempt',
    participantId: 'owner',
    problem: { target: 'CH-12' },
    solves: [solve],
    noveltyCheck: [],
    verified: [],
    ...fields,
  } as unknown as NoveltyIndexEntry;
}
function report(kind: 'earlier' | 'related' | 'incomplete') {
  const earlier = kind === 'earlier';
  const output =
    kind === 'incomplete'
      ? null
      : {
          ...outputFixtures().novelty_check,
          lean: [],
          sources: [
            {
              title: 'Another paper',
              url: 'https://example.org/paper',
              authors: ['Author'],
              year: 2020,
              access: 'full_text',
              evidenceKind: earlier ? 'proof' : 'partial_result',
              relation: earlier ? 'same_result' : 'weaker',
              evidence: 'Theorem 1.',
            },
          ],
        };
  return {
    resultRevisionId: 'result',
    input: { problem: { sources: [] } },
    providers: [{ delivery: { provider: 'openai', output } }],
  } as unknown as NoveltyCheck;
}
test('a supported refute_claim starts novelty only when its target card was readable', async () => {
  const attempt = entry({ problem: { target: 'CH-12', refutation: { sourceUrl: 'https://example.org/claim' } } });
  const starts: string[] = [];
  assert.ok(supportedEndCard(false, [solve]));
  for (const refutes of [true, null]) {
    const supported = supportedEndCard(refutes, [solve]);
    assert.equal(supported, refutes === true);
    if (!supported) continue;
    const run = solvedRun(attempt, { ...both, verify: false }, 'owner');
    assert.ok(run);
    await afterSolve(run, {
      name: 'ch',
      signal: new AbortController().signal,
      line: async (message) => assert.fail(message),
      execute: async (command, state) => {
        starts.push(command.kind + ' ' + command.selector);
        state.onNovelty(report('related'));
        return EXIT.ok;
      },
    });
  }
  assert.deepEqual(starts, ['novelty attempt']);
});

test('only the owner’s supported solve qualifies, once per kind and result', () => {
  for (const change of [
    { outcome: 'partial' },
    { outcome: 'known_result' },
    { review: 'disputes' },
    { review: null },
    { targetMatch: 'weaker' },
  ]) {
    assert.equal(solvedRun(entry({ solves: [{ ...solve, ...change }] }), both, 'owner'), null);
  }
  assert.equal(solvedRun(entry(), both, 'other'), null);
  assert.equal(solvedRun(entry({ eligibleResultId: null }), both, 'owner'), null);
  assert.ok(solvedRun(entry({ solves: [{ ...solve, targetMatch: 'implies_target' }] }), both, 'owner'));
  const noveltyCheck = [report('earlier')];
  const verified = [{ resultRevisionId: 'result' }];
  assert.equal(solvedRun(entry({ noveltyCheck, verified }), both, 'owner'), null);
  assert.deepEqual(solvedRun(entry({ verified }), both, 'owner')?.checks, { ...both, verify: false });
  const remaining = solvedRun(entry({ noveltyCheck }), both, 'owner')!;
  assert.deepEqual(remaining.checks, { ...both, novelty: false });
  assert.ok(remaining.found);
});
test('novelty goes first. Only an earlier answer stops Lean, unless --verify was explicit', async () => {
  for (const kind of ['earlier', 'related', 'incomplete'] as const)
    for (const forceVerify of [false, true]) {
      const run = solvedRun(entry(), { ...both, forceVerify, providers: ['anthropic'] }, 'owner')!;
      const log: string[] = [];
      const lines: string[] = [];
      const next = await afterSolve(run, {
        name: 'ch',
        signal: new AbortController().signal,
        line: async (message) => {
          lines.push(message);
        },
        execute: async (command, state) => {
          log.push(command.kind);
          assert.equal(command.yes, true);
          assert.equal(command.selector, 'attempt');
          if (command.kind === 'novelty') {
            assert.equal(command.formalizer, 'anthropic');
            state.onNovelty(report(kind));
          } else {
            assert.deepEqual(command.providers, ['anthropic']);
            state.onVerification('passed');
          }
          return EXIT.ok;
        },
      });
      const skip = kind === 'earlier' && !forceVerify;
      assert.equal(
        next,
        skip
          ? 'ch verify attempt --provider anthropic'
          : kind === 'incomplete'
            ? 'ch novelty attempt --formalizer anthropic'
            : null
      );
      assert.deepEqual(log, skip ? ['novelty'] : ['novelty', 'verify']);
      assert.equal(
        lines.some((line) => line.includes('earlier answer')),
        skip
      );
      assert.equal(
        lines.some((line) => line.includes('ch novelty attempt --formalizer anthropic')),
        kind === 'incomplete'
      );
    }
});

test('two solves share the computer’s Lean lock and a waiting check yields to the next resumed run', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'checks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const release = await leanLock(root, signal);
  assert.ok(release);
  const waits: string[] = [];
  const log: string[] = [];
  const waiting: Array<(exitCode: number) => Promise<void>> = [];
  for (const attemptId of ['one', 'two']) {
    const run = solvedRun(entry({ attemptId }), both, 'owner')!;
    await afterSolve(run, {
      name: 'ch',
      signal,
      waiting,
      line: async (message) => assert.fail(message),
      execute: async (command, state) => {
        if (command.kind === 'novelty') {
          log.push('novelty ' + command.selector);
          state.onNovelty(report('related'));
        } else {
          const unlock = await leanLock(root, signal, state, async (line) => {
            waits.push(line);
          });
          if (!unlock) return EXIT.ok;
          log.push('verify ' + command.selector);
          state.onVerification('passed');
          await unlock();
        }
        return EXIT.ok;
      },
    });
  }
  assert.deepEqual(log, ['novelty one', 'novelty two']);
  await release();
  for (const check of waiting) await check(EXIT.ok);
  assert.deepEqual(log, ['novelty one', 'novelty two', 'verify one', 'verify two']);
  assert.equal(waits.length, 2);
  assert.match(waits[0]!, /Waiting.*ch verify one/);
  assert.match(waits[1]!, /Waiting.*ch verify two/);
  const unlock = await leanLock(root, signal);
  assert.ok(unlock);
  const stop = new AbortController();
  const run = solvedRun(entry(), { ...both, novelty: false }, 'owner')!;
  let interrupted = false;
  await afterSolve(run, {
    name: 'ch',
    signal: stop.signal,
    line: async (message) => assert.match(message, /ch verify attempt/),
    execute: async (_, state) => {
      await assert.rejects(
        leanLock(root, stop.signal, state, async () => stop.abort()),
        { name: 'AbortError' }
      );
      interrupted = true;
      return EXIT.interrupted;
    },
  });
  assert.ok(interrupted);
  await afterSolve(run, {
    name: 'ch',
    signal,
    line: async (message) => assert.fail(message),
    execute: async (_, state) => {
      const next = await leanLock(root, signal, state, unlock);
      assert.ok(next);
      await next();
      state.onVerification('passed');
      return EXIT.ok;
    },
  });
});

test('the next command names only remaining work after automatic checks', async () => {
  for (const [novelty, verify, fail, expected] of [
    [true, false, false, 'ch verify attempt'],
    [false, true, false, 'ch novelty attempt'],
    [true, true, true, 'ch verify attempt'],
    [true, true, false, null],
  ] as const) {
    const run = solvedRun(entry(), { ...both, novelty, verify }, 'owner')!;
    assert.equal(
      await afterSolve(run, {
        name: 'ch',
        signal: new AbortController().signal,
        line: async () => {},
        execute: async (command, state) => {
          if (command.kind === 'novelty') state.onNovelty(report('related'));
          else if (fail) return EXIT.setup;
          else state.onVerification('passed');
          return EXIT.ok;
        },
      }),
      expected
    );
  }
});

test('a canceled resume prints waiting Lean commands without starting them even with a live signal', async () => {
  const waiting: Array<(exitCode: number) => Promise<void>> = [];
  const lines: string[] = [];
  let calls = 0;
  for (const attemptId of ['one', 'two']) {
    const run = solvedRun(entry({ attemptId }), { ...both, novelty: false, providers: ['openai'] }, 'owner')!;
    await afterSolve(run, {
      name: 'ch',
      signal: new AbortController().signal,
      waiting,
      line: async (message) => {
        lines.push(message);
      },
      execute: async (_, state) => {
        calls++;
        state.defer?.();
        return EXIT.ok;
      },
    });
  }
  for (const verify of waiting) await verify(EXIT.interrupted);
  assert.equal(calls, 2);
  assert.deepEqual(lines, [
    'To start the Lean check, run ch verify one --provider openai',
    'To start the Lean check, run ch verify two --provider openai',
  ]);
});

test('a non-Lean discipline neither runs nor suggests verify even when explicitly requested', async () => {
  const attempt = entry({ leanDiscipline: 'other' });
  assert.equal(solvedRun(attempt, { ...both, novelty: false, forceVerify: true }, 'owner'), null);
  for (const verify of [true, false]) {
    const run = solvedRun(attempt, { ...both, verify, forceVerify: verify }, 'owner')!;
    const starts: string[] = [];
    const next = await afterSolve(run, {
      name: 'ch',
      signal: new AbortController().signal,
      line: async (message) => assert.fail(message),
      execute: async (command, state) => {
        starts.push(command.kind);
        state.onNovelty(report('related'));
        return EXIT.ok;
      },
    });
    assert.deepEqual(starts, ['novelty']);
    assert.equal(next, null);
  }
});

test('broken automatic settings do not block explicit flags or resume and the next save keeps the damaged file', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'checks-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new LaunchAccounts(path.join(home, 'launch-accounts.json'));
  const file = path.join(home, 'launch-checks.json');
  await writeFile(file, '{broken', { mode: 0o600 });
  assert.deepEqual(await store.checkDefaults(), {});
  assert.equal(resumedCheckFlags({ ...both, forceVerify: true }, await store.checkDefaults()), ' --novelty --verify');
  assert.deepEqual(await checkChoices(store, undefined, { novelty: false, verify: true }), {
    novelty: false,
    verify: true,
    forceVerify: true,
  });
  await checkChoices(store, async () => true);
  assert.deepEqual(await store.checkDefaults(), { novelty: true, verify: true });
  const backup = (await readdir(home)).find((name) => name.startsWith('launch-checks.json.invalid-'));
  assert.ok(backup);
  assert.equal(await readFile(path.join(home, backup), 'utf8'), '{broken');
  await rm(file);
  await mkdir(file);
  assert.deepEqual(await store.checkDefaults(), {});
  assert.deepEqual(await checkChoices(store, async () => true, { verify: false }), {
    novelty: true,
    verify: false,
    forceVerify: false,
  });
  assert.ok((await stat(file)).isDirectory());
});
