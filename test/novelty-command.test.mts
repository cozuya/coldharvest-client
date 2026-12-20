import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { readFile } from 'node:fs/promises';
import { fixtureId, outputFixtures } from '@coldharvest/contracts/go-v2/fixtures';
import { parseArguments } from '../src/args.ts';
import { outputIssues } from '../src/launch/output.ts';
import { noveltyDelivery } from '../src/launch/novelty-pending.ts';
import type { LaunchExecutionOutcome } from '../src/providers/types.ts';
import { leanCheckedRevision, runNoveltyCommand, selectNoveltyAttempt } from '../src/launch/novelty-command.ts';
import type { NoveltyIndexEntry } from '../src/launch/novelty-index.ts';
import { PromptCancelled } from '../src/ui/local.ts';
import { verificationHintSelector } from '../src/launch/verification-selector.ts';

const entry = (number: number, completedAt: string, eligible = true): NoveltyIndexEntry => {
  const resultRevisionId = fixtureId(number + 10);
  return {
    version: 1,
    participantId: fixtureId(70),
    attemptId: fixtureId(number),
    completedAt,
    problem: {
      targetId: fixtureId(40),
      target: 'CH-40',
      targetVersionId: fixtureId(41),
      targetVersion: 1,
      title: 'Synthetic target',
      statement: 'Synthetic statement.',
      assumptions: null,
      successStandard: null,
      sources: [],
    },
    result: 'standard_met',
    solves: [
      {
        resultRevisionId,
        provider: 'openai',
        model: 'gpt-6-luna',
        outcome: 'standard_met',
        review: eligible ? 'supports' : null,
        targetMatch: 'exact',
      },
    ],
    eligibleResultId: eligible ? resultRevisionId : null,
    resultsPath: null,
    noveltyCheck: [],
    verified: null,
  };
};
const early = entry(1, '2026-01-01T00:00:00Z');
const later = entry(2, '2026-01-02T00:00:00Z');
const ineligible = entry(3, '2026-01-03T00:00:00Z', false);
const signal = new AbortController().signal;
const select = (
  entries: NoveltyIndexEntry[],
  ui: Parameters<typeof selectNoveltyAttempt>[2],
  selector: string | null = null,
  yes = false
) => selectNoveltyAttempt(entries, { selector, yes }, ui, 'ch', signal, [{ provider: 'openai', mode: 'subscription' }]);
const silent = {
  async choose(): Promise<never> {
    throw new Error('unexpected select');
  },
  async confirm(): Promise<never> {
    throw new Error('unexpected confirmation');
  },
  async line() {},
};

test('#179: after a novelty check, verify is suggested only for a result whose current Lean check did not pass', () => {
  const check = (id: string, resultRevisionId: string, status: string) => ({ id, resultRevisionId, status });
  const entry = (...verified: ReturnType<typeof check>[]) => ({ verified }) as never;
  assert.equal(leanCheckedRevision(entry(check('a', 'r1', 'passed')), 'r1'), true);
  // Not checked, failed, an older revision's pass, or a pass superseded by a later check of another revision.
  assert.equal(leanCheckedRevision({ verified: null } as never, 'r1'), false);
  assert.equal(leanCheckedRevision(entry(check('a', 'r1', 'failed')), 'r1'), false);
  assert.equal(leanCheckedRevision(entry(check('a', 'r0', 'passed')), 'r1'), false);
  assert.equal(leanCheckedRevision(entry(check('a', 'r1', 'passed'), check('b', 'r2', 'failed')), 'r1'), false);
});

