// #147: what a running session is told (a guidance value it crossed, a run of empty commands) and what stops it.
import assert from 'node:assert/strict';
import { fixtureId } from '@coldharvest/contracts/go-v2/fixtures';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import zlib from 'node:zlib';
import { contentStrings, replayLines } from '../scripts/stream-fixture.mts';
import { engineProfile, launchObservation, launchSettlement } from '../src/launch/engine.ts';
import { explainedReply } from '../src/launch/rejections.ts';
import { withInterrupt } from '../src/interrupt.ts';
import { claudeControls, inputEndDrain } from '../src/providers/claude.ts';
import { NativeProcess } from '../src/providers/process.ts';
import { ProfileBudget } from '../src/providers/profile-budget.ts';
import { supportsNativeComputation } from '../src/providers/computation-platform.ts';
import { emptyCommand, emptyCommandLimit, emptyCommandNotice, SolverNotices } from '../src/providers/solver-notices.ts';
import { SubscriptionExecutor } from '../src/providers/subscription.ts';
import { computingFixture, launchProfile, nativeFixture, roleScenario } from './helpers/launch-native.mts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const signal = () => new AbortController().signal;

test('an empty command is one without any effect or output; work, waiting and failing commands are not', () => {
  for (const command of ['', '  ', 'true', ' true ', ':', 'true; true', 'true && :', '# done\ntrue', 'exit 0'])
    assert.equal(emptyCommand(command), true, JSON.stringify(command));
  for (const command of ["/bin/bash -c 'true'", "/bin/bash -c ''", 'bash -lc "true"', 'sh -c ":"'])
    assert.equal(emptyCommand(command), true, command);
  for (const command of ['# done; no changes', 'true # done', 'true;# x', 'true;', '# a\n\n:  # b'])
    assert.equal(emptyCommand(command), true, command);
  // The shell refuses these: a failing command is work.
  for (const command of ['true &&', 'true;;true', ';', '&& true', 'true;;', 'true ||\ntrue'])
    assert.equal(emptyCommand(command), false, command);
  for (const command of [
    'false',
    'sleep 60',
    'wait',
    'ls',
    'echo',
    'true > notes.txt',
    'python3 check.py; true',
    'true | tee log',
    'cat "$COLDHARVEST_BUDGET_STATUS"',
    "bash -c 'python3 check.py'",
    'bash -c "$(cat run.sh)"',
    `true ${'#'.repeat(1000)}`,
  ])
    assert.equal(emptyCommand(command), false, command);
});

/** A harness that takes every text at once. */
const listener = (notices: SolverNotices) => {
  const said: string[] = [];
  notices.open((text, taken) => {
    said.push(text);
    taken();
  });
  return said;
};

test('each guidance value is named once, values crossed together in one notice, and reaching one is not crossing it', () => {
  const notices = new SolverNotices({ toolCalls: 2, fetchCalls: 5, maxCommands: 3, searchCalls: null });
  notices.observe({ toolCalls: 9 });
  notices.deliver();
  assert.equal(notices.records.length, 0, 'nothing is said before the session is open');
  const said = listener(notices);
  notices.observe({ toolCalls: 2, fetchCalls: 5, maxCommands: 3, searchCalls: 50 });
  notices.deliver();
  assert.equal(said.length, 0);
  notices.observe({ toolCalls: 3, fetchCalls: 6, maxCommands: 1 });
  notices.observe({ toolCalls: 4, fetchCalls: 7, maxCommands: 2 });
  assert.equal(said.length, 0, 'nothing is said until a call runs whose result the model must answer');
  notices.deliver();
  notices.deliver();
  assert.equal(said.length, 1);
  assert.match(
    said[0]!,
    /passed guidance values: 3 research tool calls \(guidance 2\); 6 page fetches \(guidance 5\)\./
  );
  assert.match(said[0]!, /Nothing is stopped and your answer is still accepted\./);
  notices.observe({ maxCommands: 4 });
  notices.deliver();
  assert.match(said[1]!, /passed a guidance value: 4 sandbox commands \(guidance 3\)\./);
  notices.observe({ jointTokens: 99 });
  notices.close();
  notices.observe({ searchCalls: 99 });
  notices.deliver();
  assert.equal(said.length, 2);
});

