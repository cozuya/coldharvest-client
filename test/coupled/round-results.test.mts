import { exhausted } from '../helpers/resume-fixture.mts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { withCoupled } from '../helpers/coupled.mts';
import { researchFixture } from '../helpers/research.mts';
import { researchGo, ResearchInterrupted } from '../../src/workflow/go.ts';
import { Accounts, accountFile } from '../../src/persistence/accounts.ts';
import { login } from '../../src/workflow/entry.ts';
import { CONTRIBUTION_VERSION, BYOK_VERSION } from '../../src/workflow/readiness.ts';
import { Journal, journalRoot } from '../../src/persistence/journal.ts';
import { run } from '../helpers/go-v1-app.mts';
import { syncResearch } from '../../src/workflow/sync.ts';
import { QuarantinedEvidenceError } from '../../src/workflow/execution.ts';
import { openaiEvents, anthropicEvents, sse, streaming } from '../fixtures/api-provider.mts';

for (const both of [true, false])
  test(`real Fastify/Mongo: ${both ? 'dual' : 'solo'} independent initial solves precede exact fresh critiques`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const started = await f.start('anthropic', both);
      const fixture = await researchFixture(f, async (request, research) => {
        if (request.task.kind === 'solve') {
          assert(!request.system.includes('SYNTHETIC_RESULT_'));
          assert(!request.user.includes('SYNTHETIC_RESULT_'));
          assert.equal(request.system, 'SYNTHETIC_PRIVATE_SOLVE_PROMPT. Work independently on the supplied target.');
          if (research.result.kind === 'solve') {
            research.result.resultKind = 'candidate_proof';
            research.result.claim = 'SYNTHETIC candidate argument; no mathematical certification.';
            research.result.scope = {
              coverage: 'full',
              description: 'SYNTHETIC full-statement claim.',
              assumptions: [],
            };
          }
        }
        if (request.task.kind === 'critique') {
          const solves = fixture.calls.filter((value) => value.request.task.kind === 'solve');
          assert.equal(solves.length, both ? 2 : 1, 'all enabled providers solve before any critique');
          const workflow = (await started.session.entry()).workflow!;
          assert(
            workflow.tasks
              .filter((value: any) => value.kind === 'solve')
              .every((value: any) => value.state === 'returned')
          );
          const target = workflow.results.find(
            (value: any) => value.id === request.task.critiqueTarget?.resultRevisionId
          )!;
          const solver = solves.find((value) => value.request.task.id === target.taskId)!;
          assert.equal(request.task.model.provider === solver.request.task.model.provider, !both);
          assert.notEqual(request.executionId, solver.request.executionId);
          const input = JSON.parse(request.user);
          assert.equal(input.snapshotId, target.snapshotId);
          assert(
            input.files.some(
              (file: any) =>
                file.path === 'argument.txt' && file.text === `SYNTHETIC_RESULT_${solver.request.task.model.provider}`
            )
          );
          assert(!request.system.includes('SYNTHETIC_PRIVATE_SOLVE_PROMPT'));
          assert(!request.user.includes('SYNTHETIC_PRIVATE_SOLVE_PROMPT'));
          if (research.result.kind === 'critique') {
            research.result.verdict =
              both && request.task.model.provider === 'openai' ? 'blocking_objection' : 'supports';
            research.result.objections =
              research.result.verdict === 'blocking_objection' ? ['SYNTHETIC unresolved induction gap.'] : [];
          }
        }
        return { research };
      });
      fixture.view.continueSearch = async () => {
        throw new Error('Successful unattended initial round needs no confirmation.');
      };
      const result = await researchGo(started.session, fixture.factory, fixture.view, f.signal);
      await fixture.view.handoff(result);
      assert.equal(result.workflow.status, 'completed');
      assert.equal(result.workflow.results.length, both ? 2 : 1);
      assert(result.workflow.results.every((value) => value.review !== 'pending'));
      assert.equal(
        result.workflow.results.some((value) => value.review === 'blocking_objection'),
        both
      );
      assert.equal(fixture.calls.filter((value) => value.request.task.kind === 'critique').length, both ? 2 : 1);
      assert.equal(new Set(fixture.calls.map((value) => value.directory)).size, fixture.calls.length);
      assert.equal(new Set(fixture.calls.map((value) => value.request.executionId)).size, fixture.calls.length);
      assert(!fixture.output().includes('SYNTHETIC_PRIVATE_SOLVE_PROMPT'));
      assert.match(fixture.output(), /Initial round completed/);
      assert.match(fixture.output(), /not a proof certification/);
      for (const receipt of result.workflow.results) {
        const file = `${result.workspace}/research/${receipt.taskId}/snapshots/${receipt.snapshotId}/argument.txt`;
        assert.match(await fs.readFile(file, 'utf8'), /^SYNTHETIC_RESULT_/);
      }
    });
  });