test('novelty CLI accepts the catalog name and exact attempt ID with explicit consent', () => {
  assert.deepEqual(parseArguments(['novelty', 'ch-40', '--yes']), {
    ok: true,
    command: { kind: 'novelty', selector: 'CH-40', yes: true },
  });
  assert.deepEqual(parseArguments(['novelty', early.attemptId]), {
    ok: true,
    command: { kind: 'novelty', selector: early.attemptId, yes: false },
  });
  const doi = '10.1234/synthetic.7';
  for (const option of [['--doi', doi], ['--doi=' + doi]])
    assert.deepEqual(parseArguments(['novelty', 'ch-40', ...option, '--formalizer', 'openai']), {
      ok: true,
      command: { kind: 'novelty', selector: 'CH-40', yes: false, formalizer: 'openai', doi },
    });
  for (const id of ['10.1016/S0021-8693(03)00123-4', '10.1002/(SICI)1234(2001)1:2<3::EXAMPLE>3.0.CO;2-Z'])
    assert.equal(parseArguments(['novelty', '--doi', id]).ok, true);
  for (const value of [
    '',
    'https://doi.org/' + doi,
    doi + '?x=y',
    doi + '#ref',
    doi + '/..',
    doi + '/./a',
    doi + '//a',
    doi + '/%2e%2e',
    doi + '/a\\b',
    doi + '\n',
    doi.repeat(15),
  ])
    assert.equal(parseArguments(['novelty', '--doi', value]).ok, false);
  assert.deepEqual(parseArguments(['check', '--novelty']), { ok: true, command: { kind: 'check', novelty: true } });
  assert.deepEqual(parseArguments(['check', '--verify']), { ok: true, command: { kind: 'check', verify: true } });
  for (const args of [
    ['novelty', 'some-title'],
    ['novelty', '--doi'],
    ['novelty', '--doi', doi, '--doi=' + doi],
    ['verify', '--doi', doi],
    ['publish', '--doi', doi],
    ['novelty', '--yes', '--yes'],
    ['novelty', 'CH-40', 'CH-41'],
    ['check', 'CH-40'],
    ['check', '--novelty', '--verify'],
  ])
    assert.equal(parseArguments(args).ok, false);
});

test('novelty discloses the public DOI before asking to run the providers', async () => {
  const shown: string[] = [];
  const selected = await selectNoveltyAttempt(
    [early],
    { selector: early.attemptId, yes: false, doi: '10.1234/example' },
    {
      ...silent,
      async line(message) {
        shown.push(message);
      },
      async confirm(prompt) {
        shown.push(prompt);
        return false;
      },
    },
    'ch',
    signal,
    [{ provider: 'openai', mode: 'subscription' }]
  );
  assert.deepEqual(selected, { code: 0 });
  assert.deepEqual(shown.slice(1), [
    'Paper to check · 10.1234/example · This identifier will be public with the new search.',
    'Check CH-40 for earlier work with OpenAI (subscription)?',
    'Novelty check skipped.',
  ]);
});

test('novelty skips empty and ineligible selections without prompting', async () => {
  assert.deepEqual(await select([ineligible], silent), { code: 0 });
  assert.deepEqual(await select([early, ineligible], silent, ineligible.attemptId, true), { code: 0 });
  assert.deepEqual(await select([early, ineligible], silent, null, true), { attempt: early });
  assert.deepEqual(await select([early, later, ineligible], silent, 'CH-40', true), { attempt: later });
  assert.deepEqual(await select([early, later], silent, early.attemptId, true), { attempt: early });
  assert.deepEqual(await select([early, later], silent, null, true), { code: 2 });
});

test('novelty and verification hints choose the catalog number or a unique short ID', async () => {
  const attempt = { ...early, verified: [], attemptId: '9ef0e008-4b3f-4cc5-a51f-cf21d83962c3' };
  const other = { ...later, verified: [], attemptId: 'd81fbfc2-d149-4253-9cbf-19ca6cb46e00' };
  assert.equal(verificationHintSelector(attempt, [attempt]), 'CH-40');
  const prefix = verificationHintSelector(attempt, [attempt, other]);
  assert.equal(prefix, '9ef0e008');
  assert.deepEqual(parseArguments(['verify', prefix, '--yes']), {
    ok: true,
    command: { kind: 'verify', selector: prefix, yes: true },
  });
  assert.deepEqual(parseArguments(['novelty', prefix, '--yes']), {
    ok: true,
    command: { kind: 'novelty', selector: prefix, yes: true },
  });
  assert.deepEqual(await select([attempt, other], silent, prefix, true), { attempt });
  assert.equal(parseArguments(['verify', '9ef0e00']).ok, false);
  const collision = { ...other, attemptId: '9ef0e008-5b3f-4cc5-a51f-cf21d83962c3' };
  assert.equal(verificationHintSelector(attempt, [attempt, collision]), '9ef0e0084');
  assert.deepEqual(await select([attempt, { ...collision, eligibleResultId: null }], silent, prefix, true), {
    code: 2,
  });
  assert.equal(verificationHintSelector(attempt, [{ ...attempt, verified: null }]), attempt.attemptId);
});

