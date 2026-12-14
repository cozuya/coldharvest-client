import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { withCoupled } from '../helpers/coupled.mts';
import { researchFixture } from '../helpers/research.mts';
import { ready, exhausted } from '../helpers/resume-fixture.mts';
import { researchGo, ResearchInterrupted } from '../../src/workflow/go.ts';
import { resumeResearch } from '../../src/workflow/resume.ts';
import { withLease } from '../../src/workflow/lease.ts';
import { run } from '../helpers/go-v1-app.mts';
import path from 'node:path';
import { EvidenceStore } from '../../src/persistence/evidence.ts';
import { EvidenceTransfer } from '../../src/workflow/transfer.ts';
import { TaskExecution } from '../../src/workflow/execution.ts';
import { selectTarget } from '../../src/workflow/selection.ts';
import { initialRound } from '../../src/workflow/round.ts';
import { localCapacity } from '../helpers/local-capacity.mts';

import { start, until, type Provider } from '../helpers/lane-recovery.mts';

for (const provider of ['openai', 'anthropic'] as const)
  test(`real Fastify/Mongo: C08 ${provider} review capacity recovers through bare resume`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        let rejected = false;
        const fixture = await researchFixture(f, async (_request, research) => {
          if (research.result.kind === 'solve') {
            research.result.resultKind = 'candidate_proof';
            research.result.claim = 'SYNTHETIC candidate';
            research.result.scope = { coverage: 'full', description: 'SYNTHETIC', assumptions: [] };
          }
          return { research };
        });
        const setup = await ready(f, fixture, true);
        const factory: typeof fixture.factory = (task, root) => {
          const executor = fixture.factory(task, root);
          return {
            ...executor,
            async dispatch(prepared, signal, events, sink) {
              if (task.kind === 'critique' && task.model.provider === provider && !rejected) {
                rejected = true;
                return localCapacity(prepared);
              }
              return executor.dispatch(prepared, signal, events, sink);
            },
          };
        };
        const options = { ...setup.options, executorFactory: factory };
        assert.equal(await run(['go'], fixture.context, options), 4, fixture.output());
        const before = (await setup.journal.latest(setup.account.accountId))!;
        assert.equal(before.workflow!.pauseReason, 'billing_exhausted');
        assert.equal(before.workflow!.results.length, 2);
        assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
        const after = (await setup.journal.latest(setup.account.accountId))!;
        assert.equal(after.invocationId, before.invocationId);
        assert.equal(after.workflow!.status, 'completed');
        assert.equal(fixture.calls.filter((call) => call.request.task.kind === 'solve').length, 2);
        assert.equal(
          fixture.calls.filter(
            (call) => call.request.task.kind === 'critique' && call.request.task.model.provider === provider
          ).length,
          1
        );
        const review = before.workflow!.tasks.find(
          (task) => task.kind === 'critique' && task.model.provider === provider
        )!;
        assert.equal(after.executions.filter((execution) => execution.taskId === review.id).length, 2);
      },
      { v9: true }
    );
  });

