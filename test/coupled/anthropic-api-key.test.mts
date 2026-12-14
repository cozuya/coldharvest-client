// #46 B10: Anthropic API key end to end through the real CLI, Fastify and isolated Mongo with the go-v1.10 v9 policy
// and a bounded Anthropic Messages API emulator: `ch setup` key selection, then screen (web search and web fetch),
// preparation, solve and critique on `run`. The historical route used claude-haiku-5-5 at effort low, thinking disabled, provider
// cap, zero reasoning. API-key solves have no computation (#25).
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { anthropicEvents, sse, streaming } from '../fixtures/api-provider.mts';
import { PromptCancelled } from '../../src/ui/local.ts';
import type { TargetDecision, TargetPrompts, TargetRecoveryChoice } from '../../src/workflow/target.ts';
import assert from 'node:assert/strict';
import { withCoupled } from '../helpers/coupled.mts';
import { coupledServer } from '../helpers/coupled-server.mts';
import { researchFixture } from '../helpers/research.mts';
import { run } from '../helpers/go-v1-app.mts';
import { Accounts, accountFile } from '../../src/persistence/accounts.ts';
import { Journal, journalRoot } from '../../src/persistence/journal.ts';
import type { SetupPrompts } from '../../src/workflow/setup.ts';

const key = 'sk-ant-SYNTHETIC-abcdef0123456789';

async function catalogProblem(f: any, problemNo: number) {
  const server: any = await coupledServer();
  const owner = await f.db.collectionOf(f.store, 'participants').findOne({});
  const { problem, version: v1 } = server.problemWithVersion(owner, { problemNo, title: `SYNTHETIC API ${problemNo}` });
  const v2 = server.exactVersion(v1);
  problem.currentVersionId = v2._id;
  await f.db.inTransaction(f.store, async (session: any) => {
    for (const [name, doc] of [
      ['problems', problem],
      ['problem_versions', v1],
      ['problem_versions', v2],
    ])
      await f.db.insertValidated(f.store, name, doc, session);
    await f.db.insertValidated(
      f.store,
      'assessments',
      server.assessment(
        { kind: 'problem_version', id: v2._id },
        { kind: 'difficulty', stars: 2, modelPolicyId: null, rationale: 'SYNTHETIC difficulty.' }
      ),
      session
    );
  });
  return problem;
}

/** `ch setup` exactly as a participant answers it: Anthropic by API key, OpenAI off. */
/** The key `ch setup` stored; the provider adapter and the emulator both read it. */
const stored: { key: string | null } = { key: null };
const storedKey = (provider: 'openai' | 'anthropic') => (provider === 'anthropic' ? stored.key : null);

async function setUp(f: any, fixture: Awaited<ReturnType<typeof researchFixture>>) {
  stored.key = null;
  const accounts = new Accounts(accountFile(fixture.context.env));
  const options = { accounts, httpClient: f.http, executorFactory: fixture.factory, signal: f.signal };
  assert.equal(await run(['login'], fixture.context, options), 0, fixture.output());
  const asked: string[] = [];
  const prompts: SetupPrompts = {
    async notice() {},
    async consent() {
      return true;
    },
    async mode(provider) {
      asked.push(`mode:${provider}`);
      return provider === 'anthropic' ? 'api_key' : 'disabled';
    },
    async defaultProvider(enabled) {
      assert.deepEqual(enabled, ['anthropic']);
      return 'anthropic';
    },
    async key(provider, hasStoredKey) {
      asked.push(`key:${provider}:${hasStoredKey}`);
      return key;
    },
    async acknowledgeByok() {
      return true;
    },
    async solverSeed() {
      return false;
    },
  };
  assert.equal(await run(['setup'], fixture.context, { ...options, prompts }), 0, fixture.output());
  assert.deepEqual(asked, ['mode:openai', 'mode:anthropic', 'key:anthropic:false']);
  const account = (await accounts.active())!;
  assert.deepEqual(account.intent?.change?.modes ?? account.settings.preferences.modes, {
    openai: 'disabled',
    anthropic: 'api_key',
  });
  assert.doesNotMatch(fixture.output(), new RegExp(key), 'the key is never echoed');
  // The key typed in setup is the one stored for Anthropic, and the one every request sends (the emulator requires it).
  assert.equal(account.keys.anthropic, key);
  assert.equal(account.keys.openai, null);
  stored.key = account.keys.anthropic;
  return { accounts, account, journal: new Journal(journalRoot(fixture.context.env)), options };
}