test('novelty checks the selected results location before requesting consent or provider routes', async () => {
  const resultsPath = '/mnt/c/old-results';
  const result = await selectNoveltyAttempt(
    [{ ...early, resultsPath }],
    { selector: early.attemptId, yes: false },
    silent,
    'ch',
    signal,
    async () => assert.fail('read provider routes before checking destination'),
    async (selected) => {
      assert.equal(selected, resultsPath);
      return false;
    }
  );
  assert.deepEqual(result, { code: 3 });
});

test('novelty asks to confirm one attempt and offers selection for several', async () => {
  const shown: string[] = [];
  const ui = {
    ...silent,
    async choose<T extends string>(_message: string, options: readonly { value: T; label: string; hint?: string }[]) {
      assert.match(options[0]!.label, /CH-40.*Synthetic target.*2026-01-02/);
      assert.equal(options[0]!.hint, 'Solved as stated');
      assert.deepEqual(
        options.map(({ value }) => value),
        [later.attemptId, early.attemptId]
      );
      return options[1]!.value;
    },
    async line(message: string) {
      shown.push(message);
    },
    async confirm(message: string) {
      // #92 B4: the question names the routes; there is no separate line for them.
      assert(!shown.some((line) => line.startsWith('Enabled on this machine')));
      assert.equal(message, 'Check CH-40 for earlier work with OpenAI (subscription)?');
      return true;
    },
  };
  assert.deepEqual(await select([early, later, ineligible], ui), { attempt: early });
  assert.deepEqual(await select([early], { ...silent, confirm: async () => false }), { code: 0 });
  assert.deepEqual(await select([early], { ...silent, confirm: async () => null }), { code: 2 });
  await assert.rejects(
    select([early], {
      ...silent,
      confirm: async () => {
        throw new PromptCancelled();
      },
    }),
    PromptCancelled
  );
});

test('#156: novelty selects a renumbered target by its current number; a former one names the new number', async () => {
  const at = '2026-12-13T00:00:00.000Z';
  const renumbered = {
    ...early,
    problem: { ...early.problem, target: 'CH-220193' },
    formerTargets: ['CH-40'],
    numberedAt: at,
  };
  const lines = () => {
    const shown: string[] = [];
    return { shown, ui: { ...silent, line: async (message: string) => void shown.push(message) } };
  };
  {
    const { shown, ui } = lines();
    const confirm = async (message: string) => {
      assert.equal(message, 'Check CH-220193 for earlier work with OpenAI (subscription)?');
      return true;
    };
    assert.deepEqual(await select([renumbered], { ...ui, confirm }, 'CH-220193'), { attempt: renumbered });
    assert.deepEqual(shown, ['CH-220193 · Synthetic target · Solved as stated · 2026-01-01']);
  }
  // The former number starts nothing; the last line names the number to use.
  {
    const { shown, ui } = lines();
    assert.deepEqual(await select([renumbered], ui, 'CH-40'), { code: 2 });
    assert.deepEqual(shown, ['CH-40 is now CH-220193. Run ch novelty CH-220193']);
  }
  // CH-40 now names another target, whose attempt has no supported solve: the renumbered attempt is not checked.
  const holder = {
    ...ineligible,
    problem: { ...ineligible.problem, targetId: fixtureId(50), target: 'CH-40' },
    numberedAt: at,
  };
  {
    const { shown, ui } = lines();
    assert.deepEqual(await select([renumbered, holder], ui, 'CH-40'), { code: 0 });
    assert.deepEqual(shown, ['Nothing to check. The selected target or attempt has no indexed supported solve.']);
  }
  // A row not read yet that names CH-220193 for another target cannot be told apart from the confirmed one.
  {
    const { shown, ui } = lines();
    const unread = { ...holder, problem: { ...holder.problem, target: 'CH-220193' }, numberedAt: undefined };
    assert.deepEqual(await select([renumbered, unread], ui, 'CH-220193'), { code: 2 });
    assert.match(shown.at(-1)!, /^CH-220193 may now be another problem’s number/);
  }
});

