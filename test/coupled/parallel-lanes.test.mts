import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { withCoupled } from '../helpers/coupled.mts';
import { researchFixture } from '../helpers/research.mts';
import { researchGo, ResearchInterrupted } from '../../src/workflow/go.ts';
import { withLease } from '../../src/workflow/lease.ts';
import { ProviderError } from '../../src/providers/types.ts';
import { Journal } from '../../src/persistence/journal.ts';
import { ResearchSession } from '../../src/workflow/session.ts';
import { EvidenceTransfer } from '../../src/workflow/transfer.ts';
import { TaskExecution } from '../../src/workflow/execution.ts';
// A takeover advertises the retained plan's own revision (negotiation is exact).
import { clientCapabilities, planClientRevision } from '../../src/service/profiles.ts';

for (const provider of ['openai', 'anthropic'] as const)
  for (const both of [false, true])
    test(`real Fastify/Mongo: go-v1.10 ${provider} default ${both ? 'parallel' : 'solo'} lanes preserve ACKs and fresh reviews`, {
      timeout: 180000,
    }, async (t) => {
      await withCoupled(
        t,
        async (f) => {
          const { session } = await f.start(provider, both);
          const entered = new Set<string>();
          const active = new Set<string>();
          const release = Promise.withResolvers<void>();
          const reviews = new Set<string>();
          const releaseReviews = Promise.withResolvers<void>();
          const order: string[] = [];
          const fixture = await researchFixture(f, async (request, research) => {
            const lane = request.task.model.provider;
            assert(!active.has(lane), 'at most one provider request in each lane');
            active.add(lane);
            order.push(`start:${request.task.kind}:${lane}`);
            try {
              if (request.task.kind === 'solve') {
                entered.add(lane);
                if (entered.size === (both ? 2 : 1)) release.resolve();
                await release.promise;
                // Both calls must enter before either can return: sequential scheduling deadlocks.
                assert.equal(entered.size, both ? 2 : 1);
                if (lane === provider) await delay(200, undefined, { signal: f.signal });
                if (research.result.kind === 'solve') {
                  research.result.resultKind = 'candidate_proof';
                  research.result.claim = 'SYNTHETIC candidate requiring review.';
                  research.result.scope = { coverage: 'full', description: 'SYNTHETIC claim.', assumptions: [] };
                }
                assert(!request.system.includes('SYNTHETIC_RESULT_'));
                assert(!request.user.includes('SYNTHETIC_RESULT_'));
              }
              if (request.task.kind === 'critique') {
                reviews.add(lane);
                if (reviews.size === (both ? 2 : 1)) releaseReviews.resolve();
                await releaseReviews.promise;
                const workflow = (await session.entry()).workflow!;
                const target = workflow.results.find(
                  (r: any) => r.id === request.task.critiqueTarget!.resultRevisionId
                )!;
                const solver = workflow.tasks.find((task: any) => task.id === target.taskId)!;
                assert.equal(solver.model.provider === lane, !both);
                assert.equal(solver.state, 'returned');
                const input = JSON.parse(request.user);
                assert(input.evidence.some((item: any) => item.text === `SYNTHETIC_RESULT_${solver.model.provider}`));
                assert(!request.user.includes('SYNTHETIC_PRIVATE_SOLVE_PROMPT'));
                await delay(100, undefined, { signal: f.signal });
              }
              return { research };
            } finally {
              active.delete(lane);
              order.push(`end:${request.task.kind}:${lane}`);
            }
          });
          const result = await withLease(
            session,
            f.signal,
            (signal) => researchGo(session, fixture.factory, fixture.view, signal),
            100
          );
          assert.equal(result.workflow.status, 'completed');
          assert.equal(result.workflow.results.length, both ? 2 : 1);
          assert(result.workflow.results.every((r: any) => r.review !== 'pending'));
          assert.equal(fixture.calls.length, both ? 7 : 5);
          assert.equal(new Set(fixture.calls.map((call) => call.request.executionId)).size, fixture.calls.length);
          assert(f.exchanges.some((x: any) => x.path.endsWith('/heartbeat')));
          const entry = await session.entry();
          assert(
            entry.executions.every((value: any) => value.inputs?.every((input: any) => input.receipt && input.started))
          );
          assert(entry.uploads.every((upload: any) => upload.finalized));
          for (const call of fixture.calls) {
            const id = call.request.executionId;
            const input = f.exchanges.findIndex(
              (x: any) =>
                x.path === `/v1/tasks/${call.request.task.id}/inputs` &&
                x.body?.artifact?.sha256 === call.inputSha256 &&
                x.status === 200
            );
            const dispatch = f.exchanges.findIndex(
              (x: any) => x.path.endsWith('/dispatch') && x.body?.clientExecutionId === id && x.status === 200
            );
            assert(input >= 0 && dispatch > input, `${id}: exact input acknowledged before dispatch`);
          }
          if (both) {
            const firstEnd = order.findIndex((s) => s.startsWith('end:solve:'));
            assert(order.indexOf('start:solve:openai') < firstEnd);
            assert(order.indexOf('start:solve:anthropic') < firstEnd);
            const firstReviewEnd = order.findIndex((s) => s.startsWith('end:critique:'));
            assert(order.indexOf('start:critique:openai') < firstReviewEnd);
            assert(order.indexOf('start:critique:anthropic') < firstReviewEnd);
            assert.match(fixture.output(), /OpenAI: initial solve/);
            assert.match(fixture.output(), /Anthropic: initial solve/);
          }
        },
        { v9: true }
      );
    });