const approvedRoute = (request: any) => {
  if (['novelty', 'target_resolution'].includes(request.task.kind)) {
    assert.equal(request.task.model.modelId, 'claude-haiku-5-5');
    assert.equal(request.task.model.effort, 'low');
    assert.equal(request.task.profile.thinking, 'disabled');
    assert.equal(request.task.profile.limits.maxReasoningTokens, 0);
    assert.equal(request.task.profile.limits.tokenEnforcement, 'provider_cap');
  }
  assert.equal(request.task.model.mode, 'api_key');
  assert.equal('computation' in request.task.profile ? request.task.profile.computation : null, null);
};

test('real Fastify/Mongo: Anthropic API key — setup, then run screens (search + fetch), prepares, solves and critiques', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const kinds: string[] = [];
      const fixture = await researchFixture(
        f,
        async (request, research) => {
          kinds.push(request.task.kind);
          approvedRoute(request);
          if (research.result.kind === 'solve') {
            research.result.resultKind = 'candidate_proof';
            research.result.claim = 'SYNTHETIC candidate';
            research.result.scope = { coverage: 'full', description: 'SYNTHETIC', assumptions: [] };
          }
          return { research, ...(request.task.kind === 'novelty' ? { mode: 'fetch' } : {}) };
        },
        storedKey
      );
      const { account, journal, options } = await setUp(f, fixture);
      const problem = await catalogProblem(f, 4600);
      assert.equal(await run(['run', String(problem.problemNo)], fixture.context, options), 0, fixture.output());
      const entry = (await journal.latest(account.accountId))!;
      assert.equal(entry.workflow!.plan.contractRevision, 'go-v1.10');
      assert.equal(entry.workflow!.status, 'completed');
      assert.deepEqual([...new Set(kinds)].sort(), ['critique', 'novelty', 'solve', 'solve_preparation'].sort());
      // The screen receipt records the fetch as retrieval evidence on the approved route.
      const screen = f.exchanges.find(
        (exchange: any) => exchange.path.endsWith('/complete') && exchange.body.observation?.profile?.role === 'novelty'
      );
      assert.equal(screen.status, 200);
      assert.equal(screen.body.observation.profile.retrieval.fetchCalls, 1);
      assert.equal(screen.body.observation.profile.effective.thinking, 'disabled');
    },
    { v9: true }
  );
});

function scripted(texts: string[], decisions: TargetDecision[], recoveries: TargetRecoveryChoice[]) {
  const timeline: string[] = [];
  const prompts: TargetPrompts = {
    async text() {
      const next = texts.shift();
      if (next === undefined) throw new PromptCancelled();
      timeline.push('text');
      return next;
    },
    async decision(proposal) {
      const next = decisions.shift();
      if (next === undefined) throw new PromptCancelled();
      timeline.push(`decision:${next}:${proposal.outcome}`);
      return next;
    },
    async recovery(state) {
      const next = recoveries.shift();
      if (next === undefined) throw new PromptCancelled();
      timeline.push(`recovery:${next}:${state}`);
      return next;
    },
  };
  return { prompts, timeline };
}

