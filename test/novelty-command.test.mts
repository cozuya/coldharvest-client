import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { noveltyContextSchema } from '@coldharvest/contracts/go-v2';
import { fixtureId, fixtureTime, outputFixtures } from '@coldharvest/contracts/go-v2/fixtures';
import { parseArguments } from '../src/args.ts';
import { outputIssues } from '../src/launch/output.ts';
import { noveltyDelivery } from '../src/launch/novelty-pending.ts';
import type { LaunchExecutionOutcome } from '../src/providers/types.ts';
import {
  leanCheckedRevision,
  papersNeedSignInLine,
  runNoveltyCommand,
  selectNoveltyAttempt,
  sentPapers,
} from '../src/launch/novelty-command.ts';
import { LookupUnavailable } from '../src/launch/novelty-http.ts';
import type { NoveltyIndexEntry } from '../src/launch/novelty-index.ts';
import { PromptCancelled } from '../src/ui/local.ts';
import { verificationHintSelector } from '../src/launch/verification-selector.ts';
import { runNoveltyLabel, type NoveltyOthers, type NoveltyTarget } from '../src/launch/novelty-others.ts';
import { noveltyCard } from '../src/launch/novelty-report.ts';
import { LaunchServiceError } from '../src/launch/service.ts';
import { TransportError } from '../src/http.ts';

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
    shown: [
      'Nothing to check. None of your attempts is on CH-78, on this machine or on the service. To check another participant’s result for prior work, name it by its run number: ch novelty <run number>',
    ],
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

