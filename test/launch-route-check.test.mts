// The route check (#57 R7c): which routes a plan is checked on, one check task on the native adapters, what
// has changed since the last passing check.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { gunzipSync } from 'node:zlib';
import { contentStrings, replayLines } from '../scripts/stream-fixture.mts';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { profileFixture } from '@coldharvest/contracts/go-v2/fixtures';
import {
  executionProfileSchema,
  publicationLaneSchema,
  publicationTurns,
  type ExecutionProfile,
} from '@coldharvest/contracts/go-v2';
import {
  changedSince,
  checkLimit,
  checkAccess,
  checkRoute,
  checkRoutes,
  executionSpend,
  promptPolicies,
  publicationCheckRoutes,
  RouteCheckStore,
  uncheckedApiKeyRoutes,
  uncheckedRoutes,
  type RouteCheckRecord,
} from '../src/launch/route-check.ts';
import { probeRoute } from '../src/launch/model-access.ts';
import { saveOutcome } from '../src/providers/storage.ts';
import { ensureUsageLedger } from '../src/providers/usage-ledger.ts';
import type { LaunchExecutionOutcome } from '../src/providers/types.ts';
import {
  reviewPublicationReadme,
  savedScopeReviewSpend,
  SavedReadmeReviewError,
  preflightScopeReview,
} from '../src/launch/publish/scope-review.ts';
import { legacyPublicationSpend, providerNatives, writeUsageReport } from './helpers/launch-native.mts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const profile = (
  role: ExecutionProfile['role'],
  provider: string,
  modelId: string,
  effort: string,
  mode: 'subscription' | 'api_key' = 'subscription'
) => {
  const base = profileFixture(role, mode);
  return executionProfileSchema.parse({
    ...base,
    model: {
      ...base.model,
      provider,
      modelId,
      effort,
      capabilities: ['retrieval', 'isolated_context', 'structured_output', 'files'],
    },
  });
};
// A `go` plan: frontier routes for the scout, screen, preparation, solve and critique, and a screen route.
const plan = [
  profile('scout', 'openai', 'frontier-openai', 'max'),
  profile('quick_screen', 'openai', 'frontier-openai', 'max'),
  profile('solve_preparation', 'openai', 'frontier-openai', 'max'),
  profile('novelty', 'openai', 'gpt-6-luna', 'low'),
  profile('novelty', 'anthropic', 'claude-haiku-5-5', 'low'),
  profile('critique', 'anthropic', 'frontier-anthropic', 'max'),
  profile('novelty', 'openai', 'gpt-6-luna', 'none', 'api_key'),
];

test('each subscription route is checked once, with the most telling role it serves', () => {
  assert.deepEqual(
    checkRoutes(plan).map(({ provider, modelId, effort, role }) => [provider, modelId, effort, role]),
    [
      ['openai', 'gpt-6-luna', 'low', 'novelty'],
      ['anthropic', 'claude-haiku-5-5', 'low', 'novelty'],
      // The frontier route serves the screen and the preparation: the one that must retrieve is used.
      ['openai', 'frontier-openai', 'max', 'quick_screen'],
      // A frontier route that serves only solves and critiques is checked with the critique's schema.
      ['anthropic', 'frontier-anthropic', 'max', 'critique'],
    ]
  );
  // An API-key route is never checked here, and a route with no checkable role is named, not skipped silently.
  assert.deepEqual(uncheckedRoutes(plan), []);
  assert.deepEqual(uncheckedRoutes([profile('solve', 'anthropic', 'solve-only', 'max')]), ['anthropic solve-only max']);
});

test('the skipped API-key routes stay visible even when the same model also passed on subscription', () => {
  const sameModel = profile('novelty', 'openai', 'gpt-6-luna', 'low', 'api_key');
  const mixed = [...plan, sameModel, sameModel];
  assert.ok(checkRoutes(mixed).every(({ profile }) => profile.model.mode === 'subscription'));
  assert.deepEqual(
    uncheckedApiKeyRoutes(mixed).map(({ provider, modelId, effort }) => [provider, modelId, effort]),
    [
      ['openai', 'gpt-6-luna', 'none'],
      ['openai', 'gpt-6-luna', 'low'],
    ]
  );
});

test('a start is told what changed since the last passing check, and nothing when nothing did', () => {
  const routes = checkRoutes(plan);
  const last: RouteCheckRecord = {
    format: 'route-check-v1',
    checkedAt: '2026-01-01T00:00:00.000Z',
    modelPolicy: { id: 'policy', sha256: 'a'.repeat(64) },
    contractRevision: 'go-v2.1',
    promptPolicies: promptPolicies(plan),
    harness: { openai: '0.167.0', anthropic: '2.1.321' },
    routes: routes.map(({ provider, modelId, effort, role }) => ({ provider, modelId, effort, role })),
  };
  const now = {
    modelPolicy: last.modelPolicy,
    contractRevision: 'go-v2.1',
    promptPolicies: promptPolicies(plan),
    harness: { openai: '0.167.0', anthropic: '2.1.321' },
    routes,
  };
  assert.deepEqual(changedSince(last, now), []);
  assert.deepEqual(changedSince(null, now), ['no route check has passed on this machine yet']);
  assert.deepEqual(
    changedSince(last, {
      modelPolicy: { id: 'policy', sha256: 'b'.repeat(64) },
      contractRevision: 'go-v2.2',
      promptPolicies: [...promptPolicies(plan), 'c'.repeat(64)],
      harness: { openai: '0.168.0', anthropic: '2.1.321' },
      routes: [...routes, { ...routes[0]!, modelId: 'another-model' }],
    }),
    [
      'the model policy has changed',
      'a prompt policy has changed',
      'the research contract is now go-v2.2 (the check ran on go-v2.1), so the output schemas may differ',
      'Codex is now 0.168.0 (the check ran on 0.167.0)',
      'the plan uses a route the check did not cover (openai another-model low)',
    ]
  );
  // A version that could not be read now is not reported as a change.
  assert.deepEqual(changedSince(last, { ...now, harness: {} }), []);
  // A prompt policy the plan no longer uses is not a change: every one it uses now was checked.
  assert.deepEqual(changedSince({ ...last, promptPolicies: [...last.promptPolicies, 'd'.repeat(64)] }, now), []);
});

test('a spend limit is an amount in dollars, and a mistyped one is never no limit', () => {
  assert.equal(checkLimit({}), null);
  assert.equal(checkLimit({ COLDHARVEST_CHECK_LIMIT_USD: '' }), null);
  assert.equal(checkLimit({ COLDHARVEST_CHECK_LIMIT_USD: '2.50' }), 2_500_000);
  assert.equal(checkLimit({ COLDHARVEST_CHECK_LIMIT_USD: '0' }), 0);
  for (const value of ['ten', '-1', '1e3', '$2', '2.', ' 2', 'Infinity'])
    assert.equal(checkLimit({ COLDHARVEST_CHECK_LIMIT_USD: value }), 'invalid', value);
});