test('real Fastify/Mongo: archived Anthropic resolver limits preserve terminal and quarantined receipt evidence', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const calls: string[] = [];
      let resolver = 0;
      const fixture = await researchFixture(
        f,
        async (request, research) => {
          calls.push(request.task.kind);
          approvedRoute(request);
          if (request.task.kind !== 'target_resolution') return { research };
          resolver++;
          // These two are deliberately different historical captures, not a live API.
          // The first stops exactly at the provider's output cap, as the provider reports it (not past it).
          // The second shows two searches: the first is cut off before its result, the second reports max_uses.
          let frames = anthropicEvents(request, research, resolver === 1 ? 'max_tokens' : 'max_uses', 0, resolver);
          if (resolver === 1)
            assert.equal(
              frames.find((frame) => frame.type === 'message_delta').usage.output_tokens,
              request.task.profile!.limits.maxOutputTokens
            );
          else {
            const first = frames.findIndex((frame) => frame.content_block?.tool_use_id === 'srvtoolu_fixture_0');
            assert(first >= 0);
            // Drop its result block and renumber the rest, so block indices stay contiguous as a real stream's are.
            const kept = frames.filter((_, index) => index < first || index > first + 1);
            const order = [...new Set(kept.filter((frame) => frame.index !== undefined).map((frame) => frame.index))];
            frames = kept.map((frame) =>
              frame.index === undefined ? frame : { ...frame, index: order.indexOf(frame.index) }
            );
            const index = frames.findIndex((frame) => frame.content_block?.content?.error_code === 'max_uses_exceeded');
            assert(index >= 0);
            frames.splice(index + 1); // unread tail cannot be declared centrally archived
          }
          return streaming(sse(frames));
        },
        storedKey
      );
      const { account, journal, options } = await setUp(f, fixture);
      const description = 'SYNTHETIC: the class D question (Question D) at https://example.invalid/conjectures.';
      // The resolver reaches the provider token cap: a named failure the same command offers to withdraw.
      const first = scripted([description], [], ['withdraw']);
      assert.equal(await run(['target'], fixture.context, { ...options, targetPrompts: first.prompts }), 0);
      assert.match(fixture.output(), /stopped \(reported output-token budget exceeded\)/);
      // go-v1.10 (#54): the completed over-cap response is a definite, settled failure (Restart or Withdraw), no longer
      // an uncertain one (Withdraw only).
      assert.deepEqual(first.timeline, ['text', 'recovery:withdraw:failed']);
      assert.equal((await journal.latest(account.accountId))!.workflow!.selected!.admission, 'withdrawn');
      const terminal = JSON.parse(await fs.readFile(path.join(fixture.calls[0]!.directory, 'outcome.json'), 'utf8'));
      assert.equal(terminal.outcome.responseTerminal, true);
      assert.equal(terminal.outcome.failure, 'output_budget');
      assert(terminal.captures.some(({ name }: { name: string }) => name === 'response-0.sse'));
      // The search tool reports max_uses_exceeded in band: a named tool-limit failure. The stream's unread tail cannot
      // be verified credential-safe, so the raw capture stays quarantined locally (never archived) and the command
      // ends resumable; resume then offers the withdrawal and repeats nothing.
      const second = scripted([description], [], []);
      assert.equal(await run(['target'], fixture.context, { ...options, targetPrompts: second.prompts }), 4);
      assert.match(fixture.output(), /stopped \(tool-call limit reached\)/);
      f.advance(120000);
      const resumed = scripted([], [], ['withdraw']);
      assert.equal(
        await run(['resume'], fixture.context, { ...options, targetPrompts: resumed.prompts }),
        0,
        fixture.output()
      );
      assert.deepEqual(resumed.timeline, ['recovery:withdraw:unknown']);
      assert.equal((await journal.latest(account.accountId))!.workflow!.selected!.admission, 'withdrawn');
      const partial = JSON.parse(await fs.readFile(path.join(fixture.calls[1]!.directory, 'outcome.json'), 'utf8'));
      assert.equal(partial.outcome.responseTerminal, undefined);
      assert.equal(partial.outcome.failure, 'tool_limit');
      // The quarantined capture's search calls are still counted on its receipt. The cut-off one's outcome is unknown,
      // so the failed-search count is unavailable rather than a completed success.
      assert.deepEqual(partial.outcome.observedTools, ['web_search']);
      assert.deepEqual(
        [
          partial.outcome.profile.toolCalls,
          partial.outcome.profile.retrieval.searchCalls,
          partial.outcome.profile.retrieval.failedSearchCalls,
        ],
        [2, 2, null]
      );
      const capture = partial.captures.find(({ name }: { name: string }) => name === 'response-0.pending.sse');
      assert(capture);
      assert.match(
        await fs.readFile(path.join(fixture.calls[1]!.directory, capture.name), 'utf8'),
        /max_uses_exceeded/
      );
      assert.deepEqual(calls, ['target_resolution', 'target_resolution'], 'nothing repeated');
    },
    { v9: true }
  );
});