test('a notice counts as read once a new response follows a tool result that came after it', () => {
  const notices = new SolverNotices({ toolCalls: 1 });
  listener(notices);
  notices.answered('first');
  notices.observe({ toolCalls: 2 });
  notices.deliver();
  notices.answered('second');
  assert.equal(notices.records[0]!.read, false, 'that answer was on its way before the notice');
  notices.toolResult();
  notices.answered('first');
  notices.answered('second');
  assert.equal(notices.records[0]!.read, false, 'a repeated or unfinished response is no new one');
  notices.answered('third');
  assert.equal(notices.records[0]!.read, true);
  // A harness that would not take it: nothing was said to anybody.
  const refused = new SolverNotices({ toolCalls: 1 });
  refused.open(() => {});
  refused.observe({ toolCalls: 2 });
  refused.deliver();
  refused.toolResult();
  refused.answered('next');
  assert.deepEqual([refused.records, refused.spoken], [[], true]);
});

test('empty commands: one notice after ten in a row, a stop past forty, and any work starts the count again', () => {
  const notices = new SolverNotices({});
  const said = listener(notices);
  for (let i = 1; i < emptyCommandNotice; i++) notices.emptied();
  notices.deliver();
  assert.equal(said.length, 0);
  notices.emptied();
  notices.deliver();
  assert.match(said[0]!, /your last 10 commands did nothing/);
  notices.worked();
  for (let i = 0; i < emptyCommandLimit; i++) notices.emptied();
  notices.deliver();
  assert.deepEqual([said.length, notices.exhausted], [1, false]);
  notices.emptied();
  assert.equal(notices.exhausted, true);
});

test('the count of empty commands follows results: a failed one, a poll, a search and a submission are work', () => {
  const profile = launchProfile('solve', 'openai');
  const launch = { notices: true, submit: true } as never;
  const run = (id: string, text: string | null, succeeded: boolean | null = true) => {
    budget.startCommand(id, text === null ? 'input' : 'command', text);
    if (succeeded !== null) budget.completeCommand(id, succeeded);
  };
  let budget = new ProfileBudget(engineProfile(profile), Date.now(), [], launch);
  const empties = (from: string, count: number) => {
    for (let i = 0; i < count; i++) run(`${from}-${i}`, 'true');
  };
  const breaks: [string, () => void][] = [
    ['a failed empty command', () => run('failed', 'true', false)],
    ['work', () => run('work', 'ls')],
    ['a poll', () => run('poll', null)],
    ['a search', () => budget.start('search', 'search')],
    ['a submission, which the adapter names', () => budget.notices!.worked()],
  ];
  for (const [name, work] of breaks) {
    budget = new ProfileBudget(engineProfile(profile), Date.now(), [], launch);
    empties('a', emptyCommandLimit);
    assert.equal(budget.check(), null, name);
    work();
    empties('b', emptyCommandLimit);
    assert.equal(budget.check(), null, name);
    empties('c', 1);
    assert.equal(budget.check(), 'computation_budget', name);
    assert.equal(budget.stoppedOnEmptyCommands, true, name);
  }
  // Internal calls are the harness's own: they are not research tool calls, and they break no row by themselves.
  budget = new ProfileBudget(engineProfile(profile), Date.now(), [], launch);
  const said = listener(budget.notices!);
  for (let i = 0; i <= profile.limits.toolCalls + 5; i++) budget.start(`exec-${i}`, 'internal');
  budget.check();
  budget.notices!.deliver();
  assert.deepEqual(said, []);
  // A request without the mark is neither told nor stopped.
  assert.equal(new ProfileBudget(engineProfile(profile), Date.now(), [], { submit: true } as never).notices, null);
});

test('a refused solve without files is told that it must name one', () => {
  const reply = explainedReply([{ path: 'files', rule: 'too_small' }], { files: [] });
  assert.match(reply, /^rejected\nfiles: too_small — files must name at least one file you produced/);
  assert.match(explainedReply([{ path: 'result.headline', rule: 'too_small' }], {}), /missing items here\./);
});