test('a spend is measured only when the usage ledger covers every request of the task', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-route-check-'));
  roots.push(root);
  const outcome = (searchCalls: number) =>
    ({ profile: { retrieval: { searchCalls } } }) as unknown as Parameters<typeof executionSpend>[1];
  let n = 0;
  const directory = async (report: Record<string, unknown> | null) => {
    const dir = path.join(root, `execution-${n++}`);
    await fs.mkdir(dir, { mode: 0o700 });
    if (report) await writeUsageReport(dir, report);
    return dir;
  };
  // Every response priced and the accounting complete: the upper estimate plus one cent per web search.
  assert.deepEqual(await executionSpend(await directory({}), outcome(2)), { microusd: 20_351, measured: true });
  // The report's own `lowerBound` is set by web calls too; those are counted here, so it does not unmeasure.
  assert.deepEqual(await executionSpend(await directory({ lowerBound: true }), outcome(1)), {
    microusd: 10_351,
    measured: true,
  });
  // An unpriced response, incomplete accounting or a total that could not be priced: only a known part.
  for (const partial of [
    { unpricedResponses: 1 },
    { accounting: 'lower_bound' },
    { accounting: 'unavailable' },
    { estimateMicrousd: null },
  ])
    assert.deepEqual(
      await executionSpend(await directory(partial), outcome(0)),
      // V1 (CH-119): incomplete accounting with every response priced is a known minimum, at the low estimate.
      'accounting' in partial && partial.accounting === 'lower_bound'
        ? { microusd: 351, measured: false, minimumMicrousd: 300 }
        : { microusd: 'estimateMicrousd' in partial ? 0 : 351, measured: false },
      JSON.stringify(partial)
    );
  // A web call the adapter did not classify as a search is still in the ledger's count: each call is
  // counted once, by the larger of the two counts.
  const web = (calls: number) => ({ assumptions: [`${calls} web tool calls not priced: token costs only`] });
  assert.deepEqual(await executionSpend(await directory(web(3)), outcome(1)), { microusd: 30_351, measured: true });
  assert.deepEqual(await executionSpend(await directory(web(1)), outcome(2)), { microusd: 20_351, measured: true });
  // An execution that ended without an outcome: what the ledger kept is counted, never as measured.
  assert.deepEqual(await executionSpend(await directory(web(1)), null), { microusd: 10_351, measured: false });
  // The harness's aggregate exceeds its identified responses and that is the only gap (Claude Code's
  // web-search helper requests): the tokens beyond the responses are added at the dearest dated rates of the
  // models the aggregate names, an upper bound, and the spend counts as measured. The bound is read from a
  // replay of the execution's capture, so each case below is a capture.
  const exceeds = { accounting: 'lower_bound', reasons: ['aggregate_exceeds_responses'], harness: 'claude_code' };
  const message = (id: string, input: number, output: number) => ({
    type: 'assistant',
    session_id: 's',
    message: {
      id,
      model: 'claude-haiku-5-5',
      usage: {
        input_tokens: input,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
        output_tokens: output,
        service_tier: 'standard',
      },
      content: [],
    },
  });
  const counted = (input: number, output: number, webSearchRequests: number | null = 0) => ({
    inputTokens: input,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    outputTokens: output,
    ...(webSearchRequests === null ? {} : { webSearchRequests }),
  });
  const captured = async (frames: unknown[], report: Record<string, unknown> = exceeds) => {
    const dir = path.join(root, `execution-${n++}`);
    await fs.mkdir(dir, { mode: 0o700 });
    await writeUsageReport(dir, report);
    await fs.writeFile(path.join(dir, 'stdout.ndjson'), frames.map((frame) => `${JSON.stringify(frame)}\n`).join(''), {
      mode: 0o600,
    });
    return executionSpend(dir, outcome(0));
  };
  const result = (modelUsage: Record<string, unknown>, change: Record<string, unknown> = {}) => ({
    type: 'result',
    subtype: 'success',
    is_error: false,
    modelUsage,
    ...change,
  });
  // One response of 10 input and 5 output tokens; the aggregate, all Haiku, counts 1,000 input and 100
  // output tokens more. At Haiku's dearer (long-context) rates, $0.50 and $2.50 per million: 500 + 250.
  assert.deepEqual(await captured([message('m1', 10, 5), result({ 'claude-haiku-5-5': counted(1010, 105) })]), {
    microusd: 351 + 750,
    measured: true,
  });
  // Two models named: the dearest of them per component (Opus 5: $5 and $25 per million).
  assert.deepEqual(
    await captured([
      message('m1', 10, 5),
      result({ 'claude-haiku-5-5': counted(10, 5), 'claude-opus-5': counted(1000, 100) }),
    ]),
    { microusd: 351 + 5000 + 2500, measured: true }
  );
  // #67 H10: a Fable 5.2 aggregate is bounded at its own dated rates ($8 and $40 per million), so a route
  // check on Fable measures its spend.
  assert.deepEqual(await captured([message('m1', 10, 5), result({ 'claude-fable-5-2': counted(1010, 105) })]), {
    microusd: 351 + 8000 + 4000,
    measured: true,
  });
  // An unattributed Mythos helper is priced at the Mythos rates, with the aggregate's search fees.
  assert.deepEqual(
    await captured([
      message('m1', 10, 5),
      result({ 'claude-haiku-5-5': counted(10, 5), 'claude-mythos-5-2': counted(1000, 100, 2) }),
    ]),
    { microusd: 351 + 8000 + 4000 + 20_000, measured: true }
  );
  // A helper request can run several searches behind the one tool call the stream shows: the aggregate's
  // own count is what is charged, three searches here where the adapter counted one.
  assert.deepEqual(
    await executionSpend(
      await (async () => {
        const dir = path.join(root, `execution-${n++}`);
        await fs.mkdir(dir, { mode: 0o700 });
        await writeUsageReport(dir, exceeds);
        await fs.writeFile(
          path.join(dir, 'stdout.ndjson'),
          `${JSON.stringify(message('m1', 10, 5))}\n${JSON.stringify(result({ 'claude-haiku-5-5': counted(1010, 105, 3) }))}\n`,
          { mode: 0o600 }
        );
        return dir;
      })(),
      outcome(1)
    ),
    { microusd: 351 + 750 + 30_000, measured: true }
  );
  // Not bounded, so not measured: a model without dated rates (no ceiling is known for it); a model of
  // another provider; an aggregate that names no model; an aggregate below the responses in a component (it
  // is not a total); another gap beside this one (no terminal frame); a capture that cannot be read.
  for (const [why, frames] of [
    [
      'unpriced model',
      [message('m1', 10, 5), result({ 'claude-haiku-5-5': counted(10, 5), 'a-new-model': counted(1000, 100) })],
    ],
    ['other provider', [message('m1', 10, 5), result({ 'gpt-6-luna': counted(1010, 105) })]],
    ['no names', [message('m1', 10, 5), result({}, { usage: message('x', 1010, 105).message.usage })]],
    ['below the responses', [message('m1', 10, 500), result({ 'claude-haiku-5-5': counted(1010, 105) })]],
    ['no terminal', [message('m1', 10, 5)]],
    // A model that does not say how many searches it ran: their fees cannot be counted.
    ['no search count', [message('m1', 10, 5), result({ 'claude-haiku-5-5': counted(1010, 105, null) })]],
  ] as const)
    assert.deepEqual(await captured([...frames]), { microusd: 351, measured: false, minimumMicrousd: 300 }, why);
  {
    const dir = path.join(root, `execution-${n++}`);
    await fs.mkdir(dir, { mode: 0o700 });
    await writeUsageReport(dir, exceeds);
    assert.deepEqual(
      await executionSpend(dir, outcome(0)),
      { microusd: 351, measured: false, minimumMicrousd: 300 },
      'no capture'
    );
  }
  // A report with another reason beside it is not bounded, whatever the capture shows.
  assert.deepEqual(
    await captured([message('m1', 10, 5), result({ 'claude-haiku-5-5': counted(1010, 105) })], {
      ...exceeds,
      reasons: ['aggregate_exceeds_responses', 'capture_incomplete'],
    }),
    { microusd: 351, measured: false, minimumMicrousd: 300 }
  );
  // A minimum counts only a returned execution's successful searches, and never disagreeing repeated counters.
  const returned = (searchCalls: number, failedSearchCalls: number, failure: string | null = null) =>
    ({
      state: 'returned',
      failure,
      profile: { retrieval: { searchCalls, failedSearchCalls } },
    }) as unknown as Parameters<typeof executionSpend>[1];
  const gap = { accounting: 'lower_bound', reasons: ['compaction_usage_unverified'] };
  assert.equal((await executionSpend(await directory(gap), returned(3, 1))).minimumMicrousd, 20_300);
  assert.equal((await executionSpend(await directory(gap), returned(3, 1, 'transport'))).minimumMicrousd, 300);
  assert.equal((await executionSpend(await directory(gap), outcome(3))).minimumMicrousd, 300);
  assert.equal(
    (
      await executionSpend(
        await directory({ accounting: 'lower_bound', reasons: ['conflicting_repeats', 'compaction_usage_unverified'] }),
        returned(0, 0)
      )
    ).minimumMicrousd,
    undefined
  );
  // Incomplete accounting with no priced response is no evidence of an amount: not a minimum.
  assert.deepEqual(await executionSpend(await directory({ accounting: 'lower_bound', responses: 0 }), outcome(0)), {
    microusd: 351,
    measured: false,
  });
  // No request was made at all: nothing was spent, and that is known.
  assert.deepEqual(await executionSpend(await directory({ responses: 0, estimateMicrousd: null }), outcome(0)), {
    microusd: 0,
    measured: true,
  });
  // No report: nothing is known.
  assert.deepEqual(await executionSpend(await directory(null), outcome(0)), { microusd: 0, measured: false });
  // No report because the execution was refused before anything was sent: nothing was spent, and that is known.
  const refused = { state: 'rejected_before_execution', profile: null } as unknown as Parameters<
    typeof executionSpend
  >[1];
  assert.deepEqual(await executionSpend(await directory(null), refused), { microusd: 0, measured: true });
});

