// #143: provider and account errors in publication sessions, and the author route preflight.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { executionProfileSchema, publicationLaneSchema } from '@coldharvest/contracts/go-v2';
import { outputFixtures, profileFixture } from '@coldharvest/contracts/go-v2/fixtures';
import { saveOutcome } from '../src/providers/storage.ts';
import {
  preflightScopeReview,
  quotesOnlyMarker,
  reviewPublicationReadme,
  scopeReviewRequest,
} from '../src/launch/publish/scope-review.ts';
import { PublicationStopError } from '../src/launch/publish/model.ts';
import { checkPublicationAuthorRoute, publicationAuthorStopUnconfirmed } from '../src/launch/publish/author.ts';
import {
  publicationRouteChecksDirectory,
  requirePublicationAuthorRoute,
} from '../src/launch/publish/route-preflight.ts';
import { providerNatives, writeUsageReport } from './helpers/launch-native.mts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

const accountErrors = [
  {
    error: 'billing_error',
    status: 400,
    text: 'Your credit balance is too low to access the Anthropic API.',
    said: /Anthropic rejected the subscription for the publication (?:README review|route check): Your credit balance is too low to access the Anthropic API\. Add credit/,
  },
  {
    error: 'authentication_error',
    status: 401,
    text: 'Invalid bearer token',
    said: /Anthropic rejected the subscription credentials for the publication (?:README review|route check): Invalid bearer token\. Sign in again/,
  },
  {
    error: 'model_not_found',
    status: 404,
    text: 'model: claude-sonnet-5-5 was not found',
    said: /Anthropic does not offer claude-sonnet-5-5 to this subscription for the publication (?:README review|route check): model: claude-sonnet-5-5 was not found\. Check the model access/,
  },
] as const;

function anthropicLane() {
  const base = profileFixture('solve_preparation');
  const issued = executionProfileSchema.parse({
    ...base,
    model: {
      ...base.model,
      provider: 'anthropic',
      modelId: 'claude-sonnet-5-5',
      effort: 'medium',
      capabilities: ['isolated_context', 'structured_output'],
    },
    limits: { ...base.limits, searchCalls: 0, fetchCalls: 0 },
  });
  return publicationLaneSchema.parse({
    role: 'publish',
    tier: 'frontier',
    instructions: 'Write the documents.',
    defaultCapMicrousd: 15_000_000,
    profile: issued,
  });
}