test('real Fastify/Mongo: C08 two rejected lanes resume with one readiness probe per required role', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const rejected = new Set<Provider>();
      const checks = new Map<string, number>();
      let resuming = false;
      const fixture = await researchFixture(f, async (_request, research) => {
        if (research.result.kind === 'solve') {
          research.result.resultKind = 'candidate_proof';
          research.result.claim = 'SYNTHETIC candidate';
          research.result.scope = { coverage: 'full', description: 'SYNTHETIC', assumptions: [] };
        }
        return { research };
      });
      const factory: typeof fixture.factory = (task, root) => {
        const executor = fixture.factory(task, root);
        return {
          ...executor,
          async checkProfiles(profiles, signal) {
            if (resuming)
              for (const profile of profiles) {
                assert(['solve', 'critique'].includes(profile.role), 'resume checks only the needed lane role');
                const key = `${profile.model.provider}:${profile.role}`;
                checks.set(key, (checks.get(key) ?? 0) + 1);
              }
            await delay(20, undefined, { signal });
            await executor.checkProfiles!(profiles, signal);
          },
          async dispatch(prepared, signal, events, sink) {
            if (task.kind === 'solve' && !rejected.has(task.model.provider)) {
              rejected.add(task.model.provider);
              return localCapacity(prepared);
            }
            return executor.dispatch(prepared, signal, events, sink);
          },
        };
      };
      const setup = await start(f, fixture, 'openai');
      assert.equal((await researchGo(setup.session, factory, fixture.view, f.signal)).workflow.status, 'paused');
      resuming = true;
      const result = await resumeResearch(
        setup.journal,
        f.service,
        setup.accounts,
        (await setup.accounts.active())!,
        factory,
        fixture.view,
        f.signal,
        50
      );
      assert.equal(result!.workflow.status, 'completed');
      assert.deepEqual([...checks].sort(), [
        ['anthropic:critique', 1],
        ['anthropic:solve', 1],
        ['openai:critique', 1],
        ['openai:solve', 1],
      ]);
      assert.equal(fixture.calls.filter((call) => call.request.task.kind === 'solve').length, 2);
    },
    { v9: true }
  );
});

for (const role of ['solve', 'critique'] as const)
  test(`real Fastify/Mongo: C08 submitted HTTP quota ${role} requires abandonment before continuing`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        let rejected = false;
        const fixture = await researchFixture(f, async (request, research) => {
          if (request.task.kind === role && request.task.model.provider === 'openai' && !rejected) {
            rejected = true;
            return exhausted(429, false);
          }
          if (research.result.kind === 'solve') {
            research.result.resultKind = 'candidate_proof';
            research.result.claim = 'SYNTHETIC candidate';
            research.result.scope = { coverage: 'full', description: 'SYNTHETIC', assumptions: [] };
          }
          return { research };
        });
        const setup = await start(f, fixture, 'anthropic');
        await assert.rejects(researchGo(setup.session, fixture.factory, fixture.view, f.signal), ResearchInterrupted);
        const before = await setup.session.entry();
        const task = before.workflow!.tasks.find((task) => task.kind === role && task.state === 'unknown')!;
        assert(task);
        const receipt = before.operations!.find(
          (operation) => operation.operation === 'failure' && operation.params.taskId === task.id
        )!;
        assert.equal((receipt.body as any).executionStatus, 'unknown');
        assert.equal((receipt.body as any).observation.profile.providerSubmission, 'submitted');
        const count = fixture.calls.length;
        assert.equal(await run(['resume'], fixture.context, setup.options), 4, fixture.output());
        assert.equal(fixture.calls.length, count);
        fixture.view.abandonUnknown = async () => true;
        const result = await resumeResearch(
          setup.journal,
          f.service,
          setup.accounts,
          (await setup.accounts.active())!,
          fixture.factory,
          fixture.view,
          f.signal,
          50
        );
        assert.equal(result!.workflow.status, 'completed');
        assert.equal(fixture.calls.filter((call) => call.request.task.id === task.id).length, 1);
      },
      { v9: true }
    );
  });