// HB31: another participant's public result, as the service's lookup describes it.
const othersTarget = (over: Partial<NoveltyTarget> = {}): NoveltyTarget => ({
  own: false,
  attemptId: fixtureId(90),
  resultRevisionId: fixtureId(91),
  runNumber: 123,
  targetNo: 40,
  outcome: 'standard_met',
  solver: { label: 'other-solver', handle: 'other-solver' },
  available: true,
  refusal: null,
  newest: null,
  runNovelty: { status: 'not_checked', corrected: false, by: null },
  ...over,
});
/** The reader, as the service names them. */
const you = { label: 'Me', handle: 'me-handle' };
type OthersFake = {
  find?: (query: { run: string } | { result: string }, signal: AbortSignal) => Promise<NoveltyTarget>;
  list?: () => Promise<{ results: NoveltyTarget[]; more: boolean }>;
};
const runOthers = async (
  selector: string,
  {
    others,
    answers = {},
    doi,
    yes = false,
    entries = [early],
    remote = [],
    lookupFails = false,
    refuse,
    opens = false,
  }: {
    /** Attempts only the service has (made on another machine): a lookup by ID or a full read takes them in. */
    remote?: NoveltyIndexEntry[];
    /** The lookup by ID fails (the service no longer returns a listed attempt). */
    lookupFails?: boolean;
    /** Whether the account's own results folder may be opened (the own check then goes on to the service). */
    opens?: boolean;
    /** The service operation that refuses this sign-in (FORBIDDEN). */
    refuse?: string;
    others?: OthersFake | null;
    answers?: { confirm?: boolean | null; choose?: string | null };
    doi?: string;
    yes?: boolean;
    entries?: NoveltyIndexEntry[];
  }
) => {
  const shown: string[] = [];
  const asked: string[] = [];
  const found: unknown[] = [];
  const called: string[] = [];
  const opened: string[] = [];
  // The IDs each lookup asked for, and how many full reads of the account there were.
  const lookups: string[][] = [];
  let refreshes = 0;
  const options = {
    commandName: 'ch',
    signal,
    localPaths: async () => new Map(),
    routes: [{ provider: 'openai', mode: 'subscription' }],
    ui: {
      ...silent,
      line: async (message: string) => void shown.push(message),
      confirm: async (question: string) => {
        asked.push(question);
        if (answers.confirm === undefined) assert.fail('unexpected confirmation: ' + question);
        return answers.confirm;
      },
      choose: async (question: string, choices: { value: string; label: string; hint?: string }[]) => {
        asked.push(
          question + ' ' + choices.map(({ label, hint }) => label + (hint ? ' (' + hint + ')' : '')).join(' | ')
        );
        if (answers.choose === undefined) assert.fail('unexpected choice: ' + question);
        return answers.choose;
      },
    },
    index: {
      readNumbered: async () => entries,
      rebuild: async () => assert.fail('An existing index is not rebuilt.'),
      refresh: async () => {
        refreshes++;
        return [...entries, ...remote];
      },
      addTargetAttempts: async (_target: string, ids: readonly string[]) => {
        lookups.push([...ids]);
        if (lookupFails) throw new LaunchServiceError('NOT_FOUND', null, 'readNoveltyAttempt');
        return [...entries, ...remote.filter(({ attemptId }) => ids.includes(attemptId))];
      },
      upsert: async () => assert.fail('Another participant’s result is never written to this machine’s run index.'),
    },
    root: await mkdtemp(path.join(os.tmpdir(), 'ch-novelty-others-')),
    service: {
      call: async (operation: string) => {
        called.push(operation);
        if (operation === refuse) throw new LaunchServiceError('FORBIDDEN');
        if (operation === 'listNoveltyLanes')
          return {
            lanes: [{ profile: { model: { provider: 'openai', mode: 'subscription', modelId: 'gpt-6-luna' } } }],
          };
        assert.fail('nothing is read or started here: ' + operation);
      },
    },
    resultsPathAllowed: async (_location: string | null, attemptId: string) => {
      opened.push(attemptId);
      return opens;
    },
    refreshResults: async () => assert.fail('Another participant’s result has no results folder here.'),
    ...(others !== null && {
      others: {
        // The service's replies: each names the reader too.
        list: async (targetRef: string) => {
          if (!others?.list) assert.fail('nothing is listed');
          return { targetNo: Number(targetRef.replace(/^CH-/u, '')), ...(await others.list()), you };
        },
        find: async (query: { run: string } | { result: string }) => {
          found.push(query);
          return { target: others?.find ? await others.find(query, signal) : othersTarget(), you };
        },
      } satisfies NoveltyOthers,
    }),
  } as unknown as Parameters<typeof runNoveltyCommand>[1];
  try {
    const code = await runNoveltyCommand({ selector, yes, ...(doi && { doi }) }, options);
    return { code, shown, asked, found, called, opened, lookups, refreshes };
  } finally {
    await rm(options.root, { recursive: true, force: true });
  }
};