type Fixture = Awaited<ReturnType<typeof nativeFixture>>;
/** Runs one solve whose model runs these commands, a moment apart as a real one's are. */
async function solve(
  f: Fixture,
  commands: { command: string; write?: string; hangs?: true; untilNotice?: boolean }[],
  scenario = {},
  caller = signal()
) {
  Object.assign(f.scenario, roleScenario(f.task), {
    bashCommands: commands.map((c) => ({ ...c, delay: 3, output: '' })),
    execCommands: commands.map(({ command, write, hangs, untilNotice }) => ({
      arguments: { cmd: command },
      ...(write && { write }),
      ...(hangs && { hangs }),
      ...(untilNotice && { untilNotice }),
      delay: 3,
      output: '',
    })),
    responsePerCommand: true,
    ...scenario,
  });
  await f.setScenario();
  const executor = new SubscriptionExecutor({ ...f.options, timeoutMs: 60_000 });
  const prepared = await executor.prepareLaunch(f.request, signal());
  Object.assign(f.scenario, { system: prepared.request.system, user: prepared.request.user });
  await f.setScenario();
  const outcome = await executor.dispatchLaunch(prepared, caller);
  const audit = await f.audit();
  return {
    prepared,
    outcome,
    // What a resume reads back: the receipt must be one the client accepts.
    recovered: await executor.recoverLaunch(prepared),
    audit,
    told: audit.filter((row) => row.kind === 'notice').map((row) => String(row.text)),
    observation: await launchObservation(f.task, prepared, outcome),
  };
}
const stopOf = (clientExecutionId: string) => ({
  executionId: fixtureId(20),
  clientExecutionId,
  dispatchAuditSha256: 'a'.repeat(64),
  evidenceArtifactIds: [fixtureId(22)],
});
/** `told`: the number of the command during which the notice arrives. */
const work = (count: number, told?: number) =>
  Array.from({ length: count }, (_, i) => ({
    command: `python3 step.py ${i}`,
    ...(i === 0 && { write: 'notes.txt' }),
    ...(i + 1 === told && { untilNotice: true }),
  }));
/** Commands that do nothing. The notice of them arrives during the one after the tenth. */
const idle = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    command: 'true',
    ...(i === emptyCommandNotice && { untilNotice: true }),
  }));

for (const provider of ['openai', 'anthropic'] as const) {
  test(`${provider}: a solve is told once, while it runs, that it passed a guidance value, and its answer stands`, {
    skip: !supportsNativeComputation(),
  }, async () => {
    const f = await computingFixture(roots, provider);
    const { outcome, told, observation } = await solve(f, work(404, 401));
    assert.equal(outcome.failure, null, JSON.stringify([outcome.failure, outcome.detail]));
    assert.equal(outcome.state, 'returned');
    const commands = told.filter((text) => /sandbox commands/.test(text));
    assert.equal(commands.length, 1);
    assert.match(commands[0]!, /401 sandbox commands \(guidance 400\)/);
    assert.deepEqual(
      observation.crossings.filter(({ limit }) => limit === 'maxCommands'),
      [{ limit: 'maxCommands', value: 400, observed: 404, warned: true }]
    );
  });

  test(`${provider}: a solve that only runs empty commands is told, then stopped, and its files are kept`, {
    skip: !supportsNativeComputation(),
  }, async () => {
    const f = await computingFixture(roots, provider);
    const { outcome, told, prepared, recovered, observation } = await solve(f, [
      { command: 'python3 step.py', write: 'notes.txt' },
      ...idle(60),
    ]);
    assert.equal(outcome.failure, 'computation_budget');
    assert.equal(outcome.launch!.emptyCommandStop, true);
    assert.deepEqual([recovered?.failure, recovered?.launch?.emptyCommandStop], ['computation_budget', true]);
    assert.deepEqual(observation.crossings, [], 'no contract limit was crossed');
    assert.equal(launchSettlement(outcome, stopOf(f.request.executionId)).cause, 'computation_budget');
    assert.equal(told.length, 1);
    assert.match(told[0]!, /your last 10 commands did nothing/);
    assert.deepEqual(
      outcome.launch!.notices!.map(({ kind, read }) => [kind, read]),
      [['empty_commands', true]]
    );
    const record = JSON.parse(await fs.readFile(`${prepared.directory}/computation.json`, 'utf8'));
    assert(record.commands.length >= 42 && record.commands.length < 60, String(record.commands.length));
    assert(record.files.some((file: { path: string }) => file.path.endsWith('notes.txt')));
  });

  test(`${provider}: a session prepared before notices existed runs as it was prepared and is told nothing`, {
    skip: !supportsNativeComputation(),
  }, async () => {
    const f = await computingFixture(roots, provider);
    delete f.request.task.launch.notices;
    // More empty commands than a session of today may run.
    const { outcome, told } = await solve(f, [...work(1), ...Array.from({ length: 45 }, () => ({ command: 'true' }))]);
    assert.equal(outcome.failure, null, JSON.stringify([outcome.failure, outcome.detail]));
    assert.deepEqual(told, []);
    assert.deepEqual([outcome.launch!.notices, outcome.launch!.emptyCommandStop], [undefined, undefined]);
  });
}