test('real Fastify/Mongo: C08 multi-hour parallel lease loss retains both calls without redispatch', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const both = Promise.withResolvers<void>();
      let entered = 0;
      const cancelled = new Set<Provider>();
      const fixture = await researchFixture(f, async (request, research, signal) => {
        if (request.task.kind === 'solve') {
          if (++entered === 2) both.resolve();
          try {
            await delay(120000, undefined, { signal });
          } finally {
            if (signal.aborted) cancelled.add(request.task.model.provider);
          }
        }
        return { research };
      });
      const setup = await start(f, fixture, 'openai');
      const work = withLease(
        setup.session,
        f.signal,
        (signal) => researchGo(setup.session, fixture.factory, fixture.view, signal),
        10
      );
      const stopped = assert.rejects(work);
      await both.promise;
      const began = Date.now();
      // Advance the shared service/client clock only after each renewal. Provider
      // requests stay suspended; this qualifies lease longevity, not live inference.
      for (let renewal = 0; renewal < 241; renewal++) {
        const count = f.exchanges.filter((exchange: any) => exchange.path.endsWith('/heartbeat')).length;
        f.advance(30000);
        await until(
          async () => f.exchanges.filter((exchange: any) => exchange.path.endsWith('/heartbeat')).length > count,
          f.signal
        );
      }
      assert(Date.now() - began > 2 * 60 * 60 * 1000);
      f.loseNext((exchange: any) => exchange.path.endsWith('/heartbeat') && exchange.status === 200);
      await stopped;
      assert.deepEqual([...cancelled].sort(), ['anthropic', 'openai']);
      const before = await setup.session.refresh(f.signal);
      assert.equal(before.status, 'paused');
      assert(before.tasks.filter((task) => task.kind === 'solve').every((task) => task.state === 'unknown'));
      const calls = fixture.calls.length;
      await assert.rejects(
        resumeResearch(
          setup.journal,
          f.service,
          setup.accounts,
          (await setup.accounts.active())!,
          fixture.factory,
          fixture.view,
          f.signal,
          50
        ),
        ResearchInterrupted
      );
      assert.equal(fixture.calls.length, calls);
      assert.equal(
        (await setup.session.entry()).executions.filter((execution) => execution.state === 'unknown').length,
        2
      );
    },
    { v9: true }
  );
});

for (const role of ['solve', 'critique'] as const)
  for (const action of ['no-tty', 'cancel', 'lost-ack'] as const)
    test(`real Fastify/Mongo: C08 unknown ${role} ${action} preserves exact abandonment consent`, {
      timeout: 180000,
    }, async (t) => {
      await withCoupled(
        t,
        async (f) => {
          let failed = false;
          const fixture = await researchFixture(f, async (request, research) => {
            if (request.task.kind === role && request.task.model.provider === 'openai' && !failed) {
              failed = true;
              throw new Error('SYNTHETIC response lost');
            }
            if (research.result.kind === 'solve') {
              research.result.resultKind = 'candidate_proof';
              research.result.claim = 'SYNTHETIC candidate';
              research.result.scope = { coverage: 'full', description: 'SYNTHETIC', assumptions: [] };
            }
            return { research };
          });
          const setup = await start(f, fixture, 'anthropic');
          await assert.rejects(researchGo(setup.session, fixture.factory, fixture.view, f.signal), ResearchInterrupted);
          const original = (await setup.session.entry()).workflow!.tasks.find(
            (task) => task.kind === role && task.state === 'unknown'
          )!;
          assert(original);
          const calls = fixture.calls.length;
          let prompts = 0;
          if (action !== 'no-tty')
            fixture.view.abandonUnknown = async (task) => {
              prompts++;
              assert.equal(task.execution!.executionId, original.execution!.executionId);
              if (action === 'cancel') throw new DOMException('SYNTHETIC declined prompt', 'AbortError');
              return true;
            };
          if (action === 'lost-ack')
            f.loseNext((exchange: any) => exchange.path.endsWith('/abandon') && exchange.status === 200);
          const resume = async () =>
            resumeResearch(
              setup.journal,
              f.service,
              setup.accounts,
              (await setup.accounts.active())!,
              fixture.factory,
              fixture.view,
              f.signal,
              50
            );
          await assert.rejects(resume(), ResearchInterrupted);
          assert.equal(fixture.calls.length, calls);
          assert.equal((await setup.session.refresh(f.signal)).lease, null);
          if (action === 'no-tty') assert.match(fixture.output(), /No abandonment was confirmed/);
          if (action === 'lost-ack') {
            const result = await resume();
            assert.equal(result!.workflow.status, 'completed');
            assert.equal(prompts, 1, 'the saved exact confirmed request replays without asking again');
            const ops = (await setup.session.entry()).operations!.filter(
              (operation) => operation.operation === 'abandon'
            );
            assert.equal(ops.length, 1);
            assert.equal(ops[0]!.state, 'acknowledged');
            const exchanges = f.exchanges.filter((exchange: any) => exchange.path.endsWith('/abandon'));
            assert.equal(exchanges.length, 2);
            assert.deepEqual(exchanges[0].body, exchanges[1].body);
            assert.equal(fixture.calls.filter((call) => call.request.task.id === original.id).length, 1);
            if (role === 'critique')
              assert(
                fixture.calls.some(
                  (call) =>
                    call.request.task.kind === 'critique' &&
                    call.request.task.model.provider === 'openai' &&
                    call.request.task.id !== original.id
                )
              );
          } else {
            assert(!(await setup.session.entry()).operations?.some((operation) => operation.operation === 'abandon'));
            assert.equal((await setup.session.currentTask(original.id, f.signal)).state, 'unknown');
          }
        },
        { v9: true }
      );
    });