test('#179 W8g: novelty reads the service’s attempt list once before a selector names nothing', async () => {
  // Made on another machine: only the service lists it until the index reads that list again.
  const elsewhere = {
    ...later,
    problem: { ...later.problem, targetId: fixtureId(77), target: 'CH-77' },
  };
  const run = async (selector: string, remote: NoveltyIndexEntry[]) => {
    const shown: string[] = [];
    const opened: string[] = [];
    let refreshes = 0;
    const options = {
      commandName: 'ch',
      signal,
      localPaths: async () => new Map(),
      ui: { ...silent, line: async (message: string) => void shown.push(message) },
      index: {
        readNumbered: async () => [early],
        rebuild: async () => assert.fail('An existing index is not rebuilt.'),
        refresh: async () => {
          refreshes++;
          return [early, ...remote];
        },
      },
      // The selected attempt stops here, before anything is read or spent.
      resultsPathAllowed: async (_location: string | null, attemptId: string) => {
        opened.push(attemptId);
        return false;
      },
    } as unknown as Parameters<typeof runNoveltyCommand>[1];
    const code = await runNoveltyCommand({ selector, yes: true }, options);
    return { code, shown, opened, refreshes };
  };
  assert.deepEqual(await run('CH-77', [elsewhere]), {
    code: 3,
    shown: [],
    opened: [elsewhere.attemptId],
    refreshes: 1,
  });
  assert.deepEqual(await run(elsewhere.attemptId, [elsewhere]), {
    code: 3,
    shown: [],
    opened: [elsewhere.attemptId],
    refreshes: 1,
  });
  // An indexed attempt reads nothing more.
  assert.equal((await run('CH-40', [elsewhere])).refreshes, 0);
  // Still missing once the list is read: the line says why.
  assert.deepEqual(await run('CH-78', [elsewhere]), {
    code: 0,
    shown: ['Nothing to check. None of your attempts is on CH-78, on this machine or on the service.'],
    opened: [],
    refreshes: 1,
  });
  assert.deepEqual(await run('abcdef01', []), {
    code: 2,
    shown: [
      'This prefix matches none of your attempts, on this machine or on the service. Check the ID or use a full attempt ID.',
    ],
    opened: [],
    refreshes: 1,
  });
});

test('novelty recheck consent identifies the selected solve and its last result without a picker', async () => {
  const shown: string[] = [];
  const checked = {
    ...later,
    // A check no report came back from: the label says its stored headline as it is.
    noveltyCheck: [
      {
        checkedAt: '2026-01-04T00:00:00Z',
        headline: 'Found related work',
        input: { problem: { sources: [] } },
        providers: [],
      },
    ],
  } as unknown as NoveltyIndexEntry;
  checked.solves = [{ ...later.solves[0]!, outcome: 'partial' }];
  const sameLabel = { ...checked, attemptId: early.attemptId };
  const ui = {
    ...silent,
    line: async (message: string) => {
      shown.push(message);
    },
    confirm: async () => false,
  };
  assert.deepEqual(await select([checked, sameLabel], ui, 'CH-40'), { code: 0 });
  assert.match(shown[0]!, /Partial progress.*2026-01-02.*Last check 2026-01-04.*Found related work/);
  assert.ok(shown[0]!.endsWith(checked.attemptId));
});