test('HB31: novelty takes another participant’s result by its run number: whose it is, its last check and the credit come before any spend', async () => {
  // Nothing on record: the ordinary question, naming the run.
  let ran = await runOthers('123', { answers: { confirm: false } });
  assert.equal(ran.code, 0);
  assert.deepEqual(ran.found, [{ run: '123' }]);
  assert.deepEqual(ran.shown, [
    'Run 123 · CH-40 · solved by other-solver',
    'No novelty check on record.',
    'This check will be public: run 123’s page credits it to you (me-handle).',
    'Novelty check skipped.',
  ]);
  assert.deepEqual(ran.asked, ['Check run 123 (CH-40) for earlier work with OpenAI (subscription)?']);
  // Nothing but the lanes is read: no context, no start, no results folder.
  assert.deepEqual(ran.called, ['listNoveltyLanes']);
  assert.deepEqual(ran.opened, []);
  // A usable check on record is not repeated unasked; the reader's own is "by you".
  const newest = {
    checkedAt: '2026-12-20T10:00:00Z',
    by: { label: 'someone', handle: 'someone', mine: false },
    usable: true,
  };
  ran = await runOthers('123', {
    others: { find: async () => othersTarget({ newest }) },
    answers: { confirm: null },
  });
  assert.equal(ran.code, 2);
  assert.equal(ran.shown[1], 'Newest novelty check 2026-12-20 by someone.');
  assert.deepEqual(ran.asked, [
    'Run 123 already has a novelty check. Check it for earlier work again with OpenAI (subscription)?',
  ]);
  assert.equal(ran.shown.at(-1), 'Use --yes to confirm this check without an interactive terminal.');
  ran = await runOthers('123', {
    others: {
      find: async () =>
        othersTarget({ newest: { ...newest, by: { label: 'Me', handle: null, mine: true }, usable: false } }),
    },
    answers: { confirm: false },
  });
  assert.equal(ran.shown[1], 'Newest novelty check 2026-12-20 by you (no usable report).');
  assert.match(ran.asked[0]!, /^Check run 123/);
  // A result ID that is none of the account's attempts is looked up too.
  ran = await runOthers(fixtureId(91), { answers: { confirm: false } });
  assert.deepEqual(ran.found, [{ result: fixtureId(91) }]);
  // --doi names a paper for another participant's check too, and says that the name will be public before anything runs.
  ran = await runOthers('123', { doi: '10.1000/example', answers: { confirm: false } });
  assert.ok(
    ran.shown.includes('Paper to check · 10.1000/example · This identifier will be public with the new search.')
  );
  assert.equal(ran.asked.length, 1);
});

test('HB31: another participant’s result refused to this sign-in, missing, or the account’s own', async () => {
  // An older sign-in reads nothing.
  let ran = await runOthers('123', { others: null });
  assert.equal(ran.code, 3);
  assert.deepEqual(ran.shown, [
    'This sign-in was made by an earlier version of ch, which cannot check other participants’ results for prior work. Run ch login, then ch novelty again. Nothing was started.',
  ]);
  // So does an ID that is none of the account's attempts: it names another participant's result.
  ran = await runOthers(fixtureId(91), { others: null });
  assert.deepEqual([ran.code, ran.called], [3, []]);
  assert.match(ran.shown.join('\n'), /^This sign-in was made by an earlier version of ch, which cannot check other/);
  // A session the service finds older than go-v2.75 says the same.
  ran = await runOthers('123', {
    others: {
      find: async () => {
        throw new LaunchServiceError('PROTOCOL_UNSUPPORTED');
      },
    },
  });
  assert.deepEqual(
    [ran.code, ran.shown],
    [
      3,
      [
        'This sign-in was made by an earlier version of ch, which cannot check other participants’ results for prior work. Run ch login, then ch novelty again. Nothing was started.',
      ],
    ]
  );
  // A guest: verify's sentence, in novelty's words.
  const guest = "Checking other participants' results for prior work needs a signed-in account. Run ch login";
  ran = await runOthers('123', {
    others: { find: async () => othersTarget({ available: false, refusal: 'not_allowed' }) },
  });
  assert.deepEqual([ran.code, ran.shown], [3, [guest]]);
  ran = await runOthers('123', {
    others: {
      find: async () => {
        throw new LaunchServiceError('FORBIDDEN');
      },
    },
  });
  assert.deepEqual([ran.code, ran.shown], [3, [guest]]);
  ran = await runOthers('123', {
    others: { find: async () => othersTarget({ available: false, refusal: 'not_supported' }) },
  });
  assert.deepEqual(
    [ran.code, ran.shown],
    [0, ['Nothing to check. Run 123 (CH-40) has no result that can be checked for prior work.']]
  );
  // The service decides at the check's start: a refused context starts nothing, whatever the lookup said.
  ran = await runOthers('123', { refuse: 'readNoveltyContext', yes: true });
  assert.deepEqual([ran.code, ran.shown.at(-1), ran.called], [3, guest, ['readNoveltyContext']]);
  // go-v2.76: a guest's own run reads not_allowed, and starts nothing.
  ran = await runOthers('123', {
    others: { find: async () => othersTarget({ own: true, available: false, refusal: 'not_allowed' }) },
  });
  assert.deepEqual(
    [ran.code, ran.shown, ran.called],
    [3, ['Novelty checks need a signed-in account. Run ch login'], []]
  );
  // The account's own attempt keeps the service's own refusal, as before.
  await assert.rejects(runOthers(early.attemptId, { refuse: 'readNoveltyContext', yes: true, opens: true }), {
    code: 'FORBIDDEN',
  });
  // A run that is not public; a bare number of a CH the account has an attempt on names that too.
  ran = await runOthers('40', {
    others: {
      find: async () => {
        throw new LaunchServiceError('NOT_FOUND');
      },
    },
  });
  assert.deepEqual(
    [ran.code, ran.shown],
    [2, ['No public run 40 was found.', 'To check your attempt on CH-40, run ch novelty CH-40']]
  );
  // The account's own run is its attempt, checked as any of its own.
  ran = await runOthers('123', {
    others: {
      find: async () =>
        othersTarget({ own: true, attemptId: early.attemptId, resultRevisionId: early.eligibleResultId! }),
    },
    yes: true,
  });
  assert.deepEqual([ran.code, ran.opened], [3, [early.attemptId]]);
});

