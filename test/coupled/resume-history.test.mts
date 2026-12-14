import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { withCoupled } from '../helpers/coupled.mts';
import { researchFixture } from '../helpers/research.mts';
import { login } from '../../src/workflow/entry.ts';
import path from 'node:path';
import { run } from '../helpers/go-v1-app.mts';
import { ready, exhausted } from '../helpers/resume-fixture.mts';

test('real Fastify/Mongo: latest completed invocation never resumes older unknown work and histories stay separate', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    let fail = true;
    const fixture = await researchFixture(f, async (_request, research) => {
      if (fail) {
        fail = false;
        return new Response('SYNTHETIC uncertain server failure', { status: 503 });
      }
      return { research };
    });
    const { account, journal, options } = await ready(f, fixture);
    assert.equal(await run(['go'], fixture.context, options), 4);
    const first = (await journal.latest(account.accountId))!;
    assert.equal(await run(['go'], fixture.context, options), 0, fixture.output());
    const latest = (await journal.latest(account.accountId))!;
    assert.notEqual(latest.invocationId, first.invocationId);
    assert.match(fixture.output(), /Earlier research and pending transfers remain saved/);
    const calls = fixture.calls.length;
    assert.equal(await run(['resume'], fixture.context, options), 0);
    assert.equal(fixture.calls.length, calls);
    const all = await journal.load(account.accountId);
    assert.equal(all.invocations.length, 2);
    assert.equal(all.latest, latest.invocationId);
    assert.deepEqual(
      all.invocations.find((value) => value.invocationId === first.invocationId),
      first
    );
  });
});

for (const explicit of [false, true])
  test(`real Fastify/Mongo: a retired pre-solve run preserves its ${explicit ? 'explicit' : 'default'} workspace while selection continues`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      let preparations = 0,
        novelties = 0,
        scouts = 0;
      const fixture = await researchFixture(f, async (request, research) => {
        if (request.task.kind === 'solve_preparation' && ++preparations === 1) return exhausted();
        if (research.result.kind === 'novelty' && ++novelties === 2) research.result.verdict = 'prior_resolution_found';
        if (research.result.kind === 'scout' && ++scouts > 1 && research.result.outcome.kind === 'candidate') {
          research.result.outcome.candidate.canonicalSourceIds = ['fixture:question-new'];
          research.result.outcome.candidate.title = 'Synthetic distinct new question';
          research.result.outcome.candidate.aliases = [];
          research.result.outcome.candidate.questionLocator = 'Question New';
          research.result.outcome.candidate.statement += ' Distinct case New.';
        }
        return { research };
      });
      const { account, journal, options } = await ready(f, fixture);
      assert.equal(await run(['go', ...(explicit ? ['results'] : [])], fixture.context, options), 4, fixture.output());
      const before = (await journal.latest(account.accountId))!;
      const manifest = await fs.readFile(`${before.workspace!.path}/.ch/manifest.json`, 'utf8');
      assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
      const after = (await journal.latest(account.accountId))!;
      assert.equal(after.invocationId, before.invocationId);
      assert.notEqual(after.workflow!.runId, before.workflow!.runId);
      assert.equal(after.retired!.length, 1);
      assert.equal(after.retired![0]!.workflow.runId, before.workflow!.runId);
      assert.deepEqual(after.retired![0]!.workspace, before.workspace);
      assert.equal(await fs.readFile(`${before.workspace!.path}/.ch/manifest.json`, 'utf8'), manifest);
      assert.notEqual(after.workspace!.path, before.workspace!.path);
      if (explicit) {
        assert.equal(path.dirname(after.workspace!.path), path.dirname(before.workspace!.path));
        assert.match(fixture.output(), /earlier target was retired/i);
      }
      assert.equal(fixture.calls.filter((value) => value.request.task.kind === 'solve').length, 1);
      assert.equal(after.workflow!.cycles.consumed, 2);
      const count = fixture.calls.length;
      assert.equal(
        await run(['sync', '--path', before.workspace!.path], fixture.context, options),
        0,
        fixture.output()
      );
      assert.equal(fixture.calls.length, count);
      assert.equal(await fs.readFile(`${before.workspace!.path}/.ch/manifest.json`, 'utf8'), manifest);
      const solve = fixture.calls.find((value) => value.request.task.kind === 'solve')!;
      await assert.rejects(fs.access(path.join(before.workspace!.path, 'research', solve.request.task.id)));
      assert.match(
        await fs.readFile(
          path.join(
            after.workspace!.path,
            'research',
            solve.request.task.id,
            'snapshots',
            after.workflow!.results[0]!.snapshotId,
            'argument.txt'
          ),
          'utf8'
        ),
        /SYNTHETIC_RESULT/
      );
      const oldPreparation = fixture.calls.find((value) => value.request.task.kind === 'solve_preparation')!;
      await assert.rejects(fs.access(path.join(after.workspace!.path, 'research', oldPreparation.request.task.id)));
    });
  });

test('real Fastify/Mongo: account switch never sends another account’s retained execution', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const fixture = await researchFixture(f, async () => exhausted());
    const { account, accounts, journal, options } = await ready(f, fixture);
    assert.equal(await run(['go'], fixture.context, options), 4);
    const original = await journal.load(account.accountId);
    const otherId = await f.newAccount();
    await login(accounts, f.service, fixture.context.version, f.signal);
    const boundary = f.exchanges.length,
      calls = fixture.calls.length;
    assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
    assert.equal((await accounts.active())!.accountId, otherId);
    assert.deepEqual(await journal.load(account.accountId), original);
    assert.equal(fixture.calls.length, calls);
    assert.deepEqual(
      f.exchanges.slice(boundary).map((exchange: any) => exchange.path),
      ['/v1/workflows/latest']
    );
  });
});