for (const way of ['offer', 'write'] as const)
  test(`a harness that is gone when it is written to: ${way === 'offer' ? 'a notice is lost, nothing else' : 'a line it needs stops the session'}`, async () => {
    const frames: unknown[] = [];
    const native = new NativeProcess({
      binary: '/bin/sh',
      args: ['-c', `read -r first; echo '{"end":true}'`],
      cwd: os.tmpdir(),
      env: { PATH: process.env.PATH },
      signal: signal(),
      timeoutMs: 10_000,
      json: true,
      onMessage: (value) => {
        frames.push(value);
        // This process sees nothing while it waits: the harness ends before the line is written.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
        if (way === 'offer') native.offer('{"notice":true}\n', () => frames.push('taken'));
        else native.write('{"line":true}\n');
      },
    });
    await native.ready;
    native.write('{"prompt":true}\n');
    await native.done;
    assert.deepEqual(frames, [{ end: true }]);
    assert.equal(native.failure, way === 'offer' ? null : 'transport');
  });

for (const stated of ['by the harness', 'by the response alone'] as const)
  test(`anthropic: a refusal stated ${stated}, without a last frame, ends as refused and not at the deadline`, async () => {
    const f = await nativeFixture(roots, 'anthropic', 'solve');
    Object.assign(f.scenario, {
      mode: 'refusal',
      refusalCategory: 'synthetic',
      ...(stated === 'by the response alone' && { refusalUsage: true, refusalStreamedOnly: true }),
    });
    await f.setScenario();
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.equal(outcome.failure, 'refusal', JSON.stringify([outcome.failure, outcome.detail]));
  });

// The input of a session that can be told something stays open while it runs. It must never hold the session: not when
// the solver ends, not at the time limit, not when the person pauses. The executor's own clock is 60 s here, so a
// session that hangs fails as a timeout.
for (const provider of ['openai', 'anthropic'] as const) {
  test(`${provider}: a solve that was told nothing ends by itself, its input closed`, {
    skip: !supportsNativeComputation(),
  }, async () => {
    const f = await computingFixture(roots, provider);
    const { outcome, audit, told } = await solve(f, work(2));
    assert.equal(outcome.failure, null, JSON.stringify([outcome.failure, outcome.detail]));
    assert.deepEqual([outcome.state, outcome.profile!.control!.localProcess, told.length], ['returned', 'stopped', 0]);
    if (provider === 'anthropic') assert(audit.some((row) => row.kind === 'input_closed'));
  });

  for (const spoken of [false, true])
    test(`${provider}: the time limit ends a solve whose input is open, ${spoken ? 'after' : 'without'} a notice`, {
      skip: !supportsNativeComputation(),
    }, async () => {
      const f = await computingFixture(roots, provider, undefined, 6000);
      const empty = Array.from({ length: spoken ? emptyCommandNotice : 0 }, () => ({ command: 'true' }));
      const { outcome, audit, told, prepared } = await solve(f, [
        ...work(1),
        ...empty,
        { command: 'python3 long.py', hangs: true, untilNotice: spoken },
      ]);
      assert(audit.some((row) => row.kind === 'hanging'));
      assert.deepEqual([outcome.failure, outcome.profile!.termination], ['timeout', 'task_timeout']);
      assert.deepEqual([outcome.profile!.control!.localProcess, told.length], ['stopped', spoken ? 1 : 0]);
      const record = JSON.parse(await fs.readFile(`${prepared.directory}/computation.json`, 'utf8'));
      assert(record.files.some((file: { path: string }) => file.path.endsWith('notes.txt')));
    });

  for (const spoken of [false, true])
    test(`${provider}: Ctrl-C ends a solve whose input is open at once, ${spoken ? 'after' : 'without'} a notice`, {
      skip: !supportsNativeComputation(),
    }, async () => {
      const f = await computingFixture(roots, provider);
      const empty = Array.from({ length: spoken ? emptyCommandNotice : 0 }, () => ({ command: 'true' }));
      let pressed = 0;
      const watching = setInterval(async () => {
        if (pressed || !(await f.audit()).some((row) => row.kind === 'hanging')) return;
        pressed ||= Date.now();
        process.emit('SIGINT', 'SIGINT');
      }, 50);
      try {
        const { outcome, told } = await withInterrupt((caller) =>
          solve(f, [...work(1), ...empty, { command: 'python3 long.py', hangs: true, untilNotice: spoken }], {}, caller)
        );
        const waited = Date.now() - pressed;
        assert.equal(outcome.failure, 'cancelled');
        assert.deepEqual([outcome.profile!.control!.localProcess, told.length], ['stopped', spoken ? 1 : 0]);
        assert(pressed && waited < 15_000, `${waited} ms`);
      } finally {
        clearInterval(watching);
      }
    });
}

