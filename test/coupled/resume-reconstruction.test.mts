import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { withCoupled } from '../helpers/coupled.mts';
import { researchFixture } from '../helpers/research.mts';
import path from 'node:path';
import type { HttpClient } from '../../src/http.ts';
import { run } from '../helpers/go-v1-app.mts';
import { syncResearch } from '../../src/workflow/sync.ts';
import { ready } from '../helpers/resume-fixture.mts';

test('real Fastify/Mongo: resume at the search limit neither resets budget nor dispatches without Continue', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const fixture = await researchFixture(f, async (_request, research) => {
      if (research.result.kind === 'scout')
        research.result.outcome = { kind: 'no_target', reason: 'SYNTHETIC no eligible target' };
      return { research };
    });
    const { account, journal, options } = await ready(f, fixture);
    assert.equal(await run(['go'], fixture.context, options), 4, fixture.output());
    const before = (await journal.latest(account.accountId))!;
    assert.deepEqual(before.workflow!.cycles, { allowed: 3, consumed: 3 });
    assert.equal(before.workflow!.lease, null);
    assert.equal(await run(['resume'], fixture.context, options), 4, fixture.output());
    assert.equal(fixture.calls.length, 3);
    const after = (await journal.latest(account.accountId))!;
    assert.deepEqual(after.workflow!.cycles, before.workflow!.cycles);
    assert.equal(after.workflow!.status, 'awaiting_search_continue');
    assert.equal(after.workflow!.lease, null);
  });
});

test('real Fastify/Mongo: completed latest rebuilds a deleted workspace without provider keys or another call', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const fixture = await researchFixture(f);
    const { accounts, account, journal, options } = await ready(f, fixture);
    assert.equal(await run(['go'], fixture.context, options), 0, fixture.output());
    const before = (await journal.latest(account.accountId))!;
    const manifest = await fs.readFile(`${before.workspace!.path}/.ch/manifest.json`, 'utf8');
    await fs.rm(before.workspace!.path, { recursive: true });
    // A completed latest needs retention authority only, not current provider readiness.
    const state = JSON.parse(await fs.readFile(accounts.location, 'utf8'));
    state.accounts[0].keys.anthropic = null;
    await fs.writeFile(accounts.location, JSON.stringify(state), { mode: 0o600 });
    const calls = fixture.calls.length;
    assert.equal(await run(['resume'], { ...fixture.context, invocationCwd: null }, options), 0, fixture.output());
    assert.equal(fixture.calls.length, calls);
    assert.equal(await fs.readFile(`${before.workspace!.path}/.ch/manifest.json`, 'utf8'), manifest);
    assert.equal((await journal.latest(account.accountId))!.workflow!.runId, before.workflow!.runId);
    const result = before.workflow!.results[0]!;
    assert.match(
      await fs.readFile(
        `${before.workspace!.path}/research/${result.taskId}/snapshots/${result.snapshotId}/argument.txt`,
        'utf8'
      ),
      /SYNTHETIC_RESULT_anthropic/
    );
  });
});

test('real Fastify/Mongo: pending returned solve is acknowledged before resume calls only its reviewer', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    let block = false;
    const fixture = await researchFixture(f, async (request, research) => {
      if (research.result.kind === 'solve') {
        research.result.resultKind = 'candidate_proof';
        research.result.claim = 'SYNTHETIC candidate';
        research.result.scope = { coverage: 'full', description: 'SYNTHETIC statement', assumptions: [] };
        block = true;
      }
      if (request.task.kind === 'critique') {
        const solve = fixture.calls.find((value) => value.request.task.kind === 'solve')!;
        assert(
          f.exchanges.some(
            (exchange: any) =>
              exchange.path === `/v1/tasks/${solve.request.task.id}/complete` && exchange.status === 200
          )
        );
      }
      return { research };
    });
    const { account, journal, options } = await ready(f, fixture);
    const httpClient: HttpClient = {
      async request(url, message, signal) {
        if (block && url.pathname.endsWith('/complete')) throw new Error('SYNTHETIC blocked completion transport');
        return f.http.request(url, message, signal);
      },
    };
    assert.equal(await run(['go'], fixture.context, { ...options, httpClient }), 1, fixture.output());
    const before = (await journal.latest(account.accountId))!;
    assert.equal(before.executions.at(-1)!.state, 'returned');
    assert(before.operations?.some((value) => value.operation === 'complete' && value.state === 'pending'));
    block = false;
    assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
    assert.equal(fixture.calls.filter((value) => value.request.task.kind === 'solve').length, 1);
    assert.equal(fixture.calls.filter((value) => value.request.task.kind === 'critique').length, 1);
    const after = (await journal.latest(account.accountId))!;
    assert.equal(after.workflow!.status, 'completed');
    assert.equal(after.workflow!.results[0]!.review, 'inconclusive');
  });
});