test('HB31: novelty CH-N lists the public results with their last checks and offers another participant’s', async () => {
  const listed = {
    results: [
      othersTarget({
        runNumber: 124,
        newest: {
          checkedAt: '2026-12-21T00:00:00Z',
          by: { label: 'someone', handle: null, mine: false },
          usable: true,
        },
      }),
      othersTarget({
        runNumber: 123,
        own: true,
        attemptId: early.attemptId,
        solver: { label: 'Me', handle: 'me-handle' },
      }),
      othersTarget({ runNumber: 122, available: false, refusal: 'not_supported', attemptId: fixtureId(92) }),
    ],
    more: true,
  };
  const listing = [
    'Public results on CH-40, newest run first:',
    '  Run 124 · solved by other-solver · newest novelty check 2026-12-21 by someone',
    '  Run 123 · yours · no novelty check on record',
    '  Run 122 · solved by other-solver · nothing to check · no novelty check on record',
    '  Older runs are not listed; name one by its run number: ch novelty <run number>',
  ];
  // The run chosen is read again, by its run number, before anything else is said.
  let ran = await runOthers('CH-40', {
    others: { list: async () => listed, find: async () => listed.results[0]! },
    answers: { choose: 'run:124', confirm: false },
  });
  assert.equal(ran.code, 0);
  assert.deepEqual(ran.shown.slice(0, 5), listing);
  assert.match(
    ran.asked[0]!,
    /^Check which result for prior work\? Yours · CH-40 · Synthetic target · 2026-01-01 .*\| Run 124 · solved by other-solver \(newest novelty check 2026-12-21 by someone\)$/
  );
  assert.deepEqual(ran.found, [{ run: '124' }]);
  assert.equal(ran.shown[5], 'Run 124 · CH-40 · solved by other-solver');
  // A newer result than the one listed starts nothing.
  ran = await runOthers('CH-40', {
    others: {
      list: async () => listed,
      find: async () => ({ ...listed.results[0]!, resultRevisionId: fixtureId(99) }),
    },
    answers: { choose: 'run:124' },
  });
  assert.deepEqual(
    [ran.code, ran.shown.at(-1)],
    [3, 'Run 124 has a newer result than the one listed. Nothing was started. Run ch novelty CH-40 again to see it.']
  );
  // The account's own attempt chosen goes on as before.
  ran = await runOthers('CH-40', { others: { list: async () => listed }, answers: { choose: early.attemptId } });
  assert.deepEqual([ran.code, ran.opened], [3, [early.attemptId]]);
  // With --yes the account's own attempt is checked as before; with none of its own, a run is named.
  ran = await runOthers('CH-40', { others: { list: async () => listed }, yes: true });
  assert.deepEqual([ran.code, ran.opened], [3, [early.attemptId]]);
  ran = await runOthers('CH-40', { others: { list: async () => listed }, yes: true, entries: [] });
  assert.deepEqual(
    [ran.code, ran.shown.at(-1)],
    [2, 'Select a result by its run number: ch novelty <run number> --yes']
  );
  // An older sign-in lists nothing, and checks its own attempt as before.
  ran = await runOthers('CH-40', { others: null, yes: true });
  assert.deepEqual([ran.code, ran.shown, ran.opened], [3, [], [early.attemptId]]);
  // A listing that cannot be read, the network included, is said once; the account's own attempt goes on.
  ran = await runOthers('CH-40', {
    others: {
      list: async () => {
        throw new TransportError('timeout');
      },
    },
    yes: true,
  });
  assert.deepEqual(
    [ran.code, ran.shown, ran.opened],
    [3, ["Couldn't read the public results on CH-40."], [early.attemptId]]
  );
  // With --doi the same results are listed, and the command that checks one of others' repeats the option.
  ran = await runOthers('CH-40', { others: { list: async () => listed }, yes: true, doi: '10.5281/zenodo.42' });
  assert.deepEqual([ran.code, ran.opened], [3, [early.attemptId]]);
  assert.ok(ran.shown.some((line) => line.startsWith('Public results')));
  assert.ok(ran.shown.some((line) => line.includes('ch novelty <run number> --doi <DOI>')));
  // A number that moved says so before another problem's results are listed.
  const moved = { ...early, problem: { ...early.problem, target: 'CH-220193' }, formerTargets: ['CH-40'] };
  ran = await runOthers('CH-40', { others: {}, entries: [moved] });
  assert.deepEqual([ran.code, ran.shown], [2, ['CH-40 is now CH-220193. Run ch novelty CH-220193']]);
});