test('anthropic: a harness that stays after its last frame and its closed input is ended, and its answer stands', {
  skip: !supportsNativeComputation(),
}, async () => {
  const f = await computingFixture(roots, 'anthropic');
  const saved = inputEndDrain.ms;
  inputEndDrain.ms = 300;
  try {
    const { outcome } = await solve(f, work(1), { staysAfterInput: true, submissions: [] });
    assert.equal(outcome.failure, null, JSON.stringify([outcome.failure, outcome.detail]));
    assert.deepEqual([outcome.state, outcome.profile!.control!.localProcess], ['returned', 'stopped']);
  } finally {
    inputEndDrain.ms = saved;
  }
});

test('openai: the recorded session that ran `true` 2,166 times in a row is stopped at the 41st', {
  skip: !supportsNativeComputation(),
}, async () => {
  const f = await computingFixture(roots, 'openai');
  const fixture = JSON.parse(
    zlib
      .gunzipSync(
        await fs.readFile(new URL('./fixtures/streams/empty-commands-luna-2026-12-30.json.gz', import.meta.url))
      )
      .toString()
  );
  assert.deepEqual(contentStrings(fixture), []);
  // The fixture keeps sizes only. The recorded arguments were all `{"cmd":"true"}`, 14 bytes, and the outputs all this
  // text, 102 bytes: both are put back.
  const succeeded =
    'Chunk ID: 000000\nWall time: 0.0000 seconds\nProcess exited with code 0\nOriginal token count: 0\nOutput:\n';
  assert.equal(Buffer.byteLength(succeeded), 102);
  const lines = replayLines(fixture, { session: 'unused', model: f.profile.model.modelId, effort: 'low' }).map((line) =>
    line
      .replace(`"arguments":"${'x'.repeat(14)}"`, () => `"arguments":${JSON.stringify('{"cmd":"true"}')}`)
      .replace(`"output":"${'x'.repeat(102)}"`, () => `"output":${JSON.stringify(succeeded)}`)
  );
  const file = path.join(f.root, 'replay.ndjson');
  await fs.writeFile(file, lines.join('\n'));
  const { outcome, prepared } = await solve(f, [], {
    replayTurnFile: file,
    replayIds: { threadId: 'id-1', turnId: 'id-2' },
  });
  assert.equal(outcome.failure, 'computation_budget', JSON.stringify([outcome.failure, outcome.detail]));
  assert.equal(outcome.launch!.emptyCommandStop, true);
  const record = JSON.parse(await fs.readFile(`${prepared.directory}/computation.json`, 'utf8'));
  assert.equal(record.commands.length, 41);
});

test('openai: a harness that cannot take a notice loses nothing but the notice', {
  skip: !supportsNativeComputation(),
}, async () => {
  const f = await computingFixture(roots, 'openai');
  const { outcome, told } = await solve(f, [...work(1), ...Array.from({ length: 12 }, () => ({ command: 'true' }))], {
    missingMethods: ['turn/steer'],
  });
  assert.equal(outcome.failure, null, JSON.stringify([outcome.failure, outcome.detail]));
  assert.deepEqual(told, []);
  assert.equal(outcome.launch!.notices, undefined);
});

test('anthropic: a turn the harness starts for a notice it read too late does not touch the answer', {
  skip: !supportsNativeComputation(),
}, async () => {
  const f = await computingFixture(roots, 'anthropic');
  const { outcome, told } = await solve(f, [...work(1), ...idle(12)], {
    turnAfterResult: true,
    submissions: [],
  });
  assert.equal(outcome.failure, null, JSON.stringify([outcome.failure, outcome.detail]));
  assert.deepEqual([outcome.state, told.length], ['returned', 1]);
  assert(outcome.research);
});

test('Claude Code reads its input as a stream exactly when the session can be told something', async () => {
  const f = await nativeFixture(roots, 'anthropic');
  const format = (request: Parameters<typeof claudeControls>[0]) => {
    const flags = claudeControls(request);
    return flags[flags.indexOf('--input-format') + 1];
  };
  assert.equal(f.request.task.launch.notices, true);
  assert.equal(format(f.request), 'stream-json');
  const { notices: _notices, ...launch } = f.request.task.launch;
  assert.equal(format({ ...f.request, task: { ...f.request.task, launch } }), 'text');
});