test('V1 (CH-119): a proof whose usage has gaps the client cannot bound settles its priced responses as a minimum', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-route-check-'));
  roots.push(root);
  // Shape-only replay of CH-119's second proof attempt: 83 priced responses, one compaction and one attempt without
  // usage. (Shaping hides the per-model aggregate, so the capture's third gap, an aggregate above the responses,
  // does not replay; it could not be bounded beside the other two anyway.)
  const shaped = JSON.parse(
    gunzipSync(
      await fs.readFile(new URL('./fixtures/streams/ch119-proof-minimum-usage.json.gz', import.meta.url))
    ).toString()
  );
  const dir = path.join(root, 'execution');
  await fs.mkdir(dir, { mode: 0o700 });
  const lines = replayLines(shaped, { session: 'replay', model: 'claude-mythos-5-2', effort: 'max' });
  await fs.writeFile(path.join(dir, 'stdout.ndjson'), lines.map((line) => line + '\n').join(''), { mode: 0o600 });
  await ensureUsageLedger(dir, 'claude_code', { model: 'claude-mythos-5-2', requestedModel: 'claude-mythos-5-2' });
  const report = JSON.parse(await fs.readFile(path.join(dir, 'usage-report.json'), 'utf8'));
  assert.equal(report.accounting, 'lower_bound');
  assert.deepEqual(report.reasons, ['compaction_usage_unverified', 'attempts_without_usage']);
  assert.deepEqual([report.responses, report.unpricedResponses], [83, 0]);
  const returned = { state: 'returned', profile: { retrieval: { searchCalls: 0 } } } as unknown as Parameters<
    typeof executionSpend
  >[1];
  assert.deepEqual(await executionSpend(dir, returned), {
    microusd: Math.ceil(report.estimateMicrousd.total.high),
    measured: false,
    minimumMicrousd: Math.ceil(report.estimateMicrousd.total.low),
  });
});

test('packaged publication checks use the same zero-repair allowance as drafting', async () => {
  for (const provider of ['openai', 'anthropic'] as const) {
    const issued = profile(
      'solve_preparation',
      provider,
      provider === 'openai' ? 'gpt-6.1-terra' : 'claude-sonnet-5-5',
      'medium'
    );
    assert.ok(issued.turns.repairs > 0);
    issued.model.capabilities = ['isolated_context', 'structured_output'];
    issued.limits.searchCalls = 0;
    issued.limits.fetchCalls = 0;
    for (const tier of ['frontier', 'publication'] as const) {
      const lane = publicationLaneSchema.parse({
        role: 'publish',
        tier,
        instructions: 'Write synthetic documents.',
        defaultCapMicrousd: 15_000_000,
        profile: { ...issued, turns: tier === 'frontier' ? issued.turns : publicationTurns, computation: null },
      });
      const [route] = publicationCheckRoutes(lane);
      let captured: { repairs: number; prompt: string } | undefined;
      const capture = {
        async prepareLaunch(request: import('../src/providers/types.ts').LaunchRequest) {
          captured = { repairs: request.task.launch.repairs, prompt: request.system };
          throw Object.assign(new Error('fixture stopped before dispatch'), { kind: 'unavailable' });
        },
      } as unknown as Parameters<typeof checkRoute>[1];
      await checkRoute(route!, capture, new AbortController().signal);
      assert.ok(captured);
      assert.equal(captured.repairs, 0);
      assert.match(captured.prompt, /An invalid output can be corrected at most 0 times/);
    }
  }
});