for (const boundary of ['cancel', 'lost-heartbeat'] as const)
  for (const called of [false, true])
    test(`real Fastify/Mongo: ${boundary} stops both ${called ? 'submitted' : 'uncalled'} lanes before recovery`, {
      timeout: 180000,
    }, async (t) => {
      await withCoupled(
        t,
        async (f) => {
          const { session } = await f.start('openai', true);
          const cancel = new AbortController();
          const both = Promise.withResolvers<void>();
          let entered = 0;
          const stopped: string[] = [];
          const hold = async (provider: string, signal: AbortSignal) => {
            entered++;
            if (entered === 2) both.resolve();
            try {
              await delay(60000, undefined, { signal });
            } catch {
              stopped.push(provider);
              signal.throwIfAborted();
            }
          };
          const fixture = await researchFixture(f, async (request, research, signal) => {
            if (called && request.task.kind === 'solve') await hold(request.task.model.provider, signal);
            return { research };
          });
          const factory: typeof fixture.factory = (task, root) => {
            const executor = fixture.factory(task, root);
            return {
              ...executor,
              async dispatch(prepared, signal, events, sink) {
                if (task.kind === 'solve' && !called) {
                  try {
                    await hold(task.model.provider, signal);
                  } catch {
                    /* Adapter records the uncalled cancellation. */
                  }
                }
                return executor.dispatch(prepared, signal, events, sink);
              },
            };
          };
          const work = withLease(
            session,
            AbortSignal.any([f.signal, cancel.signal]),
            (signal) => researchGo(session, factory, fixture.view, signal),
            100
          );
          const failed = assert.rejects(
            work,
            (error) =>
              error instanceof ResearchInterrupted ||
              (boundary === 'lost-heartbeat' &&
                error instanceof Error &&
                error.message === 'Synthetic lost response after server commit.')
          );
          await both.promise;
          if (boundary === 'cancel') cancel.abort();
          else f.loseNext((x: any) => x.path.endsWith('/heartbeat') && x.status === 200);
          await failed;
          assert.deepEqual(stopped.sort(), ['anthropic', 'openai']);
          assert.equal(fixture.calls.filter((call) => call.request.task.kind === 'solve').length, called ? 2 : 0);
          const entry = await session.entry();
          const ids = entry.workflow!.tasks.filter((task: any) => task.kind === 'solve').map((task: any) => task.id);
          const solves = entry.executions.filter((e: any) => ids.includes(e.taskId));
          assert.equal(solves.length, 2);
          assert(solves.every((e: any) => e.state === (called ? 'unknown' : 'rejected_before_execution')));
          {
            for (const solve of solves) {
              const file = path.join(
                path.dirname(session.journal.root),
                'evidence',
                session.accountId,
                entry.invocationId,
                'executions',
                solve.clientExecutionId,
                'outcome.json'
              );
              const { outcome } = JSON.parse(await fs.readFile(file, 'utf8'));
              // A call that reached the provider was submitted, though its response never came.
              assert.equal(outcome.profile.providerSubmission, called ? 'submitted' : 'not_submitted');
              assert.deepEqual(
                [outcome.identity.effectiveModel, outcome.identity.effectiveEffort, outcome.identity.requestId],
                [null, null, null]
              );
            }
          }
          assert.equal(entry.workflow!.status, 'paused');
        },
        { v9: true }
      );
    });