// The old process loses its lease while a submitted provider request is still in
// flight. A new process can retain its later receipt, including after confirmed
// abandonment, without relaunching the solve or reviving an abandoned slot.
for (const abandon of [false, true])
  test(`real Fastify/Mongo: C08 late completion ${abandon ? 'after abandonment is evidence-only' : 'settles an unknown slot'}`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const cancel = new AbortController();
        const signal = AbortSignal.any([cancel.signal, f.signal]);
        const fixture = await researchFixture(f, async (request, research, workSignal) => {
          if (request.task.kind === 'solve' && request.task.model.provider === 'openai') {
            entered.resolve();
            await Promise.race([release.promise, delay(120000, undefined, { signal: workSignal })]);
            if (research.result.kind === 'solve') {
              research.result.resultKind = 'candidate_proof';
              research.result.claim = 'SYNTHETIC late candidate';
              research.result.scope = { coverage: 'full', description: 'SYNTHETIC', assumptions: [] };
            }
          }
          return { research };
        });
        const setup = await start(f, fixture, 'anthropic');
        const execution = new TaskExecution(
          new EvidenceTransfer(
            setup.session,
            new EvidenceStore(
              path.join(path.dirname(setup.journal.root), 'evidence'),
              setup.account.accountId,
              setup.session.invocationId
            )
          ),
          fixture.factory
        );
        // Deliberately omit the crashed process's renewal loop, retaining its issued
        // request to model a late provider reply rather than fabricate a new outcome.
        const old = selectTarget(execution, fixture.view, signal, (workspace) =>
          initialRound(execution, workspace, fixture.view, signal)
        );
        const settled = old.catch((error: unknown) => error);
        try {
          await entered.promise;
          await until(
            async () =>
              (await setup.session.refresh(f.signal)).tasks.some(
                (task) => task.kind === 'solve' && task.model.provider === 'anthropic' && task.state === 'returned'
              ),
            f.signal
          );
          f.advance(120000);
          fixture.view.abandonUnknown = async () => abandon;
          const resume = async () =>
            resumeResearch(
              setup.journal,
              f.service,
              setup.accounts,
              (await setup.accounts.active())!,
              fixture.factory,
              fixture.view,
              f.signal,
              50
            );
          if (abandon) assert.equal((await resume())!.workflow.status, 'completed');
          else await assert.rejects(resume(), ResearchInterrupted);
          const before = await setup.session.refresh(f.signal);
          release.resolve();
          await settled;
          const result = await resume();
          assert.equal(result!.workflow.status, 'completed');
          assert.equal(result!.workflow.archive, 'complete');
          assert.equal(fixture.calls.filter((call) => call.request.task.kind === 'solve').length, 2);
          if (abandon) {
            assert.deepEqual(result!.workflow.closure, before.closure);
            assert.equal(result!.workflow.results.length, 1);
            assert.equal(fixture.calls.filter((call) => call.request.task.kind === 'critique').length, 0);
          } else {
            assert.equal(result!.workflow.results.length, 2);
            assert.equal(fixture.calls.filter((call) => call.request.task.kind === 'critique').length, 1);
          }
          const local = (await setup.session.entry()).executions.find((value) => value.provider === 'openai')!;
          assert(
            (await setup.session.entry()).operations!.some(
              (operation) =>
                operation.label === `complete:${local.clientExecutionId}` && operation.state === 'acknowledged'
            ),
            'original late completion was acknowledged'
          );
        } finally {
          cancel.abort();
          release.resolve();
          await settled;
        }
      },
      { v9: true }
    );
  });