for (const [provider, model] of [
  ['openai', 'gpt-6.2-astra'],
  ['anthropic', 'claude-sonnet-5-5'],
] as const) {
  test(provider + ': README scope review uses the native publication capture and spend receipt', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-readme-scope-review-'));
    roots.push(root);
    const directory = path.join(root, 'draft');
    await fs.mkdir(directory, { mode: 0o700 });
    const native = await providerNatives(root);
    const issued = profile('solve_preparation', provider, model, 'medium');
    issued.model.capabilities = ['isolated_context', 'structured_output'];
    issued.limits.searchCalls = 0;
    issued.limits.fetchCalls = 0;
    const lane = publicationLaneSchema.parse({
      role: 'publish',
      tier: 'frontier',
      instructions: 'Write the documents.',
      defaultCapMicrousd: 15_000_000,
      profile: issued,
    });
    let verdict: 'matches' | 'differs' = 'matches';
    let measured = true;
    let loseReceipt = false;
    let finalCostUsd: number | undefined;
    let terminateReview: ((outcome: LaunchExecutionOutcome) => LaunchExecutionOutcome) | undefined;
    const executor: Parameters<typeof reviewPublicationReadme>[1] = (_task, executions) => {
      const adapter = native.native(executions);
      adapter.scenario = {
        mode: 'no_retrieval',
        toolCalls: 0,
        finalCostUsd,
        modelUsage: { 'claude-sonnet-5-5': { inputTokens: 10, outputTokens: 20 } },
      };
      adapter.answer = (role) => {
        assert.equal(role, 'verify_review');
        return { kind: 'verify_review', verdict, note: 'Compared the recorded finite theorem.', scopeReview: null };
      };
      const dispatch = adapter.dispatchLaunch.bind(adapter);
      adapter.dispatchLaunch = async (...args) => {
        // VF: the README review keeps its request template: neither a submit-only launch nor the statement review's
        // fidelity requirement, so a review saved before the upgrade still matches its digest.
        assert.equal(args[0].request.task.launch.submitOnly, undefined);
        assert.equal(args[0].request.task.launch.context.requireFidelity, undefined);
        const outcome = await dispatch(...args);
        if (terminateReview) {
          assert.equal(outcome.state, 'returned');
          assert.equal(outcome.launch?.submitted, true);
          const changed = terminateReview(outcome);
          await saveOutcome(args[0], changed);
          await writeUsageReport(args[0].directory);
          return changed;
        }
        if (measured) await writeUsageReport(args[0].directory);
        else await fs.rm(path.join(args[0].directory, 'usage-report.json'), { force: true });
        if (loseReceipt) await fs.mkdir(path.join(args[0].directory, 'publication-usage.json'), { mode: 0o700 });
        return outcome;
      };
      return adapter;
    };
    const input = {
      draftSha256: '0'.repeat(64),
      candidate: { intro: 'A checked finite theorem.', proposal: null },
      approvedRecord: { approvedType: 'True', proofExportSha256: 'a'.repeat(64) },
    };
    const signal = new AbortController().signal;
    const draft = { directory, exclusionsDigest: '1'.repeat(64), allowNewReview: true, commandName: 'npx coldharvest' };
    const run = (review = input, confirm?: (available: number) => Promise<boolean>) =>
      reviewPublicationReadme(lane, executor, review, 1_000_000, signal, draft, confirm);
    const calls = async () => (await native.audits()).filter(({ kind }) => kind === 'dispatch').length;

    // Preflight and dispatch use the same exact byte-price quote, including
    // the provider's input rate and the route reserve.
    let low = 0,
      high = 1_000_000;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if ((await preflightScopeReview(lane, executor, input, mid, draft)).canRun) high = mid;
      else low = mid + 1;
    }
    assert.ok(low > 250_000 && low < 1_000_000);
    assert.equal((await preflightScopeReview(lane, executor, input, low - 1, draft)).canRun, false);
    assert.equal((await preflightScopeReview(lane, executor, input, low, draft)).canRun, true);
    assert.deepEqual(await reviewPublicationReadme(lane, executor, input, low - 1, signal, draft), {
      verdict: 'unavailable',
      spendMicrousd: 0,
    });
    assert.equal(await calls(), 0);
    assert.equal(await savedScopeReviewSpend(directory, executor, lane.profile, 'npx coldharvest'), null);
    await assert.rejects(
      reviewPublicationReadme(
        lane,
        (...args) => {
          const adapter = executor(...args);
          const prepare = adapter.prepareLaunch.bind(adapter);
          adapter.prepareLaunch = async (...params) => {
            await prepare(...params);
            throw new Error('synthetic local setup failure');
          };
          return adapter;
        },
        input,
        1_000_000,
        signal,
        draft
      ),
      /could not prepare its native execution\. No review was sent\. Run npx coldharvest publish after/
    );
    assert.equal(await savedScopeReviewSpend(directory, executor, lane.profile, 'npx coldharvest'), null);
    const passing = await run();
    assert.deepEqual(passing, { verdict: 'approved', spendMicrousd: 351 });
    assert.equal(await calls(), 1);
    assert.deepEqual(await run(input, async () => assert.fail('already approved')), passing);
    assert.deepEqual(await savedScopeReviewSpend(directory, executor, lane.profile, 'npx coldharvest'), {
      spendMicrousd: 351,
      hasPassingReview: true,
    });
    // #139: an unreadable review marker is an unreconciled receipt, not a manuscript failure.
    const malformed = path.join(
      directory,
      'readme-review-' + '0'.repeat(8) + '-0000-4000-8000-' + '0'.repeat(12) + '.json'
    );
    await fs.writeFile(malformed, '{"truncated', { mode: 0o600 });
    await assert.rejects(
      savedScopeReviewSpend(directory, executor, lane.profile, 'npx coldharvest'),
      (error: unknown) => error instanceof SavedReadmeReviewError && error.reason === 'unsettled'
    );
    await fs.unlink(malformed);

    const offline = { ...draft, allowNewReview: false };
    assert.equal((await preflightScopeReview(lane, executor, input, 1_000_000, offline)).hasPassingReview, true);
    const historicalProposal = {
      ...input,
      candidate: { ...input.candidate, proposal: { claim: 'Different headline.' } },
    };
    const mismatch = await preflightScopeReview(lane, executor, historicalProposal, 1_000_000, offline);
    assert.equal(mismatch.hasPassingReview, false);
    assert.equal(mismatch.canRun, false);
    assert.equal(mismatch.spendMicrousd, 351);
    const unknown = { ...input, approvedRecord: { ...input.approvedRecord, proofExportSha256: '0'.repeat(64) } };
    const potential = await preflightScopeReview(lane, executor, unknown, 1_000_000, {
      ...offline,
      fingerprintUnknown: true,
    });
    assert.equal(potential.hasPassingReview, false);
    assert.equal(potential.needsCertification, true);
    assert.equal((await preflightScopeReview(lane, executor, unknown, 1_000_000, offline)).hasPassingReview, false);
    assert.equal(await calls(), 1);

    // Both changes require express consent, even when the prose is identical.
    const changedDraft = { ...input, draftSha256: '2'.repeat(64) };
    const changedApproval = { ...input, approvedRecord: { ...input.approvedRecord, approvedType: 'False' } };
    await assert.rejects(run(changedDraft), /needs your approval/);
    await assert.rejects(
      run(changedApproval, async () => false),
      /needs your approval/
    );
    assert.equal(await calls(), 1);
    verdict = 'differs';
    assert.deepEqual(
      await run(changedDraft, async (available) => {
        assert.equal(available, 1_000_000 - 351);
        return true;
      }),
      { verdict: 'rejected', spendMicrousd: 702 }
    );
    await assert.rejects(run(changedDraft), /needs your approval/);
    assert.equal(await calls(), 2);

    const markers = (await fs.readdir(directory)).filter((name) => /^readme-review-.*\.json$/u.test(name));
    const marker = path.join(directory, markers[0]!);
    const id = JSON.parse(await fs.readFile(marker, 'utf8'));
    const captures = path.join(directory, id);
    const streamFile = path.join(captures, 'stdout.ndjson');
    const stream = await fs.readFile(streamFile);
    await fs.unlink(streamFile);
    await assert.rejects(
      run(input, async () => true),
      /missing capture/
    );
    const changedStream = Buffer.from(stream);
    changedStream.writeUInt8(stream.readUInt8(0) ^ 1, 0);
    await fs.writeFile(streamFile, changedStream, { mode: 0o600 });
    await assert.rejects(
      run(input, async () => true),
      /missing capture/
    );
    await fs.writeFile(streamFile, stream, { mode: 0o600 });
    assert.deepEqual(await run(input, async () => assert.fail('approval still matches')), {
      verdict: 'approved',
      spendMicrousd: 702,
    });
    const detachedMarker = path.join(root, 'detached-marker.json');
    await fs.rename(marker, detachedMarker);
    await assert.rejects(
      run(input, async () => true),
      /missing capture, unknown outcome or unsettled usage/
    );
    await fs.rename(detachedMarker, marker);
    const detachedCapture = path.join(root, 'detached-capture');
    await fs.rename(captures, detachedCapture);
    await fs.mkdir(captures, { mode: 0o700 });
    await fs.copyFile(path.join(detachedCapture, 'prepared.json'), path.join(captures, 'prepared.json'));
    await assert.rejects(
      run(input, async () => true),
      /missing capture, unknown outcome or unsettled usage/
    );
    await fs.rm(captures, { recursive: true });
    await fs.rename(detachedCapture, captures);
    assert.equal(await calls(), 2);

    if (provider === 'anthropic') {
      const legacyRoot = path.join(root, 'legacy-cost');
      await fs.mkdir(legacyRoot, { mode: 0o700 });
      finalCostUsd = 0.01;
      verdict = 'matches';
      await reviewPublicationReadme(lane, executor, input, 1_000_000, signal, { ...draft, directory: legacyRoot });
      const [legacyId] = (await fs.readdir(legacyRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory());
      const execution = path.join(legacyRoot, legacyId!.name);
      for (const dropEstimate of [false, true]) {
        await legacyPublicationSpend(execution, 351, dropEstimate);
        assert.deepEqual(await savedScopeReviewSpend(legacyRoot, executor, lane.profile, 'npx coldharvest'), {
          spendMicrousd: 10_000,
          hasPassingReview: true,
        });
      }
      finalCostUsd = undefined;
    }
    const beforeUnknown = await calls();

    // An accepted verdict with unknown usage still closes paid admission for this draft.
    measured = false;
    await assert.rejects(
      run(changedApproval, async () => true),
      /unsettled usage.*Run npx coldharvest publish again/
    );
    await assert.rejects(
      run(changedApproval, async () => true),
      /unsettled usage.*Run npx coldharvest publish again/
    );
    assert.equal(await calls(), beforeUnknown + 1);

    measured = true;
    loseReceipt = true;
    const unsaved = path.join(root, 'unsaved-usage');
    await fs.mkdir(unsaved, { mode: 0o700 });
    const unsavedReview = () =>
      reviewPublicationReadme(lane, executor, input, 1_000_000, signal, { ...draft, directory: unsaved });
    const beforeLoss = await calls();
    await assert.rejects(unsavedReview(), (error: Error & { spent?: string }) => {
      assert.match(error.message, /usage receipt could not be saved/);
      assert.match(error.spent ?? '', /Estimated observed usage: \$14\.000351/);
      return true;
    });
    await assert.rejects(unsavedReview(), /unsettled usage/);
    assert.equal(await calls(), beforeLoss + 1);
    loseReceipt = false;

    verdict = 'matches';
    for (const terminal of ['unknown', 'interrupted', 'failed', 'timed out', 'no submission'] as const) {
      const study = path.join(root, terminal);
      await fs.mkdir(study, { mode: 0o700 });
      const apply = () =>
        reviewPublicationReadme(lane, executor, input, 1_000_000, signal, { ...draft, directory: study });
      terminateReview = (outcome) => {
        switch (terminal) {
          case 'unknown':
            return { ...outcome, state: 'unknown', failure: 'transport' };
          case 'interrupted':
            return { ...outcome, state: 'interrupted', failure: 'transport' };
          case 'failed':
            return { ...outcome, failure: 'transport' };
          case 'timed out':
            return { ...outcome, failure: 'timeout' };
          case 'no submission':
            return { ...outcome, launch: { ...outcome.launch!, submitted: false } };
        }
      };
      const before = await calls();
      await assert.rejects(apply(), /did not end successfully with a submitted verdict/);
      await assert.rejects(
        savedScopeReviewSpend(study, executor, lane.profile, 'npx coldharvest'),
        /missing capture|did not end successfully/
      );
      await assert.rejects(apply(), /missing capture|did not end successfully/);
      assert.equal(await calls(), before + 1);
    }
  });
}