// Simulate the abrupt process boundary after both server dispatches and the local
// started writes, or after submitted requests lose both responses. Rebuild journal/session/executor
// objects as a new process would; no caught exception runs the normal stop recovery.
for (const called of [false, true])
  test(`real Fastify/Mongo: restart reconciles two ${called ? 'submitted' : 'uncalled'} lanes independently without duplicate provider work`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const { session, transfer } = await f.start('anthropic', true);
        let entered = 0;
        const providerBoth = Promise.withResolvers<void>();
        const fixture = await researchFixture(f, async (request, research) => {
          if (called && request.task.kind === 'solve') {
            if (++entered === 2) providerBoth.resolve();
            await providerBoth.promise;
            throw new Error('SYNTHETIC connection lost after both submissions');
          }
          return { research };
        });
        const prepared: any[] = [];
        const both = Promise.withResolvers<void>();
        const crash = new Error('SYNTHETIC process stopped at adapter boundary');
        const factory: typeof fixture.factory = (task, root) => {
          const executor = fixture.factory(task, root);
          return {
            ...executor,
            async dispatch(value, signal, events, sink) {
              if (task.kind !== 'solve') return executor.dispatch(value, signal, events, sink);
              prepared.push(value);
              if (prepared.length === 2) both.resolve();
              await both.promise;
              if (called) await executor.dispatch(value, signal, events, sink);
              throw crash;
            },
          };
        };
        // Enter the actual scheduler without researchGo's graceful-stop wrapper.
        const { selectTarget } = await import('../../src/workflow/selection.ts');
        const { initialRound, LaneFailures } = await import('../../src/workflow/round.ts');
        await assert.rejects(
          selectTarget(new TaskExecution(transfer, factory), fixture.view, f.signal, (workspace) =>
            initialRound(new TaskExecution(transfer, factory), workspace, fixture.view, f.signal)
          ),
          (e: any) =>
            e instanceof LaneFailures &&
            e.failures.length === 2 &&
            e.failures.every((failure) => failure.error === crash)
        );
        assert.equal(prepared.length, 2);
        const original = await session.entry();
        assert.equal(original.executions.filter((e: any) => e.state === 'started').length, 2);
        f.advance(120000);
        const workerId = randomUUID();
        await f.service.call(
          'resume',
          { workflowId: original.workflow!.id },
          {
            ...f.mutation(),
            workflowRevision: original.workflow!.revision,
            workerId,
            client: clientCapabilities('synthetic-parallel-restart', planClientRevision(original.workflow!.plan)),
          },
          session.receipt,
          f.signal
        );
        const recovered = new ResearchSession(
          new Journal(session.journal.root),
          f.service,
          session.accountId,
          session.receipt,
          session.invocationId,
          workerId
        );
        const execution = new TaskExecution(new EvidenceTransfer(recovered, transfer.store), fixture.factory);
        await execution.reconcile(f.signal);
        const sync = await execution.sync(f.signal);
        if (called) assert.deepEqual(sync.failures, []);
        else {
          assert.equal(sync.failures.length, 2);
          assert(
            sync.failures.every((failure) => failure.error instanceof ProviderError && failure.error.kind === 'unknown')
          );
          assert.deepEqual(
            new Set(sync.failures.map((failure) => failure.executionId)),
            new Set(prepared.map((value) => value.request.executionId))
          );
        }
        const after = await recovered.entry();
        for (const value of prepared) {
          const local = after.executions.find((e: any) => e.clientExecutionId === value.request.executionId)!;
          assert.equal(local.state, called ? 'unknown' : 'started');
          if (called)
            assert(
              after.operations!.some(
                (operation) =>
                  operation.label === `failure:${local.clientExecutionId}` && operation.state === 'acknowledged'
              )
            );
        }
        assert.equal(fixture.calls.length, called ? 5 : 3);
        const count = f.exchanges.filter((x: any) => x.path.endsWith('/dispatch')).length;
        await execution.reconcile(f.signal);
        await execution.sync(f.signal);
        assert.equal(f.exchanges.filter((x: any) => x.path.endsWith('/dispatch')).length, count);
        assert.equal(fixture.calls.length, called ? 5 : 3);
      },
      { v9: true }
    );
  });

for (const failedProvider of ['openai', 'anthropic'] as const)
  test(`real Fastify/Mongo: idle unknown ${failedProvider} lane releases its lease after the survivor finishes`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const { session } = await f.start('openai', true);
        const both = Promise.withResolvers<void>();
        let entered = 0;
        let survivorFinished = false;
        const fixture = await researchFixture(f, async (request, research, signal) => {
          if (request.task.kind === 'solve') {
            if (++entered === 2) both.resolve();
            await both.promise;
            if (request.task.model.provider === failedProvider) throw new Error('SYNTHETIC unknown provider transport');
            // The opposite provider continues while the failure receipt is retained.
            while (!f.exchanges.some((x: any) => x.path.endsWith('/failure') && x.status === 200))
              await delay(20, undefined, { signal });
            assert(!signal.aborted);
            survivorFinished = true;
          }
          return { research };
        });
        await assert.rejects(researchGo(session, fixture.factory, fixture.view, f.signal), ResearchInterrupted);
        assert(survivorFinished);
        const workflow = await session.refresh(f.signal);
        assert.equal(workflow.status, 'paused');
        assert.equal(workflow.lease, null);
        assert.equal(workflow.results.length, 1);
        const unknown = workflow.tasks.find(
          (task: any) => task.model.provider === failedProvider && task.kind === 'solve'
        )!;
        assert.equal(unknown.state, 'unknown');
        assert.equal(fixture.calls.filter((call) => call.request.task.kind === 'solve').length, 2);
        // The next process can immediately take over; it does not wait for lease expiry.
        const resumed = await f.service.call(
          'resume',
          { workflowId: workflow.id },
          {
            ...f.mutation(),
            workflowRevision: workflow.revision,
            workerId: randomUUID(),
            client: clientCapabilities('synthetic-idle-resume', planClientRevision(workflow.plan)),
          },
          session.receipt,
          f.signal
        );
        assert.equal(resumed.workflow.tasks.find((task: any) => task.id === unknown.id)!.state, 'unknown');
        assert.equal(fixture.calls.filter((call) => call.request.task.kind === 'solve').length, 2);
      },
      { v9: true }
    );
  });
