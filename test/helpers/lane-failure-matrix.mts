import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withCoupled } from './coupled.mts';
import { researchFixture } from './research.mts';
import { localCapacity } from './local-capacity.mts';
import { start, until, type Provider } from './lane-recovery.mts';
import { researchGo, ResearchInterrupted } from '../../src/workflow/go.ts';
import { resumeResearch } from '../../src/workflow/resume.ts';
import { withLease } from '../../src/workflow/lease.ts';

export function failureMatrix(defaultProvider: Provider) {
  for (const failing of ['openai', 'anthropic'] as const)
    for (const failure of ['timeout', 'capacity', 'unknown', 'rollback'] as const)
      for (const timing of ['in-flight', 'finished'] as const)
        test(`real Fastify/Mongo: C08 ${defaultProvider} default ${failing} ${failure}, other ${timing}`, {
          timeout: 180000,
        }, async (t) => {
          await withCoupled(
            t,
            async (f) => {
              const healthy: Provider = failing === 'openai' ? 'anthropic' : 'openai';
              const entered = new Set<Provider>();
              const both = Promise.withResolvers<void>();
              let setup: Awaited<ReturnType<typeof start>>;
              let failed = false;
              let healthyAborted = false;
              const fixture = await researchFixture(f, async (request, research, signal) => {
                if (request.task.kind !== 'solve') return { research };
                const provider = request.task.model.provider;
                if (!failed && failure !== 'capacity') {
                  entered.add(provider);
                  if (entered.size === 2) both.resolve();
                  await both.promise;
                }
                if (provider === failing && !failed) {
                  if (timing === 'finished')
                    await until(
                      async () =>
                        (await setup.session.refresh(f.signal)).tasks.some(
                          (task) =>
                            task.kind === 'solve' && task.model.provider === healthy && task.state === 'returned'
                        ),
                      signal
                    );
                  failed = true;
                  if (failure === 'rollback') return { research, mode: 'rollback' };
                  if (failure === 'timeout') throw new DOMException('SYNTHETIC provider deadline', 'TimeoutError');
                  throw new Error('SYNTHETIC lost provider response');
                }
                if (provider === healthy && timing === 'in-flight') {
                  try {
                    await until(
                      async () =>
                        (await setup.session.refresh(f.signal)).tasks.some(
                          (task) =>
                            task.kind === 'solve' &&
                            task.model.provider === failing &&
                            !['ready', 'awaiting_input', 'dispatched'].includes(task.state)
                        ),
                      signal
                    );
                  } finally {
                    healthyAborted ||= signal.aborted;
                  }
                }
                if (research.result.kind === 'solve') {
                  research.result.resultKind = 'candidate_proof';
                  research.result.claim = 'SYNTHETIC surviving candidate';
                  research.result.scope = { coverage: 'full', description: 'SYNTHETIC scope', assumptions: [] };
                }
                return { research };
              });
              const factory: typeof fixture.factory = (task, root) => {
                const executor = fixture.factory(task, root);
                return {
                  ...executor,
                  async dispatch(prepared, signal, events, sink) {
                    if (failure === 'capacity' && task.kind === 'solve' && !failed) {
                      entered.add(task.model.provider);
                      if (entered.size === 2) both.resolve();
                      await both.promise;
                      if (task.model.provider === failing) {
                        if (timing === 'finished')
                          await until(
                            async () =>
                              (await setup.session.refresh(f.signal)).tasks.some(
                                (task) =>
                                  task.kind === 'solve' && task.model.provider === healthy && task.state === 'returned'
                              ),
                            signal
                          );
                        failed = true;
                        return localCapacity(prepared);
                      }
                    }
                    return executor.dispatch(prepared, signal, events, sink);
                  },
                };
              };
              setup = await start(f, fixture, defaultProvider);
              let interrupted: unknown;
              try {
                await withLease(
                  setup.session,
                  f.signal,
                  (signal) => researchGo(setup.session, factory, fixture.view, signal),
                  50
                );
              } catch (error) {
                interrupted = error;
              }
              if (interrupted) assert(interrupted instanceof ResearchInterrupted, String(interrupted));
              const before = await setup.session.refresh(f.signal);
              assert.equal(healthyAborted, false, 'failure never aborts the other provider');
              assert.equal(
                before.tasks.find((task) => task.kind === 'solve' && task.model.provider === healthy)!.state,
                'returned'
              );
              assert.equal(
                fixture.calls.filter(
                  (call) => call.request.task.kind === 'solve' && call.request.task.model.provider === healthy
                ).length,
                1
              );
              assert.equal(before.results.length, 1, 'the healthy result is centrally retained');
              const resume = async () =>
                resumeResearch(
                  setup.journal,
                  f.service,
                  setup.accounts,
                  (await setup.accounts.active())!,
                  factory,
                  fixture.view,
                  f.signal,
                  50
                );
              if (failure === 'rollback') {
                assert.equal(before.status, 'stopped');
                assert.equal(before.pauseReason, 'model_rollback');
                const calls = fixture.calls.length;
                const retained = await resume();
                assert.equal(retained!.workflow.status, 'stopped');
                assert.equal(fixture.calls.length, calls);
              } else {
                if (failure !== 'capacity') {
                  const calls = fixture.calls.length;
                  let prompts = 0;
                  fixture.view.abandonUnknown = async (task) => {
                    prompts++;
                    assert.equal(task.model.provider, failing);
                    assert.equal(task.state, 'unknown');
                    return false;
                  };
                  await assert.rejects(resume(), ResearchInterrupted);
                  assert.equal(prompts, 1);
                  assert.equal(fixture.calls.length, calls, 'declining never repeats unknown work');
                  fixture.view.abandonUnknown = async () => true;
                }
                const result = await resume().catch(async (error) => {
                  const current = await setup.session.refresh(f.signal);
                  assert.fail(
                    `${String(error)}; tasks=${JSON.stringify(current.tasks.map((task) => ({ kind: task.kind, provider: task.model.provider, state: task.state })))}; transcript=${fixture.output()}`
                  );
                });
                assert.equal(result!.workflow.status, 'completed');
                assert.equal(result!.workflow.archive, 'complete');
                assert(result!.workflow.results.every((value) => value.review !== 'pending'));
                const healthyResult = result!.workflow.results.find((value) => value.id === before.results[0]!.id)!;
                assert(healthyResult);
                const review = fixture.calls.find(
                  (call) =>
                    call.request.task.kind === 'critique' &&
                    call.request.task.critiqueTarget?.resultRevisionId === healthyResult.id
                )!;
                assert.equal(review.request.task.model.provider, failing, 'survivor gets an opposite-provider review');
                assert.equal(
                  fixture.calls.filter(
                    (call) => call.request.task.kind === 'solve' && call.request.task.model.provider === failing
                  ).length,
                  1
                );
                const failingTask = before.tasks.find(
                  (task) => task.kind === 'solve' && task.model.provider === failing
                )!;
                assert.equal(
                  (await setup.session.entry()).executions.filter((execution) => execution.taskId === failingTask.id)
                    .length,
                  failure === 'capacity' ? 2 : 1
                );
                assert.equal(
                  fixture.calls.filter(
                    (call) => call.request.task.kind === 'solve' && call.request.task.model.provider === healthy
                  ).length,
                  1
                );
                await fixture.view.handoff(result!);
                assert.match(fixture.output(), /Contributing providers:/);
                if (failure !== 'capacity') {
                  assert.deepEqual(result!.workflow.closure!.abandonedProviders, [failing]);
                  assert.deepEqual(result!.workflow.closure!.contributingProviders, [healthy]);
                }
                const calls = fixture.calls.length;
                await resume();
                assert.equal(fixture.calls.length, calls, 'closed latest is evidence-only');
              }
              const entry = await setup.session.entry();
              assert(entry.uploads.every((upload) => upload.finalized));
            },
            { v9: true }
          );
        });
}