test('a check task shows only identifiers its output has a field for, and runs under small limits', async () => {
  const seen: { user: string; limits: Record<string, unknown> }[] = [];
  const capture = {
    prepareLaunch: async (request: { user: string; task: { profile: { limits: Record<string, unknown> } } }) => {
      seen.push({ user: request.user, limits: request.task.profile.limits });
      throw Object.assign(new Error('unavailable'), { kind: 'unavailable' });
    },
  } as unknown as Parameters<typeof checkRoute>[1];
  const shown = async (role: 'novelty' | 'quick_screen' | 'solve_preparation' | 'critique') => {
    const [route] = checkRoutes([profile(role, 'anthropic', 'claude-haiku-5-5', 'low')]);
    await checkRoute(route!, capture, new AbortController().signal);
    const lines = seen.at(-1)!.user.split('\n');
    const input = JSON.parse(lines[lines.indexOf('Task input (JSON):') + 1]!) as { outputBindings?: object };
    return Object.keys(input.outputBindings ?? {}).sort();
  };
  assert.deepEqual(await shown('novelty'), ['targetVersionId']);
  assert.deepEqual(await shown('solve_preparation'), ['targetVersionId']);
  // A critique's output has no `targetVersionId` field: the model is not told to write one.
  assert.deepEqual(await shown('critique'), ['resultRevisionId', 'snapshotId']);
  assert.deepEqual(await shown('quick_screen'), []);
  // The route's own limits, and never more than a small task needs: the fixture profile allows hours and
  // a hundred tool calls.
  for (const { limits } of seen) {
    assert.equal(limits.deadlineMs, 10 * 60_000);
    assert.equal(limits.maxToolCalls, 8);
    assert.ok(limits.maxSearchCalls === null || Number(limits.maxSearchCalls) <= 4, JSON.stringify(limits));
    assert.ok(limits.maxFetchCalls === null || Number(limits.maxFetchCalls) <= 4, JSON.stringify(limits));
  }
});

