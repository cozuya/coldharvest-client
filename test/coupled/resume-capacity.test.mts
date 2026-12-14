import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withCoupled } from '../helpers/coupled.mts';
import { researchFixture } from '../helpers/research.mts';
import { run } from '../helpers/go-v1-app.mts';
import { ready, exhausted } from '../helpers/resume-fixture.mts';

for (const role of ['scout', 'novelty', 'solve_preparation', 'solve', 'critique'] as const)
  test(`real Fastify/Mongo: resume after ${role} capacity rejection preserves authorization`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      let rejected = false;
      const fixture = await researchFixture(f, async (request, research) => {
        if (role === 'critique' && research.result.kind === 'solve') {
          research.result.resultKind = 'candidate_proof';
          research.result.claim = 'SYNTHETIC candidate';
          research.result.scope = { coverage: 'full', description: 'SYNTHETIC full statement', assumptions: [] };
        }
        if (request.task.kind === role && !rejected) {
          rejected = true;
          return exhausted();
        }
        return { research };
      });
      const { account, journal, options } = await ready(f, fixture);
      assert.equal(await run(['go'], fixture.context, options), 4, fixture.output());
      assert.match(fixture.output(), /Run ch resume when you have capacity or funds/);
      const before = (await journal.latest(account.accountId))!;
      assert.equal(before.workflow!.pauseReason, 'billing_exhausted');
      const outputBoundary = fixture.output().length;
      assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
      if (role === 'critique') {
        assert.match(fixture.output().slice(outputBoundary), /Continuing required critiques/);
        assert(!fixture.output().slice(outputBoundary).includes('Starting the initial solve'));
      }
      const after = (await journal.latest(account.accountId))!;
      assert.equal(after.invocationId, before.invocationId);
      assert.equal(after.workflow!.id, before.workflow!.id);
      assert.equal(after.workflow!.cycles.allowed, before.workflow!.cycles.allowed);
      assert.equal(after.workflow!.status, 'completed');
      assert.equal(fixture.calls.filter((value) => value.request.task.kind === role).length, 2);
      assert.equal(
        fixture.calls.filter((value) => value.request.task.kind === 'solve').length,
        role === 'solve' ? 2 : 1
      );
      if (role === 'solve' || role === 'critique') {
        const calls = fixture.calls.filter((value) => value.request.task.kind === role);
        assert.equal(calls[0]!.request.task.id, calls[1]!.request.task.id);
        assert.notEqual(calls[0]!.request.executionId, calls[1]!.request.executionId);
        assert.equal(calls[0]!.input, calls[1]!.input);
      }
      const count = fixture.calls.length;
      assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
      assert.equal(fixture.calls.length, count, 'completed latest is sync-only');
    });
  });
for (const role of ['scout', 'novelty', 'solve_preparation', 'solve', 'critique'] as const)
  test(`real Fastify/Mongo: interruption during ${role} preserves unknown dispatch without repeating it`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const cancel = new AbortController();
      const fixture = await researchFixture(f, async (request, research) => {
        if (role === 'critique' && research.result.kind === 'solve') {
          research.result.resultKind = 'candidate_proof';
          research.result.claim = 'SYNTHETIC candidate';
          research.result.scope = { coverage: 'full', description: 'SYNTHETIC statement', assumptions: [] };
        }
        if (request.task.kind === role) {
          cancel.abort();
          throw new DOMException('SYNTHETIC cancellation', 'AbortError');
        }
        return { research };
      });
      const { account, journal, options } = await ready(f, fixture);
      assert.equal(
        await run(['go'], fixture.context, { ...options, signal: AbortSignal.any([f.signal, cancel.signal]) }),
        130,
        fixture.output()
      );
      const before = (await journal.latest(account.accountId))!;
      assert.equal(before.workflow!.status, 'paused');
      const count = fixture.calls.length;
      assert.equal(await run(['resume'], fixture.context, options), 4, fixture.output());
      assert.equal(fixture.calls.length, count);
      assert.match(fixture.output(), /uncertain|unresolved provider dispatch/);
      assert.equal((await journal.latest(account.accountId))!.workflow!.cycles.allowed, 3);
      if (role === 'critique') assert.equal(before.workflow!.results.length, 1);
    });
  });