async function scratch(prefix: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

for (const { error, status, text, said } of accountErrors)
  test('a README review ' + error + ' stops with the provider message and does not block a later review', async () => {
    const root = await scratch('ch-review-account-error-');
    const directory = path.join(root, 'draft');
    await fs.mkdir(directory, { mode: 0o700 });
    const native = await providerNatives(root);
    const lane = anthropicLane();
    let refuse = true;
    const executor: Parameters<typeof reviewPublicationReadme>[1] = (_task, executions) => {
      const adapter = native.native(executions);
      adapter.scenario = refuse
        ? { mode: 'account_error', accountError: { error, status, text } }
        : {
            mode: 'no_retrieval',
            toolCalls: 0,
            modelUsage: { 'claude-sonnet-5-5': { inputTokens: 10, outputTokens: 20 } },
          };
      adapter.answer = () => ({
        kind: 'verify_review',
        verdict: 'matches',
        note: 'Compared the recorded finite theorem.',
        scopeReview: null,
      });
      if (!refuse) {
        const dispatch = adapter.dispatchLaunch.bind(adapter);
        adapter.dispatchLaunch = async (...args) => {
          const outcome = await dispatch(...args);
          await writeUsageReport(args[0].directory);
          return outcome;
        };
      }
      return adapter;
    };
    const input = {
      draftSha256: '0'.repeat(64),
      candidate: { intro: 'A checked finite theorem.', proposal: null },
      approvedRecord: { approvedType: 'True', proofExportSha256: 'a'.repeat(64) },
    };
    const signal = new AbortController().signal;
    const draft = { directory, exclusionsDigest: '1'.repeat(64), allowNewReview: true, commandName: 'ch' };
    const stopped = await reviewPublicationReadme(lane, executor, input, 1_000_000, signal, draft).then(
      () => assert.fail('the review must stop'),
      (failure: unknown) => failure
    );
    assert.ok(stopped instanceof PublicationStopError, String(stopped));
    assert.match(stopped.message, said);
    assert.doesNotMatch(stopped.message, /could not be measured|incomplete/);
    // The stream proves the refused review spent nothing: no unavailable final usage.
    assert.doesNotMatch(stopped.spent, /unavailable/);
    assert.match(stopped.next, /choose the other publication author/);
    // A refused review with proven zero spend reviewed nothing: the next review is not blocked by it.
    refuse = false;
    const confirm = async () => true;
    const passed = await reviewPublicationReadme(lane, executor, input, 1_000_000, signal, draft, confirm);
    assert.equal(passed.verdict, 'approved');
    assert.equal((await native.audits()).filter(({ kind }) => kind === 'dispatch').length, 2);
  });

test('0.1.14 (CH-55532): a README review that refuses only the outreach quotes keeps the README, fail-safe', async () => {
  const root = await scratch('ch-review-quotes-only-');
  const native = await providerNatives(root);
  const lane = anthropicLane();
  let answer: { verdict: string; note: string } = { verdict: 'differs', note: '' };
  const executor: Parameters<typeof reviewPublicationReadme>[1] = (_task, executions) => {
    const adapter = native.native(executions);
    adapter.scenario = {
      mode: 'no_retrieval',
      toolCalls: 0,
      modelUsage: { 'claude-sonnet-5-5': { inputTokens: 10, outputTokens: 20 } },
    };
    adapter.answer = () => ({ kind: 'verify_review', ...answer, scopeReview: null });
    const dispatch = adapter.dispatchLaunch.bind(adapter);
    adapter.dispatchLaunch = async (...args) => {
      const outcome = await dispatch(...args);
      await writeUsageReport(args[0].directory);
      return outcome;
    };
    return adapter;
  };
  const quoted = {
    draftSha256: '0'.repeat(64),
    candidate: {
      proposal: null,
      outreachQuotes: { answer: 'Yes: the specified commutator has infinite order.' },
      readme: '**Yes: the specified commutator has infinite order.**',
    },
    approvedRecord: { approvedType: 'True', proofExportSha256: 'a'.repeat(64) },
  };
  const signal = new AbortController().signal;
  const confirm = async () => true;
  const review = async (
    input: typeof quoted | (Omit<typeof quoted, 'candidate'> & { candidate: object }),
    name: string
  ) => {
    const directory = path.join(root, name);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const draft = { directory, exclusionsDigest: '1'.repeat(64), allowNewReview: true, commandName: 'ch' };
    return { draft, decision: await reviewPublicationReadme(lane, executor, input, 1_000_000, signal, draft, confirm) };
  };
  const dispatches = async () => (await native.audits()).filter(({ kind }) => kind === 'dispatch').length;

  // The marker passes the README and withholds the quotes; a saved review is reused with the same tier.
  answer = { verdict: 'differs', note: quotesOnlyMarker + ' the answer does not identify the commutator.' };
  const withheld = await review(quoted, 'withheld');
  assert.equal(withheld.decision.verdict, 'approved');
  assert.equal(withheld.decision.quotesWithheld, true);
  const reused = await reviewPublicationReadme(lane, executor, quoted, 1_000_000, signal, withheld.draft, confirm);
  assert.deepEqual({ ...reused, spendMicrousd: 0 }, { verdict: 'approved', quotesWithheld: true, spendMicrousd: 0 });
  assert.equal(await dispatches(), 1);
  const admission = await preflightScopeReview(lane, executor, quoted, 1_000_000, withheld.draft);
  assert.equal(admission.hasPassingReview, true);

  // Fail safe: no marker, the marker anywhere but the start, a request that offered no quotes, or the marker with any
  // verdict but `differs` (panel publish-0114-r1: `stronger` means the README overclaims) rejects the README.
  for (const [name, note, input, verdict] of [
    ['plain', 'The answer does not identify the commutator.', quoted, 'differs'],
    ['inside', 'Rejected. ' + quotesOnlyMarker + ' the answer.', quoted, 'differs'],
    [
      'unquoted',
      quotesOnlyMarker + ' the answer.',
      { ...quoted, candidate: { proposal: null, readme: 'R' } },
      'differs',
    ],
    ['stronger', quotesOnlyMarker + ' the answer.', quoted, 'stronger'],
    ['weaker', quotesOnlyMarker + ' the answer.', quoted, 'weaker'],
    // Panel publish-0114-r2: a pass that carries the marker contradicts itself.
    ['contradiction', quotesOnlyMarker + ' the answer.', quoted, 'matches'],
  ] as const) {
    answer = { verdict, note } as typeof answer;
    const { decision } = await review(input, name);
    assert.equal(decision.verdict, 'rejected', name);
    assert.equal(decision.quotesWithheld, undefined, name);
  }
  // A full pass keeps the quotes.
  answer = { verdict: 'matches', note: 'Every assertion is supported.' };
  const passed = await review(quoted, 'passed');
  assert.equal(passed.decision.verdict, 'approved');
  assert.equal(passed.decision.quotesWithheld, undefined);

  // A review saved by 0.1.13 used the same request without the quotes-only instruction, and still admits the draft.
  const current = await scopeReviewRequest(lane, quoted);
  const released = await scopeReviewRequest(lane, quoted, true);
  assert.deepEqual(current.templateDigests, [current.templateDigest, released.templateDigest]);
  assert.equal(released.templateDigests.length, 1);
  const line = current.request.system.split('\n').find((text) => text.includes(quotesOnlyMarker))!;
  assert.match(line, /^If the README passes and only an outreach quote fails, submit verdict differs/u);
  assert.equal(released.request.system, current.request.system.replace('\n' + line, ''));
  // Without quotes there is no instruction and a single template.
  assert.equal(
    (await scopeReviewRequest(lane, { ...quoted, candidate: { proposal: null } })).templateDigests.length,
    1
  );
});

for (const { error, status, text, said } of accountErrors)
  test('the author route preflight stops on ' + error + ' with the provider message on a stop card', async () => {
    const root = await scratch('ch-author-preflight-');
    const workParent = path.join(root, 'publication');
    await fs.mkdir(workParent, { mode: 0o700 });
    const native = await providerNatives(root);
    const lines: string[] = [];
    let refuse = true;
    const options = {
      lane: anthropicLane(),
      workParent,
      executor: (_task: unknown, executions: string) => {
        const adapter = native.native(executions);
        adapter.scenario = refuse
          ? { mode: 'account_error', accountError: { error, status, text } }
          : { mode: 'no_retrieval', toolCalls: 0 };
        adapter.answer = () => outputFixtures().publish;
        return adapter;
      },
      line: async (message: string) => lines.push(message),
      commandName: 'ch',
      signal: new AbortController().signal,
    };
    const stopped = await requirePublicationAuthorRoute(options).then(
      () => assert.fail('the preflight must stop'),
      (failure: unknown) => failure
    );
    assert.ok(stopped instanceof PublicationStopError, String(stopped));
    assert.match(stopped.message, said);
    // The stream proves the refused check spent nothing.
    assert.match(stopped.spent, /^Route check: \$0\.000000 /);
    assert.match(stopped.kept, /Nothing was drafted, reviewed or published/);
    assert.match(stopped.next, /choose the other publication author/);
    assert.match(lines[0]!, /Checking the Anthropic claude-sonnet-5-5 publication author with one small task/);
    // A failed check is not reused: the next preflight checks again, and a pass is then reused.
    refuse = false;
    await requirePublicationAuthorRoute(options);
    await requirePublicationAuthorRoute(options);
    assert.equal((await native.audits()).filter(({ kind }) => kind === 'dispatch').length, 2);
    assert.match(lines.at(-1)!, /Publication author route checked/);
  });

test('a failed author route check names the command this run was invoked by (#156 H8)', async () => {
  const root = await scratch('ch-author-preflight-command-');
  const workParent = path.join(root, 'publication');
  await fs.mkdir(workParent, { mode: 0o700 });
  const native = await providerNatives(root);
  const stopped = await requirePublicationAuthorRoute({
    lane: anthropicLane(),
    workParent,
    executor: (_task: unknown, executions: string) => {
      const adapter = native.native(executions);
      adapter.scenario = { mode: 'no_retrieval', toolCalls: 0 };
      adapter.answer = () => ({ unexpected: true });
      return adapter;
    },
    line: async () => undefined,
    commandName: 'npx coldharvest',
    signal: new AbortController().signal,
  }).then(
    () => assert.fail('the preflight must stop'),
    (failure: unknown) => failure
  );
  assert.ok(stopped instanceof PublicationStopError, String(stopped));
  assert.match(stopped.message, /route check did not pass/);
  assert.equal(
    stopped.next,
    'Run npx coldharvest check --publish for the publication provider, then run publish again.'
  );
});

test('the author route preflight reuses a recent pass of the same route, kept per route', async () => {
  const root = await scratch('ch-author-preflight-reuse-');
  const workParent = path.join(root, 'publication');
  await fs.mkdir(workParent, { mode: 0o700 });
  const native = await providerNatives(root);
  let now = new Date('2026-12-05T12:00:00.000Z');
  const lane = anthropicLane();
  const options = {
    lane,
    workParent,
    executor: (_task: unknown, executions: string) => {
      const adapter = native.native(executions);
      adapter.scenario = { mode: 'no_retrieval', toolCalls: 0 };
      adapter.answer = () => outputFixtures().publish;
      return adapter;
    },
    line: async () => undefined,
    commandName: 'ch',
    signal: new AbortController().signal,
    now: () => now,
  };
  const dispatches = async () => (await native.audits()).filter(({ kind }) => kind === 'dispatch').length;
  const highEffort = { ...lane, profile: { ...lane.profile, model: { ...lane.profile.model, effort: 'high' } } };
  await requirePublicationAuthorRoute(options);
  await requirePublicationAuthorRoute({ ...options, lane: highEffort });
  assert.equal(await dispatches(), 2);
  // Within the hour each route's own pass is reused, the other route's pass kept beside it.
  now = new Date(now.getTime() + 50 * 60_000);
  await requirePublicationAuthorRoute(options);
  await requirePublicationAuthorRoute({ ...options, lane: highEffort });
  assert.equal(await dispatches(), 2);
  // Past the hour, the route is checked again.
  now = new Date(now.getTime() + 11 * 60_000);
  await requirePublicationAuthorRoute(options);
  assert.equal(await dispatches(), 3);
});

test('a refusal whose stream does not prove zero keeps its spend unmeasured; terminal errors keep their text', async () => {
  for (const variant of [
    'missing-counters',
    'nested-counter',
    'string-counter',
    'deep-counters',
    'retry',
    'unreadable',
    'unknown-subtype',
    'errors-text',
    'descriptive-fields',
  ] as const) {
    const root = await scratch('ch-author-preflight-unproven-');
    const workParent = path.join(root, 'publication');
    await fs.mkdir(workParent, { mode: 0o700 });
    const native = await providerNatives(root);
    const stopped = await requirePublicationAuthorRoute({
      commandName: 'ch',
      lane: anthropicLane(),
      workParent,
      executor: (_task: unknown, executions: string) => {
        const adapter = native.native(executions);
        adapter.scenario = {
          mode: 'account_error',
          accountError: {
            error: 'billing_error',
            status: 400,
            text: 'Credit balance is too low',
            ...(variant === 'missing-counters' && { usage: { input_tokens: 0 } }),
            ...(variant === 'nested-counter' && {
              usage: {
                input_tokens: 0,
                output_tokens: 0,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
                cache_creation: { ephemeral_1h_input_tokens: 5 },
              },
            }),
            // A counter that is not the number 0, or a structure too deep to inspect, does not prove zero.
            ...(variant === 'string-counter' && {
              usage: {
                input_tokens: 0,
                output_tokens: 0,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
                cache_creation: { ephemeral_1h_input_tokens: '5' },
              },
            }),
            ...(variant === 'deep-counters' && {
              usage: {
                input_tokens: 0,
                output_tokens: 0,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
                a: { b: { c: { d: { e: { f: { web_search_requests: 3 } } } } } },
              },
            }),
            // Descriptive fields beside zero counters still prove zero.
            ...(variant === 'descriptive-fields' && {
              usage: {
                input_tokens: 0,
                output_tokens: 0,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
                service_tier: 'standard',
                server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
                cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
              },
            }),
            ...(variant === 'unreadable' && { unreadable: true }),
            ...(variant === 'unknown-subtype' && { subtype: 'success_maybe' }),
            ...(variant === 'errors-text' && { textIn: 'errors' }),
          },
          ...(variant === 'retry' && { retryNotices: 1 }),
        };
        return adapter;
      },
      line: async () => undefined,
      signal: new AbortController().signal,
    }).then(
      () => assert.fail('the preflight must stop'),
      (failure: unknown) => failure
    );
    assert.ok(stopped instanceof PublicationStopError, String(stopped));
    assert.match(stopped.message, /: Credit balance is too low\. Add credit/, variant);
    // Only the terminal's own error list carried the text; that stream still proves zero.
    if (variant === 'errors-text' || variant === 'descriptive-fields')
      assert.match(stopped.spent, /^Route check: \$0\.000000 /, variant);
    else assert.equal(stopped.spent, 'Route check: unmeasured', variant);
  }
});

test('a passing route check whose session did not confirm it stopped admits no further paid work', async (t) => {
  const root = await scratch('ch-author-preflight-running-');
  const workParent = path.join(root, 'publication');
  await fs.mkdir(workParent, { mode: 0o700 });
  const native = await providerNatives(root);
  const lane = anthropicLane();
  const codex = {
    ...lane,
    profile: { ...lane.profile, model: { ...lane.profile.model, provider: 'openai', modelId: 'gpt-6.1-terra' } },
  };
  const options = {
    lane: codex,
    workParent,
    executor: (_task: unknown, executions: string) => {
      const adapter = native.native(executions);
      adapter.scenario = { mode: 'no_retrieval', toolCalls: 0 };
      adapter.answer = () => outputFixtures().publish;
      const dispatch = adapter.dispatchLaunch.bind(adapter);
      adapter.dispatchLaunch = async (...args) => {
        const outcome = await dispatch(...args);
        assert.ok(outcome.profile?.control);
        const changed = {
          ...outcome,
          profile: { ...outcome.profile, control: { ...outcome.profile.control, localProcess: 'unknown' as const } },
        };
        await saveOutcome(args[0], changed);
        return changed;
      };
      return adapter;
    },
    line: async () => undefined,
    commandName: 'ch',
    signal: new AbortController().signal,
  };
  const stopped = await requirePublicationAuthorRoute(options).then(
    () => assert.fail('the preflight must stop'),
    (failure: unknown) => failure
  );
  assert.ok(stopped instanceof PublicationStopError, String(stopped));
  assert.match(stopped.message, /did not confirm it stopped/);
  assert.match(stopped.next, /confirm that the check session has stopped/);
  // No pass was recorded, and the next publish asks for the stop acknowledgement.
  assert.equal(await publicationAuthorStopUnconfirmed(workParent, t.signal), true);
  await requirePublicationAuthorRoute(options).catch(() => undefined);
  assert.equal((await native.audits()).filter(({ kind }) => kind === 'dispatch').length, 2);
});

test('an author route check left without a receipt needs the stop acknowledgement before more paid work', async (t) => {
  const root = await scratch('ch-author-preflight-interrupted-');
  const workParent = path.join(root, 'publication');
  await fs.mkdir(workParent, { mode: 0o700 });
  const native = await providerNatives(root);
  let directory: string | undefined;
  await requirePublicationAuthorRoute({
    commandName: 'ch',
    lane: anthropicLane(),
    workParent,
    executor: (_task: unknown, executions: string) => {
      const adapter = native.native(executions);
      adapter.scenario = { mode: 'no_retrieval', toolCalls: 0 };
      adapter.answer = () => outputFixtures().publish;
      const dispatch = adapter.dispatchLaunch.bind(adapter);
      adapter.dispatchLaunch = async (...args) => {
        directory = args[0].directory;
        await dispatch(...args);
        // The client stopped after the session started and before its receipt was written.
        await fs.rm(path.join(args[0].directory, 'outcome.json'));
        throw Object.assign(new Error('client stopped'), { kind: 'transport' });
      };
      return adapter;
    },
    line: async () => undefined,
    signal: new AbortController().signal,
  }).catch(() => undefined);
  assert.ok(directory?.startsWith(publicationRouteChecksDirectory(workParent) + path.sep));
  assert.equal(await publicationAuthorStopUnconfirmed(workParent, t.signal), true);
});

test('a Codex account refusal shows the provider text from its verified capture', async () => {
  const root = await scratch('ch-author-preflight-codex-');
  const workParent = path.join(root, 'publication');
  await fs.mkdir(workParent, { mode: 0o700 });
  const native = await providerNatives(root);
  const lane = anthropicLane();
  const codex = {
    ...lane,
    profile: { ...lane.profile, model: { ...lane.profile.model, provider: 'openai', modelId: 'gpt-6.1-terra' } },
  };
  const quota = {
    message: JSON.stringify({
      type: 'error',
      error: { message: 'You exceeded your current quota.', type: 'insufficient_quota', code: 'insufficient_quota' },
      status: 429,
    }),
    codexErrorInfo: 'usageLimitExceeded',
    additionalDetails: null,
  };
  const stopped = await requirePublicationAuthorRoute({
    commandName: 'ch',
    lane: codex,
    workParent,
    executor: (_task: unknown, executions: string) => {
      const adapter = native.native(executions);
      adapter.scenario = { mode: 'policy_rejection', errorBeforeTerminal: quota };
      return adapter;
    },
    line: async () => undefined,
    signal: new AbortController().signal,
  }).then(
    () => assert.fail('the preflight must stop'),
    (failure: unknown) => failure
  );
  assert.ok(stopped instanceof PublicationStopError, String(stopped));
  assert.match(
    stopped.message,
    /^OpenAI rejected the subscription for the publication route check: You exceeded your current quota\. Add credit/
  );
  // Only a Claude Code stream can prove zero spend.
  assert.doesNotMatch(stopped.spent, /\$0\.000000/);
});

test('an author session whose saved stream ended needs no stop acknowledgement; an unverified stream does', async (t) => {
  const root = await scratch('ch-author-stop-');
  const native = await providerNatives(root);
  const executions = path.join(root, 'executions-' + 'c'.repeat(64));
  const executor = native.native(executions);
  executor.scenario = {
    mode: 'account_error',
    accountError: { error: 'billing_error', status: 400, text: 'Credit balance is too low' },
  };
  const dispatch = executor.dispatchLaunch.bind(executor);
  executor.dispatchLaunch = async (...args) => {
    const outcome = await dispatch(...args);
    assert.ok(outcome.profile?.control);
    // The local process group could not be confirmed stopped.
    const changed = {
      ...outcome,
      profile: { ...outcome.profile, control: { ...outcome.profile.control, localProcess: 'unknown' as const } },
    };
    await saveOutcome(args[0], changed);
    return changed;
  };
  const result = await checkPublicationAuthorRoute(anthropicLane(), () => executor, t.signal);
  assert.equal(result.passed, false);
  // The check's task has the publication author's output role, so it is read as an author session.
  const [id] = (await fs.readdir(executions)).filter((name) => /^[0-9a-f-]{36}$/u.test(name));
  assert.ok(id);
  assert.equal(await publicationAuthorStopUnconfirmed(root, t.signal), false);
  await fs.appendFile(path.join(executions, id, 'stdout.ndjson'), '{"type":"assistant"}\n');
  assert.equal(await publicationAuthorStopUnconfirmed(root, t.signal), true);
});