test('#179: the plan-access probe asks the model for one short answer at low effort, with no retrieval', async () => {
  const seen: { text: string; profile: Record<string, any>; task: Record<string, any> }[] = [];
  const capture = {
    prepareLaunch: async (request: { task: { profile: Record<string, any> } }) => {
      seen.push({ text: JSON.stringify(request), profile: request.task.profile, task: request.task });
      throw Object.assign(new Error('unavailable'), { kind: 'unavailable' });
    },
  } as unknown as Parameters<typeof checkRoute>[1];
  const lane = { outputRole: 'novelty_check', profile: profileFixture('novelty', 'subscription') };
  const anthropic = { ...lane, profile: { ...lane.profile, model: { ...lane.profile.model, provider: 'anthropic' } } };
  assert.ok(anthropic.profile.model.capabilities.includes('retrieval'));
  const route = probeRoute({ provider: 'anthropic', mode: 'subscription', model: 'claude-mythos-5-2' }, [
    anthropic,
  ] as never)!;
  const result = await checkRoute(route, capture, new AbortController().signal);
  assert.deepEqual(result.route, {
    provider: 'anthropic',
    modelId: 'claude-mythos-5-2',
    effort: 'low',
    role: 'novelty_check',
  });
  const [{ text, profile: sent, task }] = seen as [(typeof seen)[number]];
  // The novelty lane's retrieval is not offered: neither harness gives the probe a search or fetch tool.
  assert.equal(task.model.capabilities.includes('retrieval'), false);
  assert.equal(task.launch.retrievalAllowance, 0);
  assert.match(text, /This is a model access check, not research\. Do not search, read or call any tool/);
  assert.doesNotMatch(text, /first call the separate status tool|make one web search/);
  assert.equal(sent.model.effort, 'low');
  assert.deepEqual(
    [sent.limits.deadlineMs, sent.limits.maxToolCalls, sent.limits.maxSearchCalls, sent.limits.maxFetchCalls],
    [3 * 60_000, 2, 0, 0]
  );
  assert.equal(sent.limits.maxOutputTokens, 4096);
  // A probe that keeps calling tools is stopped at its own limit, and says nothing of the model's access.
  let calls = 0;
  const busy = {
    prepareLaunch: async () => ({ directory: os.tmpdir(), adapterVersion: '1.0.0' }),
    dispatchLaunch: async (
      _prepared: unknown,
      signal: AbortSignal,
      events: (event: { kind: 'activity'; activity: 'tool'; toolCalls: number }, signal: AbortSignal) => Promise<void>
    ) => {
      for (let toolCalls = 1; toolCalls <= 50 && !signal.aborted; toolCalls++) {
        calls = toolCalls;
        await events({ kind: 'activity', activity: 'tool', toolCalls }, signal);
      }
      return { state: 'failed', failure: 'cancelled', detail: null, research: null, profile: null };
    },
  } as unknown as Parameters<typeof checkRoute>[1];
  const stopped = await checkRoute(route, busy, new AbortController().signal);
  assert.equal(calls, 3);
  assert.deepEqual(
    [stopped.passed, stopped.failure, stopped.modelAccess],
    [
      false,
      'check_task_limit: The model made more than 2 tool calls on a task that needs one, and the check stopped it.',
      null,
    ]
  );
});

test('a model that keeps calling tools is stopped by the check, as a failing route', async () => {
  const [route] = checkRoutes([profile('quick_screen', 'openai', 'synthetic-model', 'high')]);
  let stoppedBy: AbortSignal | null = null;
  const busy = {
    prepareLaunch: async () => ({ directory: os.tmpdir(), adapterVersion: '1.0.0' }),
    dispatchLaunch: async (
      _prepared: unknown,
      signal: AbortSignal,
      events: (
        event: { kind: 'activity'; activity: 'retrieval'; toolCalls: number },
        signal: AbortSignal
      ) => Promise<void>
    ) => {
      // The adapter reports each tool call and goes on until it is stopped, as it does on a go-v2 route.
      for (let toolCalls = 1; toolCalls <= 50 && !signal.aborted; toolCalls++)
        await events({ kind: 'activity', activity: 'retrieval', toolCalls }, signal);
      stoppedBy = signal;
      return { state: 'failed', failure: 'cancelled', detail: null, research: null, profile: null };
    },
  } as unknown as Parameters<typeof checkRoute>[1];
  const participant = new AbortController();
  const result = await checkRoute(route!, busy, participant.signal);
  // Stopped at the ninth call, by the check and not by the participant: a failing route with its reason.
  assert.equal(stoppedBy!.aborted, true);
  assert.equal(participant.signal.aborted, false);
  assert.deepEqual(
    [result.passed, result.failure],
    [
      false,
      'check_task_limit: The model made more than 8 tool calls on a task that needs one, and the check stopped it.',
    ]
  );
});

test('an interrupt is not a failing route, and a failure before the dispatch spent nothing', async () => {
  const [route] = checkRoutes([profile('quick_screen', 'openai', 'synthetic-model', 'high')]);
  const stub = (dispatch: (stop: AbortController) => Promise<unknown>, stop: AbortController) =>
    ({
      prepareLaunch: async () => ({ directory: os.tmpdir(), adapterVersion: '1.0.0' }),
      dispatchLaunch: () => dispatch(stop),
    }) as unknown as Parameters<typeof checkRoute>[1];
  const reason = Object.assign(new Error('stopped'), { name: 'AbortError' });
  // The adapter reports a cancellation as an outcome; the check throws the interrupt itself.
  const returned = new AbortController();
  await assert.rejects(
    checkRoute(
      route!,
      stub(async (stop) => {
        stop.abort(reason);
        return { state: 'failed', failure: 'cancelled', detail: null, research: null, profile: null };
      }, returned),
      returned.signal
    ),
    (error) => error === reason
  );
  // The adapter throws its own error for it: the interrupt is still what is thrown.
  const thrown = new AbortController();
  await assert.rejects(
    checkRoute(
      route!,
      stub(async (stop) => {
        stop.abort(reason);
        throw Object.assign(new Error('cancelled'), { kind: 'cancelled' });
      }, thrown),
      thrown.signal
    ),
    (error) => error === reason
  );
  // A dispatch that failed without an interrupt may have called the provider: its spend is not known.
  const failed = await checkRoute(
    route!,
    stub(async () => {
      throw Object.assign(new Error('launch'), { kind: 'launch', detail: 'The harness did not start.' });
    }, new AbortController()),
    new AbortController().signal
  );
  assert.deepEqual(
    [failed.passed, failed.failure, failed.spend],
    [false, 'launch: The harness did not start.', { microusd: 0, measured: false }]
  );
  // A failure in the preparation called no provider: nothing was spent.
  const unprepared = await checkRoute(
    route!,
    {
      prepareLaunch: async () => {
        throw Object.assign(new Error('unavailable'), { kind: 'unavailable' });
      },
    } as unknown as Parameters<typeof checkRoute>[1],
    new AbortController().signal
  );
  assert.deepEqual([unprepared.failure, unprepared.spend], ['unavailable', { microusd: 0, measured: true }]);
});