test('real Fastify/Mongo: unwritable default and explicit parent stop before workflow or provider calls', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const fixture = await researchFixture(f);
    const { options } = await ready(f, fixture);
    const parent = path.join(f.scratch, 'readonly-results');
    await fs.mkdir(parent, { mode: 0o500 });
    const boundary = f.exchanges.length;
    try {
      for (const args of [['go'], ['go', path.join(parent, 'result')]])
        assert.equal(await run(args, { ...fixture.context, invocationCwd: parent }, options), 3, fixture.output());
      assert.equal(f.exchanges.length, boundary);
      assert.equal(fixture.calls.length, 0);
      assert.deepEqual(await fs.readdir(parent), []);
    } finally {
      await fs.chmod(parent, 0o700);
    }
  });
});

for (const oversized of ['completion', 'manifest'] as const)
  test(`real Fastify/Mongo: oversized ${oversized} from a valid solve is retained without unsendable retries`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const fixture = await researchFixture(f, async (_request, research) => {
        if (research.result.kind === 'solve') {
          if (oversized === 'manifest') {
            const directory = Array.from({ length: 12 }, () => '漢'.repeat(80)).join('/');
            research.files = Array.from({ length: 90 }, (_, index) => ({
              path: `${directory}/${index}.txt`,
              text: `Retained synthetic file ${index}.`,
            }));
          } else {
            research.result.publicSummary = '漢'.repeat(12000);
            research.result.claim = '漢'.repeat(12000);
            research.result.scope.assumptions = Array.from({ length: 20 }, () => '漢'.repeat(2000));
            research.result.unresolvedObjections = Array.from({ length: 20 }, () => '漢'.repeat(2000));
            research.result.gaps = Array.from({ length: 20 }, () => '漢'.repeat(2000));
            research.result.nextApproaches = Array.from({ length: 20 }, () => '漢'.repeat(2000));
          }
        }
        return { research };
      });
      const { options, journal, account } = await ready(f, fixture);
      assert.equal(await run(['go'], fixture.context, options), 4, fixture.output());
      const entry = (await journal.latest(account.accountId))!;
      const solve = fixture.calls.find((call) => call.request.task.kind === 'solve')!;
      assert(solve);
      const local = entry.executions.find((value) => value.clientExecutionId === solve.request.executionId)!;
      assert(
        entry.operations?.some(
          (value) => value.label === `failure:${local.clientExecutionId}` && value.state === 'acknowledged'
        )
      );
      assert(!entry.operations?.some((value) => value.label === `complete:${local.clientExecutionId}`));
      assert(entry.uploads.some((value) => value.label === `output:${local.clientExecutionId}` && value.finalized));
      if (oversized === 'manifest') {
        assert.equal(
          entry.uploads.filter(
            (value) => value.label?.startsWith(`file:${local.clientExecutionId}:`) && value.finalized
          ).length,
          90
        );
        assert(!entry.operations?.some((value) => value.operation === 'finalizeSnapshot'));
      }
      assert.equal(fixture.calls.filter((call) => call.request.task.kind === 'solve').length, 1);
      const result = await syncResearch(journal, f.service, account.accountId, account.receipt!, f.signal);
      assert.deepEqual(result.failures, []);
      const again = await syncResearch(journal, f.service, account.accountId, account.receipt!, f.signal);
      assert.deepEqual(again.failures, []);
      assert.equal(fixture.calls.filter((call) => call.request.task.kind === 'solve').length, 1);
      assert(!f.exchanges.some((value: any) => value.path.endsWith(`/tasks/${local.taskId}/complete`)));
    });
  });