test('real Fastify/Mongo: unattended go command retains partial and no-candidate work without claiming success', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const fixture = await researchFixture(f, async (request, research) => {
      if (research.result.kind === 'solve' && request.task.model.provider === 'openai') {
        research.result.resultKind = 'partial_progress';
        research.result.claim = 'SYNTHETIC bounded lemma only.';
        research.result.scope = { coverage: 'partial', description: 'SYNTHETIC subcase.', assumptions: [] };
      }
      return { research };
    });
    const accounts = new Accounts(accountFile(fixture.context.env));
    const account = await login(accounts, f.service, fixture.context.version, f.signal);
    await accounts.setup(
      account,
      { modes: { openai: 'api_key', anthropic: 'api_key' }, defaultProvider: 'anthropic' },
      { openai: 'sk-SYNTHETIC-ROUND-abcdef012345', anthropic: 'sk-SYNTHETIC-ROUND-abcdef012345' },
      { contribution: CONTRIBUTION_VERSION, byok: BYOK_VERSION }
    );
    assert.equal(
      await run(
        ['go', `${f.scratch}/actual-command-results/`],
        { ...fixture.context, invocationCwd: null },
        {
          accounts,
          httpClient: f.http,
          executorFactory: fixture.factory,
          signal: f.signal,
        }
      ),
      0,
      fixture.output()
    );
    const journal = await new Journal(journalRoot(fixture.context.env)).load(account.accountId);
    const entry = journal.invocations.find((value) => value.invocationId === journal.latest)!;
    assert.equal(entry.workflow!.status, 'completed');
    assert.deepEqual(entry.workflow!.results.map((value) => value.kind).sort(), ['no_candidate', 'partial_progress']);
    assert.equal(fixture.calls.filter((value) => value.request.task.kind === 'solve').length, 2);
    assert.equal(fixture.calls.filter((value) => value.request.task.kind === 'critique').length, 0);
    assert.equal(entry.workspace!.path, `${f.scratch}/actual-command-results`);
    for (const result of entry.workflow!.results)
      assert.match(
        await fs.readFile(
          `${entry.workspace!.path}/research/${result.taskId}/snapshots/${result.snapshotId}/argument.txt`,
          'utf8'
        ),
        /^SYNTHETIC_RESULT_/
      );
    assert.match(fixture.output(), /partial progress/);
    assert.match(fixture.output(), /no candidate/);
    assert(!fixture.output().includes('SYNTHETIC_PRIVATE_SOLVE_PROMPT'));
    const privateUploads = f.exchanges.filter((value: any) => value.body?.purpose === 'private_input');
    assert(privateUploads.length > 0);
    assert(!f.exchanges.some((value: any) => JSON.stringify(value.body).includes('sk-SYNTHETIC')));
  });
});

test('real Fastify/Mongo: capacity guidance names resume and sync remains transfer-only', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const fixture = await researchFixture(f, async (request, research) =>
      request.task.kind === 'solve' ? exhausted(402) : { research }
    );
    const accounts = new Accounts(accountFile(fixture.context.env));
    const account = await login(accounts, f.service, fixture.context.version, f.signal);
    await accounts.setup(
      account,
      { modes: { openai: 'disabled', anthropic: 'api_key' }, defaultProvider: 'anthropic' },
      { openai: null, anthropic: 'sk-SYNTHETIC-ROUND-abcdef012345' },
      { contribution: CONTRIBUTION_VERSION, byok: BYOK_VERSION }
    );
    const options = { accounts, httpClient: f.http, executorFactory: fixture.factory, signal: f.signal };
    assert.equal(await run(['go'], fixture.context, options), 4, fixture.output());
    assert.match(fixture.output(), /Run ch resume when you have capacity or funds/);
    const calls = fixture.calls.length;
    assert.equal(await run(['sync'], fixture.context, options), 0, fixture.output());
    assert.equal(fixture.calls.length, calls);
    assert.match(fixture.output(), /Research synchronization finished/);
  });
});