test('the last passing check is kept privately and read back', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-route-check-'));
  roots.push(root);
  const store = new RouteCheckStore(path.join(root, 'config', 'route-check.json'));
  assert.equal(await store.last(), null);
  const record: RouteCheckRecord = {
    format: 'route-check-v1',
    checkedAt: '2026-01-01T00:00:00.000Z',
    modelPolicy: { id: 'policy', sha256: 'a'.repeat(64) },
    contractRevision: 'go-v2.1',
    promptPolicies: ['e'.repeat(64)],
    harness: { anthropic: '2.1.321' },
    routes: [{ provider: 'anthropic', modelId: 'claude-haiku-5-5', effort: 'low', role: 'novelty' }],
  };
  await store.passed(record);
  assert.deepEqual(await new RouteCheckStore(path.join(root, 'config', 'route-check.json')).last(), record);
  // A damaged record cannot be read, and a pass replaces it: it holds nothing but the last pass.
  await fs.writeFile(path.join(root, 'config', 'route-check.json'), '{', { mode: 0o600 });
  await assert.rejects(store.last());
  await store.passed({ ...record, checkedAt: '2026-02-02T00:00:00.000Z' });
  assert.equal((await store.last())?.checkedAt, '2026-02-02T00:00:00.000Z');
});

for (const [provider, role] of [
  ['anthropic', 'novelty'],
  ['openai', 'quick_screen'],
  ['anthropic', 'solve_preparation'],
  ['openai', 'critique'],
] as const)
  test(`${provider}: a ${role} check task runs on the native adapter with the role's real schema`, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-route-check-'));
    roots.push(root);
    const native = await providerNatives(root);
    const executor = native.native(path.join(root, 'executions'));
    const [route] = checkRoutes([profile(role, provider, 'synthetic-model', 'high')]);
    const result = await checkRoute(route!, executor, new AbortController().signal);
    assert.deepEqual([result.passed, result.failure], [true, null], JSON.stringify(result));
    assert.match(String(result.harnessVersion), /^\d+\.\d+\.\d+/);
    // The synthetic harness reports no usage per response: the spend is given as not measured.
    assert.equal(result.spend.measured, false, JSON.stringify(result.spend));
    // The synthetic model answers from the prompt alone (see `CheckExecutor`): every identifier the output
    // must repeat was shown to it. An answer with an identifier of its own is refused, as the service would.
    if (role !== 'quick_screen') {
      const honest = executor.answer;
      const own = '00000000-0000-4000-8000-000000000000';
      // Each identifier the task input shows, replaced by one of the answer's own.
      executor.answer = (r, shown) => honest(r, Object.fromEntries(Object.keys(shown).map((key) => [key, own])));
      const unbound = await checkRoute(route!, executor, new AbortController().signal);
      assert.equal(unbound.passed, false);
      assert.match(String(unbound.failure), /^invalid_output/);
      executor.answer = honest;
    }
    // The harness really ran: one dispatch, and the installed version can be read without one.
    assert.equal(
      (await native.audits()).filter((row) => row.kind === 'dispatch').length,
      role === 'quick_screen' ? 1 : 2
    );
    assert.equal(await executor.harnessVersion(provider, new AbortController().signal), result.harnessVersion);
    // A route whose model returns an output the schema refuses does not pass, and says why by rule.
    executor.answer = () => ({ kind: role });
    const refused = await checkRoute(route!, executor, new AbortController().signal);
    assert.equal(refused.passed, false);
    assert.match(String(refused.failure), /^invalid_output/);
  });

test('#179 W8h: a probe whose low effort Claude Code refuses is checked once more at its lane’s effort, never read as unavailable', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-route-check-'));
  roots.push(root);
  const native = await providerNatives(root);
  const executor = native.native(path.join(root, 'executions'));
  const lane = { outputRole: 'novelty_check', profile: profile('novelty', 'anthropic', 'claude-sonnet-5-5', 'high') };
  const route = probeRoute({ provider: 'anthropic', mode: 'subscription', model: 'claude-mythos-5-2' }, [
    lane,
  ] as never)!;
  assert.deepEqual([route.effort, route.laneEffort], ['low', 'high']);
  const signal = new AbortController().signal;
  // The installed CLI does not take the effort value: it exits before it reads input or starts a session.
  // (The probe reads only whether the model answered: the synthetic model answers in the novelty role's own shape.)
  executor.scenario = { rejectEffort: 'low' };
  const rejected = await checkAccess(route, executor, signal);
  assert.deepEqual(
    [rejected.modelAccess, rejected.route.effort, rejected.retriedAfter],
    ['available', 'high', 'transport'],
    JSON.stringify(rejected)
  );
  assert.equal((await native.audits()).filter((row) => row.kind === 'launch_rejected').length, 1);
  // The session begins at another effort than asked, for the model asked.
  executor.scenario = { effortTaken: { low: 'medium' } };
  const changed = await checkAccess(route, executor, signal);
  assert.deepEqual(
    [changed.modelAccess, changed.route.effort, changed.retriedAfter],
    ['available', 'high', 'model_rollback'],
    JSON.stringify(changed)
  );
  // A request the provider refuses says nothing of the settings: unclear, and not run again.
  executor.scenario = { mode: 'assistant_invalid_request' };
  const refused = await checkAccess(route, executor, signal);
  assert.deepEqual(
    [refused.modelAccess, refused.settingRefused, refused.retriedAfter, refused.route.effort],
    [null, undefined, undefined, 'low'],
    JSON.stringify(refused)
  );
  // The plan refusing the model is the only unavailable answer, and it is not run again.
  executor.scenario = { mode: 'model_not_found' };
  const unavailable = await checkAccess(route, executor, signal);
  assert.deepEqual(
    [unavailable.modelAccess, unavailable.settingRefused, unavailable.retriedAfter, unavailable.route.effort],
    ['unavailable', undefined, undefined, 'low'],
    JSON.stringify(unavailable)
  );
  // A CLI that exits before a session for another reason may have sent a request: unclear, and not run again.
  executor.scenario = { mode: 'launch_rejected' };
  const exited = await checkAccess(route, executor, signal);
  assert.deepEqual(
    [exited.modelAccess, exited.settingRefused, exited.retriedAfter, exited.route.effort],
    [null, undefined, undefined, 'low'],
    JSON.stringify(exited)
  );
  // A second run that would not fit what is left of a check limit is not made.
  executor.scenario = { rejectEffort: 'low' };
  const held = await checkAccess(route, executor, signal, () => false);
  assert.deepEqual([held.settingRefused, held.retriedAfter, held.route.effort], [true, undefined, 'low']);
  // A probe that answered at its own effort runs once.
  executor.scenario = {};
  const answered = await checkAccess(route, executor, signal);
  assert.deepEqual(
    [answered.modelAccess, answered.retriedAfter, answered.route.effort],
    ['available', undefined, 'low']
  );
});