test('post-solve output must cite only frozen local Lean artifact addresses', () => {
  const output = {
    ...outputFixtures().novelty_check,
    lean: [
      {
        url: '/v2/artifacts/' + fixtureId(31),
        kind: 'statement',
        matchesTarget: 'exact',
        declaration: 'synthetic',
        commit: null,
        repository: null,
        file: 'synthetic.lean',
        leanVersion: null,
        mathlibVersion: null,
      },
    ],
  };
  const context = {
    targetVersionId: fixtureId(41),
    resultRevisionId: null,
    snapshotId: null,
    findingIds: [],
    artifactIds: [],
    offeredTargetIds: [],
    selectedFieldKeys: [],
    producedPaths: [],
  };
  const finding = { findingId: fixtureId(55), status: 'unclear', sourceIndices: [], note: 'Limited access.' };
  const assessed = { ...output, lean: [], findings: [finding] };
  assert.deepEqual(outputIssues('novelty_check', assessed, context), [
    { path: 'findings.0.findingId', rule: 'reference_binding' },
  ]);
  assert.deepEqual(outputIssues('novelty_check', assessed, { ...context, findingIds: [finding.findingId] }), []);
  assert.deepEqual(outputIssues('novelty_check', output, context), [{ path: 'lean.0.url', rule: 'reference_binding' }]);
  assert.deepEqual(outputIssues('novelty_check', output, { ...context, artifactIds: [fixtureId(31)] }), []);
});

test('post-solve novelty stores subscription fetch summaries as snippets and retains provider prose', async () => {
  const fixture = JSON.parse(
    await readFile(new URL('./fixtures/novelty-lookups/subscription-access.json', import.meta.url), 'utf8')
  );
  const output = { ...outputFixtures().novelty_check, sources: fixture.sources };
  const receipt = { state: 'returned', failure: null, research: { output } } as unknown as LaunchExecutionOutcome;
  const subscription = await noveltyDelivery('anthropic', 'subscription', null, receipt, null, []);
  assert.deepEqual(
    subscription.output?.sources.map(({ access }) => access),
    ['snippet', 'abstract']
  );
  assert.deepEqual(
    subscription.output?.sources.map(({ evidence }) => evidence),
    fixture.sources.map(({ evidence }: { evidence: string }) => evidence)
  );
  assert.equal(fixture.sources[0].access, 'full_text', 'the recorded provider outcome is unchanged');
  const direct = await noveltyDelivery('anthropic', 'api_key', null, receipt, null, []);
  assert.deepEqual(direct.output, output);
  const nativePaid = await noveltyDelivery(
    'anthropic',
    'api_key',
    null,
    { ...receipt, launch: { ...receipt.launch!, submitted: true } },
    null,
    []
  );
  assert.deepEqual(nativePaid.output, subscription.output);
});

test('CH-110 delivers the accepted novelty report when cleanup times out after turn completion', async () => {
  const stream = JSON.parse(
    gunzipSync(
      await readFile(new URL('./fixtures/streams/ch110-novelty-completed.json.gz', import.meta.url))
    ).toString()
  );
  const terminal = stream.frames.findLast((frame: { method?: string }) => frame.method === 'turn/completed').params;
  assert.equal(terminal.turn.status, 'completed');
  const output = outputFixtures().novelty_check;
  const receipt = {
    state: 'unknown',
    failure: 'timeout',
    identity: { executionId: fixtureId(17), sessionId: terminal.threadId, requestId: terminal.turn.id },
    profile: {
      mode: 'subscription',
      elapsedMs: 126406,
      termination: null,
      control: {
        clientExecutionId: fixtureId(17),
        localStop: 'other_limit',
        localProcess: 'unknown',
        terminal: {
          harness: 'codex',
          status: terminal.turn.status,
          providerSessionId: terminal.threadId,
          providerRequestId: terminal.turn.id,
        },
      },
    },
    launch: { terminalStatus: 'completed', submitted: true, submissions: { calls: 2, rejected: 1, accepted: 1 } },
    research: { role: 'novelty_check', output },
  };
  const deliver = (value: typeof receipt) =>
    noveltyDelivery('openai', 'subscription', null, value as unknown as LaunchExecutionOutcome, null, []);
  assert.deepEqual((await deliver(receipt)).output, output);
  for (const changed of [
    { ...receipt, failure: 'refusal' },
    { ...receipt, profile: { ...receipt.profile, termination: 'task_timeout' } },
    { ...receipt, launch: { ...receipt.launch, submitted: false } },
    { ...receipt, identity: { ...receipt.identity, requestId: 'different-turn' } },
  ])
    assert.equal((await deliver(changed as typeof receipt)).output, null);
});