test('HB31: the run’s novelty is named as the service decides it, with whom it is credited to', () => {
  const label = (runNovelty: NoveltyTarget['runNovelty']) => runNoveltyLabel(othersTarget({ runNovelty }));
  assert.equal(label({ status: 'no_prior_found', corrected: false, by: null }), 'No earlier record found');
  assert.equal(
    label({ status: 'earlier_proof_found', corrected: false, by: { label: 'someone', handle: null, mine: false } }),
    'Earlier record found · credited to someone'
  );
  assert.equal(
    label({ status: 'earlier_proof_found', corrected: false, by: { label: 'Me', handle: 'me-handle', mine: true } }),
    'Earlier record found · credited to you'
  );
  assert.equal(label({ status: 'related_work', corrected: true, by: null }), 'Related work (corrected)');
  assert.equal(label({ status: 'incomplete', corrected: false, by: null }), 'Novelty search incomplete');
  // A run that is not listed has no public novelty to name.
  assert.equal(label(null), null);
});

test('HB31: the closing card of another participant’s result names the run’s label as the service gives it', () => {
  const check = {
    id: fixtureId(95),
    checkedAt: '2026-12-22T00:00:00Z',
    headline: 'No earlier record found',
    verdict: 'not_found',
    input: { problem: { sources: [] }, claim: { outcome: 'standard_met' } },
    providers: [],
  } as unknown as Parameters<typeof noveltyCard>[0];
  const card = noveltyCard(check, {
    time: null,
    report: null,
    target: 'CH-40',
    run: { number: 123, label: 'Earlier work found' },
  });
  assert.deepEqual(
    card.rows.filter((row) => typeof row !== 'string' && row.label === 'Run 123'),
    [{ label: 'Run 123', value: 'Earlier work found' }]
  );
  assert.equal(
    noveltyCard(check, { time: null, report: null }).rows.some(
      (row) => typeof row !== 'string' && row.label.startsWith('Run ')
    ),
    false
  );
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

test('HB32: a paper row the contract refuses is not sent alone, and rows that do not fit the lookup input drop unreadable ones first', () => {
  const read = {
    kind: 'read' as const,
    url: 'https://papers.example.org/a',
    pdfUrl: 'https://papers.example.org/a',
    pdfSha256: 'a'.repeat(64),
    textSha256: 'b'.repeat(64),
    extractor: { name: 'pdftotext', version: '24.02.0' },
    pages: 1,
    totalPages: 1,
    characters: 100,
    cut: false,
    license: null,
  };
  const unreadable = {
    kind: 'unreadable' as const,
    url: 'https://papers.example.org/b',
    pdfUrl: null,
    pdfSha256: null,
    reason: 'no_open_pdf' as const,
    license: null,
  };
  // More pages than any paper row may record: that row alone is not sent.
  const long = {
    ...read,
    url: 'https://papers.example.org/c',
    pdfUrl: 'https://papers.example.org/c',
    pages: 5001,
    totalPages: 5001,
  };
  assert.deepEqual(sentPapers({ lookups: [], lean: [] }, [unreadable, long, read]).papers, [unreadable, read]);
  assert.deepEqual(sentPapers({ lookups: [], lean: [] }, [long]), { lookups: [], lean: [] });
  // Lookups that leave room for the read row but not for both: the unreadable one is not sent.
  const row = (limitation: string) => ({ service: 'OpenAlex' as const, query: 'q', hits: 0, results: [], limitation });
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const lookups: ReturnType<typeof row>[] = [];
  const left = () => 96 * 1024 - bytes({ lookups: [...lookups, row('')], lean: [], papers: [read] });
  while (left() > 2000) lookups.push(row('x'.repeat(Math.min(2000, left() - 100))));
  const room = left();
  const full = { lookups: [...lookups, row('x'.repeat(room))], lean: [] };
  assert.equal(bytes({ ...full, papers: [read] }), 96 * 1024);
  assert.deepEqual(sentPapers(full, [unreadable, read]).papers, [read]);
  // No room at all: nothing is sent.
  const over = { lookups: [...lookups, row('x'.repeat(room + 1))], lean: [] };
  assert.deepEqual(sentPapers(over, [read]), over);
});

test('0.1.31: a check with open papers to read says so when its sign-in is too old to record them, and starts', async () => {
  const blocked = 'https://papers.example.org/article/1.pdf';
  const lead = 'https://papers.example.org/lead.pdf';
  type Case = { papers: boolean; unread: boolean; leads: boolean; doi?: string };
  const run = async ({ papers, unread, leads, doi }: Case) => {
    const shown: string[] = [];
    let sent: { papers?: unknown } | undefined;
    const output = {
      ...outputFixtures().novelty_check,
      sources: [],
      coverage: [{ url: blocked, kind: 'unavailable', material: true, detail: 'The paper could not be opened.' }],
    };
    const attempt = {
      ...early,
      noveltyCheck: unread
        ? [
            {
              checkedAt: '2026-01-04T00:00:00Z',
              input: { problem: early.problem },
              providers: [{ delivery: { provider: 'openai', output } }],
            },
          ]
        : [],
    } as unknown as NoveltyIndexEntry;
    const context = Buffer.from(
      JSON.stringify(
        noveltyContextSchema.parse({
          attempt: {
            attemptId: early.attemptId,
            completedAt: fixtureTime,
            problem: early.problem,
            result: 'partial',
            eligibleResultId: early.eligibleResultId,
            solves: early.solves,
          },
          claim: {
            resultRevisionId: early.eligibleResultId,
            outcome: 'partial',
            statement: 'A synthetic claim.',
            scope: { coverage: 'partial', description: 'Synthetic.', assumptions: [] },
          },
          priorLean: [],
          priorLeanLinks: [],
          ...(leads && {
            screeningLeads: [
              {
                source: { url: lead, role: 'prior_art', title: 'A lead', locator: null },
                locator: null,
                kind: 'material_lead',
              },
            ],
          }),
        })
      )
    );
    const root = await mkdtemp(path.join(os.tmpdir(), 'ch-novelty-papers-'));
    try {
      await assert.rejects(
        runNoveltyCommand({ selector: early.attemptId, yes: true, ...(doi && { doi }) }, {
          commandName: 'ch',
          signal,
          root,
          receipt: 'receipt',
          localPaths: async () => new Map(),
          routes: [{ provider: 'openai', mode: 'subscription' }],
          ui: { ...silent, line: async (message: string) => void shown.push(message) },
          index: { readNumbered: async () => [attempt] },
          resultsPathAllowed: async () => true,
          lookupRetryMs: null,
          lookupReader: async () => {
            throw new LookupUnavailable('timeout');
          },
          ...(papers && {
            papers: {
              extractor: {
                name: 'fake',
                missing: async () => null,
                version: async () => '1',
                extract: async () => assert.fail('no PDF is reached'),
              },
            },
          }),
          service: {
            getContent: async ({ query }: { query: { offset: string; bytes: string } }) =>
              context.subarray(Number(query.offset), Number(query.offset) + Number(query.bytes)),
            call: async (operation: string, _params: unknown, body: { lookupInput: { papers?: unknown } }) => {
              if (operation === 'readNoveltyContext')
                return {
                  context: {
                    id: fixtureId(95),
                    sha256: createHash('sha256').update(context).digest('hex'),
                    byteLength: context.byteLength,
                  },
                };
              if (operation === 'listNoveltyLanes')
                return {
                  lanes: [{ profile: { model: { provider: 'openai', mode: 'subscription', modelId: 'gpt-6-luna' } } }],
                };
              assert.equal(operation, 'startNoveltyCheck');
              shown.push('started');
              sent = body.lookupInput;
              throw new LaunchServiceError('FORBIDDEN');
            },
          },
        } as unknown as Parameters<typeof runNoveltyCommand>[1]),
        (error: unknown) => error instanceof LaunchServiceError && error.code === 'FORBIDDEN'
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    return { shown, sent };
  };
  const said = (shown: string[]) => shown.filter((line) => /won't be read/.test(line));
  // Both an earlier check's unread source and a material lead count; the check then starts without papers.
  const old = await run({ papers: false, unread: true, leads: true });
  assert.deepEqual(said(old.shown), [
    "2 open papers won't be read: this sign-in was made by an earlier version of ch. Run ch login, then run this check again to read them.",
  ]);
  assert.ok(old.shown.indexOf(said(old.shown)[0]!) < old.shown.indexOf('started'));
  assert.equal(old.sent!.papers, undefined);
  assert.deepEqual(said((await run({ papers: false, unread: true, leads: false })).shown), [
    papersNeedSignInLine(1, 'ch'),
  ]);
  // A material lead alone counts too, as for another participant’s result.
  assert.deepEqual(said((await run({ papers: false, unread: false, leads: true })).shown), [
    papersNeedSignInLine(1, 'ch'),
  ]);
  assert.match(papersNeedSignInLine(1, 'ch'), /^1 open paper won't be read: .* to read it\.$/);
  // Nothing to read, or a sign-in that records what it reads: nothing is said.
  assert.deepEqual(said((await run({ papers: false, unread: false, leads: false })).shown), []);
  const current = await run({ papers: true, unread: true, leads: false });
  assert.deepEqual(said(current.shown), []);
  assert.equal((current.sent!.papers as unknown[]).length, 1);
  // The paper named by --doi is tried before any other, under the very address of its lead, and recorded as unread.
  const doi = '10.1234/(Example)01';
  const named = await run({ papers: true, unread: true, leads: true, doi });
  const sent = named.sent as unknown as {
    papers: { kind: string; url: string }[];
    lookups: { query: string; results: { url: string }[] }[];
  };
  const address = 'https://doi.org/10.1234/%28Example%2901';
  assert.deepEqual([sent.papers.length, sent.papers[0]!.kind, sent.papers[0]!.url], [3, 'unreadable', address]);
  assert.equal(sent.lookups.find(({ query }) => query === 'Participant-supplied DOI')?.results[0]?.url, address);
  // An address no public row may hold (an older DOI's semicolon) is not tried; its lead still names it.
  const older = await run({ papers: true, unread: true, leads: false, doi: '10.1234/3.0.CO;2-P' });
  assert.equal((older.sent!.papers as unknown[]).length, 1);
  assert.match(JSON.stringify(older.sent), /https:\/\/doi\.org\/10\.1234\/3\.0\.CO%3B2-P/);
});

test('novelty CH-N reads a result of its own made on another machine by its ID, not the whole account', async () => {
  // The index holds the account's attempts made here, none on CH-40.
  const elsewhere = { ...later, problem: { ...later.problem, target: 'CH-41', targetId: fixtureId(556) } };
  const own = othersTarget({
    runNumber: 123,
    own: true,
    attemptId: early.attemptId,
    resultRevisionId: early.eligibleResultId!,
  });
  const other = othersTarget({ runNumber: 124 });
  const away = { entries: [elsewhere], remote: [early], yes: true };
  // Only the service has the account's attempt: the listing names it, and it is read by its ID.
  let ran = await runOthers('CH-40', {
    ...away,
    others: { list: async () => ({ results: [other, own], more: false }) },
  });
  assert.deepEqual([ran.code, ran.opened, ran.lookups, ran.refreshes], [3, [early.attemptId], [[early.attemptId]], 0]);
  // --doi finds the account's own results the same way.
  ran = await runOthers('CH-40', {
    ...away,
    others: { list: async () => ({ results: [other, own], more: false }) },
    doi: '10.5281/zenodo.42',
  });
  assert.deepEqual([ran.code, ran.opened, ran.lookups, ran.refreshes], [3, [early.attemptId], [[early.attemptId]], 0]);
  // Where the listing cannot tell, the whole account is read, as before: more results than it shows, ...
  ran = await runOthers('CH-40', { ...away, others: { list: async () => ({ results: [other, own], more: true }) } });
  assert.deepEqual([ran.code, ran.opened, ran.lookups, ran.refreshes], [3, [early.attemptId], [], 1]);
  // ... a lookup that fails, ...
  ran = await runOthers('CH-40', {
    ...away,
    lookupFails: true,
    others: { list: async () => ({ results: [other, own], more: false }) },
  });
  assert.deepEqual([ran.code, ran.opened, ran.lookups, ran.refreshes], [3, [early.attemptId], [[early.attemptId]], 1]);
  // ... or a listing that cannot be read, which says so once, where the listing would have been shown.
  ran = await runOthers('CH-40', {
    ...away,
    others: {
      list: async () => {
        throw new TransportError('timeout');
      },
    },
  });
  assert.deepEqual([ran.code, ran.opened, ran.lookups, ran.refreshes], [3, [early.attemptId], [], 1]);
  assert.deepEqual(ran.shown, ["Couldn't read the public results on CH-40."]);
  // An attempt this index holds with another result to check than the listing's was read before it changed: the
  // missing one listed beside it is not taken in by ID.
  const missing = { ...early, attemptId: fixtureId(558) };
  const listedMissing = othersTarget({
    runNumber: 125,
    own: true,
    attemptId: missing.attemptId,
    resultRevisionId: early.eligibleResultId!,
  });
  ran = await runOthers('CH-40', {
    entries: [elsewhere, { ...early, eligibleResultId: fixtureId(557) }],
    remote: [missing],
    others: { list: async () => ({ results: [other, listedMissing, own], more: false }) },
    yes: true,
  });
  assert.deepEqual([ran.lookups, ran.refreshes], [[], 0]);
});