// Live 2026-12-11 (Codex 0.177.1, the first that runs gpt-6.3-astra on a ChatGPT account): the 6.3 preparation check.
const recordedRoutes = [
  ...['0.172.0', '0.173.0'].flatMap((version) =>
    (
      [
        ['gpt-6-luna', 'novelty', 'low'],
        ['gpt-6.2-astra', 'solve_preparation', 'max'],
      ] as const
    ).map(([model, role, effort]) => [version, model, role, effort] as const)
  ),
  ['0.177.1', 'gpt-6.3-astra', 'solve_preparation', 'max'] as const,
];
for (const [version, model, role, effort] of recordedRoutes)
  test(`Codex ${version} ${model} delivers the accepted route check after its recorded completion`, async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-route-check-'));
    roots.push(root);
    const native = await providerNatives(root);
    const executions = path.join(root, 'executions');
    const executor = native.native(executions);
    const fixture = JSON.parse(
      gunzipSync(
        await fs.readFile(new URL(`./fixtures/streams/codex-${version}-${model}-route.json.gz`, import.meta.url))
      ).toString()
    );
    assert.deepEqual(contentStrings(fixture), []);
    const frames = replayLines(fixture, { session: 'unused', model, effort }).map((line) => JSON.parse(line));
    const final = frames.findLastIndex(
      (frame) => frame.method === 'item/completed' && frame.params.item.type === 'agentMessage'
    );
    assert.ok(final > 0);
    assert.equal(frames.at(-1).params.turn.status, 'completed');
    executor.scenario = {
      mode: role === 'solve_preparation' ? 'no_retrieval' : 'direct_success',
      codexVersion: version,
      completionFrames: frames.slice(final + 1),
      holdAfterCompletion: version === '0.173.0',
    };
    // macOS CI (#148): Codex 0.173.0 ignores SIGTERM after its completed turn, so teardown kills the group and then
    // allows a second for its pipes to reach end of file before it calls the drain cut off. A slow runner can take
    // longer, and the process is then rightly not confirmed stopped. Here that drain waits for the real end of file,
    // which the record must then confirm. The bound is armed at most once: the supervisor's own one-second kill can
    // close the pipes before the parent arms it at all (panel macci-r1).
    let drainBounds = 0;
    if (executor.scenario.holdAfterCompletion) {
      const schedule = globalThis.setTimeout;
      t.mock.method(globalThis, 'setTimeout', (callback: (...args: any[]) => void, ms: number, ...args: any[]) => {
        if (callback.name !== 'cutOff') return schedule(callback, ms, ...args);
        drainBounds++;
        return schedule(callback, 60_000, ...args);
      });
    }
    const [route] = checkRoutes([profile(role, 'openai', model, effort)]);
    const result = await checkRoute(route!, executor, new AbortController().signal);
    assert.deepEqual([result.passed, result.failure, result.harnessVersion], [true, null, version]);
    assert(drainBounds <= (executor.scenario.holdAfterCompletion ? 1 : 0), String(drainBounds));
    const [id] = await fs.readdir(executions);
    const { outcome } = JSON.parse(await fs.readFile(path.join(executions, id!, 'outcome.json'), 'utf8'));
    assert.equal(outcome.launch.submitted, true);
    assert.equal(
      outcome.profile.control.localProcess,
      'stopped',
      JSON.stringify([outcome.failure, outcome.profile.control.localStop])
    );
    assert.deepEqual([outcome.state, outcome.failure], ['returned', null]);
  });

test('Codex disables an enabled legacy alias in the participant configuration', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-route-check-'));
  roots.push(root);
  const native = await providerNatives(root);
  const executor = native.native(path.join(root, 'executions'));
  executor.scenario = { enabledAliases: true };
  const [route] = checkRoutes([profile('novelty', 'openai', 'gpt-6-luna', 'low')]);
  const result = await checkRoute(route!, executor, new AbortController().signal);
  assert.deepEqual([result.passed, result.failure], [true, null], JSON.stringify(result));
});

test('the route check delivers an accepted completed turn from a cleanup timeout receipt', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-route-check-'));
  roots.push(root);
  const executor = (await providerNatives(root)).native(path.join(root, 'executions'));
  const [route] = checkRoutes([profile('novelty', 'openai', 'gpt-6-luna', 'low')]);
  const dispatch = executor.dispatchLaunch.bind(executor);
  let taskTimedOut = false;
  executor.dispatchLaunch = async (...args) => {
    const outcome = await dispatch(...args);
    assert.equal(outcome.launch?.submitted, true);
    const profile = outcome.profile!;
    return {
      ...outcome,
      state: 'unknown',
      failure: 'timeout',
      profile: {
        ...profile,
        termination: taskTimedOut ? 'task_timeout' : null,
        control: { ...profile.control!, localProcess: 'unknown', localStop: 'other_limit' },
      },
    };
  };
  assert.equal((await checkRoute(route!, executor, new AbortController().signal)).passed, true);
  taskTimedOut = true;
  assert.equal((await checkRoute(route!, executor, new AbortController().signal)).passed, false);
});

// go-v2.64 (run 50): a plan pins its known-result confirmation apart from its role profiles: a screen on the preparation
// model at medium effort. Its route is checked like any other.
test('go-v2.64: the known-result confirmation route is checked with the plan’s own routes', async () => {
  const { planProfiles } = await import('../src/launch/commands.ts');
  const confirmation = profile('novelty', 'openai', 'frontier-openai', 'medium');
  const routes = (profiles: Parameters<typeof checkRoutes>[0]) =>
    checkRoutes(profiles).map(({ provider, modelId, effort, role }) => [provider, modelId, effort, role].join(' '));
  assert.deepEqual(routes(planProfiles({ roleProfiles: plan })), routes(plan));
  // A scout has its own check until a screen also needs that provider, model and effort.
  const scout = profile('scout', 'openai', 'frontier-openai', 'medium');
  assert.deepEqual(routes(planProfiles({ roleProfiles: [scout] })), ['openai frontier-openai medium scout']);
  assert.deepEqual(routes(planProfiles({ roleProfiles: [scout], knownResultConfirmation: confirmation })), [
    'openai frontier-openai medium novelty',
  ]);
  // A screen route, checked with the screens.
  assert.deepEqual(routes(planProfiles({ roleProfiles: plan, knownResultConfirmation: confirmation })), [
    'openai gpt-6-luna low novelty',
    'anthropic claude-haiku-5-5 low novelty',
    'openai frontier-openai medium novelty',
    'openai frontier-openai max quick_screen',
    'anthropic frontier-anthropic max critique',
  ]);
});