for (const failure of ['second-solve-billing', 'review-billing', 'rollback', 'lost-completion'] as const)
  test(`real Fastify/Mongo: ${failure} retains completed work without another solve`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const started = await f.start('anthropic', true);
      let solves = 0;
      const fixture = await researchFixture(f, async (request, research) => {
        if (request.task.kind === 'solve') {
          solves++;
          if (failure === 'second-solve-billing' && solves === 2) return exhausted(402);
          if (research.result.kind === 'solve') {
            research.result.resultKind = 'candidate_proof';
            research.result.claim = 'SYNTHETIC candidate.';
            research.result.scope = { coverage: 'full', description: 'SYNTHETIC full claim.', assumptions: [] };
          }
          if (failure === 'rollback') {
            const frames =
              request.task.model.provider === 'openai'
                ? openaiEvents(request, research, 'rollback')
                : anthropicEvents(request, research, 'rollback');
            return streaming(sse(frames.slice(0, 1)));
          }
          if (failure === 'lost-completion')
            f.loseNext((value: any) => value.path === `/v1/tasks/${request.task.id}/complete` && value.status === 200);
        }
        if (request.task.kind === 'critique' && failure === 'review-billing') return exhausted(402);
        return { research };
      });
      if (failure === 'lost-completion' || failure === 'rollback')
        await assert.rejects(researchGo(started.session, fixture.factory, fixture.view, f.signal), (error) => {
          assert(error instanceof ResearchInterrupted);
          // Rollback stops midstream before more tools/output. A truncated SSE frame is
          // deliberately quarantined, rather than falsely declared centrally archived.
          if (failure === 'rollback') assert(error.cause instanceof QuarantinedEvidenceError);
          return true;
        });
      else {
        const result = await researchGo(started.session, fixture.factory, fixture.view, f.signal);
        assert.equal(result.workflow.status, 'paused');
        assert.equal(result.workflow.pauseReason, 'billing_exhausted');
      }
      const before = fixture.calls.length;
      const synced = await syncResearch(
        started.session.journal,
        f.service,
        started.session.accountId,
        started.session.receipt,
        f.signal
      );
      assert.equal(fixture.calls.length, before);
      assert.equal(synced.state, 'synced');
      const workflow = await started.session.refresh(f.signal);
      assert.equal(workflow.status, failure === 'rollback' ? 'stopped' : 'paused');
      if (failure === 'rollback') assert.equal(workflow.pauseReason, 'model_rollback');
      assert.equal(workflow.results.length, failure === 'rollback' ? 0 : failure === 'review-billing' ? 2 : 1);
      assert(workflow.results.every((value: any) => value.review === 'pending'));
      assert.equal(solves, failure === 'review-billing' || failure === 'second-solve-billing' ? 2 : 1);
      for (const result of workflow.results) {
        const workspace = (await started.session.entry()).workspace!.path;
        assert.match(
          await fs.readFile(
            `${workspace}/research/${result.taskId}/snapshots/${result.snapshotId}/argument.txt`,
            'utf8'
          ),
          /^SYNTHETIC_RESULT_/
        );
      }
      if (failure === 'rollback') {
        const local = (await started.session.entry()).executions.find(
          (value: any) => value.taskId === fixture.calls.at(-1)!.request.task.id
        )!;
        assert(local.outputFile);
        assert(local.quarantinedCapture);
        assert((await fs.readFile(`${fixture.calls.at(-1)!.directory}/response-0.pending.sse`)).length > 0);
        assert(
          synced.state === 'synced' && synced.failures.some(({ error }) => error instanceof QuarantinedEvidenceError)
        );
        assert.match(fixture.output(), /model rollback/);
        assert.match(fixture.output(), /different or unconfirmed/);
      }
    });
  });
