import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withCoupled } from '../helpers/coupled.mts';
import { researchFixture } from '../helpers/research.mts';
import { start } from '../helpers/lane-recovery.mts';
import { EvidenceStore } from '../../src/persistence/evidence.ts';
import { JournalError } from '../../src/persistence/journal.ts';
import { ProviderError } from '../../src/providers/types.ts';
import { MissingEvidenceError } from '../../src/workflow/execution.ts';
import { researchGo, ResearchInterrupted } from '../../src/workflow/go.ts';
import { resumeResearch } from '../../src/workflow/resume.ts';
import { withLease } from '../../src/workflow/lease.ts';

for (const [role, damage] of [
  ['solve', 'missing-prepared'],
  ['solve', 'corrupt-outcome'],
  ['critique', 'missing-directory'],
  ['critique', 'corrupt-prepared'],
  ['solve', 'malformed-prepared'],
  ['critique', 'malformed-prepared'],
] as const)
  test(`real Fastify/Mongo: C08 unknown ${role} ${damage} can be abandoned without repeating work`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        let damaged = false;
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
            async dispatch(prepared, signal, events, sink) {
              const outcome = await executor.dispatch(prepared, signal, events, sink);
              if (!damaged && task.kind === role && task.model.provider === 'openai') {
                damaged = true;
                if (damage === 'missing-directory') await fs.rm(prepared.directory, { recursive: true });
                else if (damage === 'missing-prepared') await fs.unlink(path.join(prepared.directory, 'prepared.json'));
                else
                  await fs.writeFile(
                    path.join(prepared.directory, damage === 'corrupt-outcome' ? 'outcome.json' : 'prepared.json'),
                    damage === 'malformed-prepared' ? '{}' : '{'
                  );
                throw new ProviderError('unknown');
              }
              return outcome;
            },
          };
        };
        const setup = await start(f, fixture, 'anthropic');
        await assert.rejects(researchGo(setup.session, factory, fixture.view, f.signal), ResearchInterrupted);
        const before = (await setup.session.entry()).workflow!;
        const unknown = before.tasks.find(
          (task) => task.kind === role && task.model.provider === 'openai' && task.state === 'unknown'
        )!;
        assert(unknown);
        let confirmed = 0;
        fixture.view.abandonUnknown = async (task) => {
          confirmed++;
          assert.equal(task.execution!.executionId, unknown.execution!.executionId);
          assert.equal(task.execution!.dispatchId, unknown.execution!.dispatchId);
          return true;
        };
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
        assert.equal(confirmed, 1);
        assert.equal(result!.workflow.status, 'completed');
        assert(result!.recoveryIssues!.some((issue) => issue.error instanceof MissingEvidenceError));
        assert.equal(fixture.calls.filter((call) => call.request.task.id === unknown.id).length, 1);
        assert.equal(fixture.calls.filter((call) => call.request.task.kind === 'solve').length, 2);
      },
      { v9: true }
    );
  });

for (const failing of ['openai', 'anthropic'] as const)
  test(`real Fastify/Mongo: C08 ${failing} evidence fault leaves the healthy provider running`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const healthyEntered = Promise.withResolvers<void>();
        const fault = Promise.withResolvers<void>();
        let injected = false;
        let aborted = false;
        const put = EvidenceStore.prototype.put;
        t.mock.method(EvidenceStore.prototype, 'put', async function (this: EvidenceStore, bytes: Uint8Array) {
          if (!injected && Buffer.from(bytes).includes(Buffer.from(`SYNTHETIC_RESULT_${failing}`))) {
            injected = true;
            await healthyEntered.promise;
            fault.resolve();
            throw new JournalError('corrupt');
          }
          return put.call(this, bytes);
        });
        const fixture = await researchFixture(f, async (request, research, signal) => {
          if (request.task.kind === 'solve' && request.task.model.provider !== failing) {
            healthyEntered.resolve();
            await fault.promise;
            try {
              await delay(100, undefined, { signal });
            } finally {
              aborted = signal.aborted;
            }
          }
          return { research };
        });
        const setup = await start(f, fixture, 'anthropic');
        await assert.rejects(researchGo(setup.session, fixture.factory, fixture.view, f.signal), ResearchInterrupted);
        assert(injected);
        assert.equal(aborted, false);
        const current = await setup.session.refresh(f.signal);
        assert.equal(
          current.tasks.find((task) => task.kind === 'solve' && task.model.provider !== failing)!.state,
          'returned'
        );
        assert.equal(fixture.calls.filter((call) => call.request.task.kind === 'solve').length, 2);
      },
      { v9: true }
    );
  });

test('real Fastify/Mongo: C08 heartbeat loss retains an earlier lane failure diagnostic', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const entered = Promise.withResolvers<void>();
      const failed = Promise.withResolvers<void>();
      const original = new ProviderError('unsupported_capability', 'SYNTHETIC missing control');
      const fixture = await researchFixture(f, async (request, research, signal) => {
        if (request.task.kind === 'solve') {
          entered.resolve();
          await delay(120000, undefined, { signal });
        }
        return { research };
      });
      const factory: typeof fixture.factory = (task, root) => {
        const executor = fixture.factory(task, root);
        return {
          ...executor,
          async dispatch(prepared, signal, events, sink) {
            if (task.kind === 'solve' && task.model.provider === 'openai') {
              await entered.promise;
              throw original;
            }
            return executor.dispatch(prepared, signal, events, sink);
          },
        };
      };
      const notice = fixture.view.laneInterrupted.bind(fixture.view);
      fixture.view.laneInterrupted = async (task) => {
        await notice(task);
        failed.resolve();
      };
      const setup = await start(f, fixture, 'anthropic');
      const work = withLease(
        setup.session,
        f.signal,
        (signal) => researchGo(setup.session, factory, fixture.view, signal),
        50
      );
      const stopped = assert.rejects(
        work,
        (error: unknown) =>
          error instanceof ResearchInterrupted &&
          error.failures.some((failure) => failure.error === original) &&
          error.cause instanceof Error &&
          error.cause.message === 'Synthetic lost response after server commit.'
      );
      await failed.promise;
      f.loseNext((exchange: any) => exchange.path.endsWith('/heartbeat') && exchange.status === 200);
      await stopped;
    },
    { v9: true }
  );
});

test('real Fastify/Mongo: C08 repeated unknown diagnostics identify one execution issue', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const fixture = await researchFixture(f);
      let unknownId = '';
      const factory: typeof fixture.factory = (task, root) => {
        const executor = fixture.factory(task, root);
        return {
          ...executor,
          async dispatch(prepared, signal, events, sink) {
            if (task.kind === 'solve' && task.model.provider === 'openai') {
              unknownId = prepared.request.executionId;
              throw new ProviderError('unknown');
            }
            return executor.dispatch(prepared, signal, events, sink);
          },
        };
      };
      const setup = await start(f, fixture, 'anthropic');
      await assert.rejects(researchGo(setup.session, factory, fixture.view, f.signal), (error: unknown) => {
        assert(error instanceof ResearchInterrupted);
        assert(unknownId);
        assert.equal(
          error.failures.filter(
            (failure) =>
              failure.executionId === unknownId &&
              failure.error instanceof ProviderError &&
              failure.error.kind === 'unknown'
          ).length,
          1
        );
        return true;
      });
    },
    { v9: true }
  );
});
