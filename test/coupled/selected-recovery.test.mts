// #41 B07: latest-only recovery for `run`/`target` and per-attempt export identity through the real CLI, Fastify and
// isolated Mongo with synthetic BYOK providers. A recovered outcome is delivered, never repeated; completed work
// never launches another attempt; each attempt's workspace names exactly its own attempt and problem version.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { withCoupled } from '../helpers/coupled.mts';
import { coupledServer } from '../helpers/coupled-server.mts';
import { researchFixture } from '../helpers/research.mts';
import { ready } from '../helpers/resume-fixture.mts';
import { run } from '../helpers/go-v1-app.mts';
import type { TargetDecision, TargetPrompts } from '../../src/workflow/target.ts';

async function catalogProblem(f: any, problemNo: number, catalogState = 'active') {
  const server: any = await coupledServer();
  const owner = await f.db.collectionOf(f.store, 'participants').findOne({});
  const { problem, version: v1 } = server.problemWithVersion(owner, {
    problemNo,
    title: `SYNTHETIC recovery ${problemNo}`,
  });
  const v2 = server.exactVersion(v1);
  problem.currentVersionId = v2._id;
  problem.catalogState = catalogState;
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
  return { problem, v2 };
}
const kinds = (fixture: any) => fixture.calls.map((call: any) => call.request.task.kind);

for (const interrupted of ['novelty', 'solve'] as const)
  test(`real Fastify/Mongo: a run interrupted before its ${interrupted} receipt resumes it without repeating the call`, {
    timeout: 300000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const fixture = await researchFixture(f);
        const { account, journal, options } = await ready(f, fixture);
        const target = await catalogProblem(f, 4500 + Number(interrupted === 'solve'));
        // The provider returns; the receipt never reaches the server (the command stops before /complete).
        let armed = true;
        const original = fixture.factory;
        const factory = (task: any, root: string) => {
          const executor = original(task, root);
          return {
            ...executor,
            async dispatch(prepared: any, signal: AbortSignal, events: any, sink: any) {
              const outcome = await executor.dispatch(prepared, signal, events, sink);
              if (armed && prepared.request.task.kind === interrupted) {
                armed = false;
                f.failBeforeNext((pathname: string) => pathname.endsWith('/complete'));
              }
              return outcome;
            },
          };
        };
        const withFactory = { ...options, executorFactory: factory as any };
        assert.notEqual(await run(['run', String(target.problem.problemNo)], fixture.context, withFactory), 0);
        const stopped = (await journal.latest(account.accountId))!;
        assert.notEqual(stopped.workflow!.status, 'completed');
        const callsBefore = kinds(fixture).filter((kind: string) => kind === interrupted).length;
        assert.equal(callsBefore, 1);
        // An interrupted solve already published its workspace while the attempt was still unfinished.
        const identityFile = interrupted === 'solve' ? path.join(stopped.workspace!.path, '.ch', 'attempt.json') : null;
        const midRunIdentity = identityFile ? await fs.readFile(identityFile) : null;
        f.advance(120000);
        assert.equal(await run(['resume'], fixture.context, withFactory), 0, fixture.output());
        const recovered = (await journal.latest(account.accountId))!;
        assert.equal(recovered.invocationId, stopped.invocationId);
        assert.equal(recovered.workflow!.id, stopped.workflow!.id, 'the same attempt, never a new one');
        assert.equal(recovered.workflow!.status, 'completed');
        if (identityFile)
          assert.deepEqual(
            await fs.readFile(identityFile),
            midRunIdentity,
            'republication after the workflow changed writes identical identity bytes'
          );
        // No execution is ever requested twice. A solve continues in place; a run paused before any solve started
        // re-reserves its version and screens it afresh (a new task), as documented for go.
        const executions = fixture.calls.map((call: any) => call.request.executionId);
        assert.equal(new Set(executions).size, executions.length, 'no execution is dispatched twice');
        const interruptedCalls = fixture.calls.filter((call: any) => call.request.task.kind === interrupted);
        if (interrupted === 'solve') assert.equal(interruptedCalls.length, 1, 'the recovered solve is never repeated');
        else
          assert.deepEqual(
            new Set(interruptedCalls.map((call: any) => call.request.task.id)).size,
            interruptedCalls.length,
            'a fresh screen is a new task, never the interrupted one again'
          );
        assert.equal(f.exchanges.filter((exchange: any) => exchange.path === '/v1/selected-runs').length, 1);
      },
      { v9: true }
    );
  });

test('real Fastify/Mongo: completed and refused attempts resume and sync without calls; exports name their attempt', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      let attempt = 1;
      const fixture = await researchFixture(f, async (request, research) => {
        if (research.result.kind === 'solve')
          research.result.publicSummary = `SYNTHETIC-EXPORT-ATTEMPT-${attempt} ${request.task.model.provider}`;
        return { research };
      });
      const { account, journal, options } = await ready(f, fixture);
      const target = await catalogProblem(f, 4600);
      assert.equal(await run(['run', String(target.problem.problemNo)], fixture.context, options), 0, fixture.output());
      const first = (await journal.latest(account.accountId))!;
      attempt = 2;
      // The preview's own label names the same problem.
      assert.equal(await run(['run', `CH-${target.problem.problemNo}`], fixture.context, options), 0, fixture.output());
      const second = (await journal.latest(account.accountId))!;
      assert.match(
        fixture.output(),
        new RegExp(
          `run: completed \\(.*review .*\\)\\n  Results: ${first.workspace!.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`
        ),
        'history names the earlier attempt and the workspace holding its results'
      );

      // Each workspace names exactly its own attempt, problem and version.
      for (const [entry, label] of [
        [first, 'SYNTHETIC-EXPORT-ATTEMPT-1'],
        [second, 'SYNTHETIC-EXPORT-ATTEMPT-2'],
      ] as const) {
        const root = entry.workspace!.path;
        const identity = JSON.parse(await fs.readFile(path.join(root, '.ch', 'attempt.json'), 'utf8'));
        assert.deepEqual(
          {
            attemptId: identity.attemptId,
            invocationId: identity.invocationId,
            runId: identity.runId,
            command: identity.command,
            source: identity.source,
            problem: identity.problem,
          },
          {
            attemptId: entry.workflow!.id,
            invocationId: entry.invocationId,
            runId: entry.workflow!.runId,
            command: 'run',
            source: 'catalog_id',
            problem: {
              problemId: target.problem._id,
              problemNo: target.problem.problemNo,
              versionId: target.v2._id,
              title: entry.workflow!.targetCard!.candidate.title,
            },
          }
        );
        assert.deepEqual(
          identity.models.map((model: any) => model.provider),
          entry.workflow!.plan.models.map((model: any) => model.provider)
        );
        const files = await fs.readdir(root, { recursive: true });
        const text = (
          await Promise.all(
            files.map(async (file) => {
              const stat = await fs.stat(path.join(root, file));
              return stat.isFile() ? fs.readFile(path.join(root, file), 'utf8') : '';
            })
          )
        ).join('\n');
        const other = label.endsWith('1') ? 'SYNTHETIC-EXPORT-ATTEMPT-2' : 'SYNTHETIC-EXPORT-ATTEMPT-1';
        assert.equal(text.includes(other), false, "one attempt's workspace never holds another attempt's results");
      }

      // Resume and repeated sync of completed work make no provider calls and start nothing.
      const calls = fixture.calls.length;
      const starts = f.exchanges.filter((exchange: any) => exchange.path === '/v1/selected-runs').length;
      const identityBefore = await fs.readFile(path.join(second.workspace!.path, '.ch', 'attempt.json'));
      assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
      for (let repeat = 0; repeat < 2; repeat++)
        assert.equal(await run(['sync'], fixture.context, options), 0, fixture.output());
      assert.equal(fixture.calls.length, calls);
      assert.equal(f.exchanges.filter((exchange: any) => exchange.path === '/v1/selected-runs').length, starts);
      assert.deepEqual(
        await fs.readFile(path.join(second.workspace!.path, '.ch', 'attempt.json')),
        identityBefore,
        'republication writes identical identity bytes'
      );
      assert.equal((await journal.latest(account.accountId))!.invocationId, second.invocationId);

      // A refused attempt did no work: resuming it starts and calls nothing.
      const resolved = await catalogProblem(f, 4601, 'prior_resolved');
      assert.equal(
        await run(['run', String(resolved.problem.problemNo)], fixture.context, options),
        0,
        fixture.output()
      );
      const refused = (await journal.latest(account.accountId))!;
      assert.equal(refused.workflow!.selected!.admission, 'refused');
      assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
      assert.equal(fixture.calls.length, calls);
      assert.equal((await journal.latest(account.accountId))!.invocationId, refused.invocationId);
    },
    { v9: true }
  );
});

test('real Fastify/Mongo: a resolver result never delivered before a crash is recovered, not requested again', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const fixture = await researchFixture(f);
      const { account, journal, options } = await ready(f, fixture);
      let armed = true;
      const original = fixture.factory;
      const factory = (task: any, root: string) => {
        const executor = original(task, root);
        return {
          ...executor,
          async dispatch(prepared: any, signal: AbortSignal, events: any, sink: any) {
            const outcome = await executor.dispatch(prepared, signal, events, sink);
            if (armed) {
              armed = false;
              f.failBeforeNext((pathname: string) => pathname.endsWith('/complete'));
            }
            return outcome;
          },
        };
      };
      const decisions: TargetDecision[] = ['decline'];
      const prompts: TargetPrompts = {
        text: async () => 'SYNTHETIC: the class A question (Question A), full statement.',
        decision: async () => decisions.shift()!,
      };
      const withFactory = { ...options, executorFactory: factory as any, targetPrompts: prompts };
      assert.notEqual(await run(['target'], fixture.context, withFactory), 0);
      const stopped = (await journal.latest(account.accountId))!;
      assert.equal(stopped.workflow!.phase, 'resolving');
      assert.equal(stopped.workflow!.selected!.admission, 'pending', 'nothing is confirmed by recovery');
      f.advance(120000);
      assert.equal(await run(['resume'], fixture.context, withFactory), 0, fixture.output());
      assert.match(fixture.output(), /Proposed new catalog problem/);
      assert.deepEqual(kinds(fixture), ['target_resolution'], 'the resolver ran once');
      const done = (await journal.latest(account.accountId))!;
      assert.equal(done.invocationId, stopped.invocationId);
      assert.equal(done.workflow!.selected!.admission, 'withdrawn');
    },
    { v9: true }
  );
});

test('real Fastify/Mongo: a revision that never reached the server keeps its typed text after takeover', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const fixture = await researchFixture(f);
      const { account, journal, options } = await ready(f, fixture);
      const typed = 'SYNTHETIC: the class A question (Question A), only the bounded case, typed once.';
      f.failBeforeNext((pathname: string) => pathname.endsWith('/target-revisions'));
      const first: TargetPrompts = {
        text: async (initial) => (initial === undefined ? 'SYNTHETIC: the class A question (Question A).' : typed),
        decision: async () => 'revise',
      };
      assert.notEqual(await run(['target'], fixture.context, { ...options, targetPrompts: first }), 0);
      assert(
        (await journal.latest(account.accountId))!.operations!.some(
          (operation) => operation.operation === 'reviseTarget' && operation.state === 'pending'
        )
      );
      f.advance(120000);
      const reopened: (string | undefined)[] = [];
      const decisions: TargetDecision[] = ['revise', 'decline'];
      const later: TargetPrompts = {
        text: async (initial) => {
          reopened.push(initial);
          return `${initial} Edited.`;
        },
        decision: async () => decisions.shift()!,
      };
      assert.equal(await run(['resume'], fixture.context, { ...options, targetPrompts: later }), 0, fixture.output());
      assert.deepEqual(reopened, [typed], 'the refused replay offers the exact text that was typed');
      const revisions = f.exchanges.filter((exchange: any) => exchange.path.endsWith('/target-revisions'));
      assert.deepEqual(
        revisions.map((exchange: any) => [exchange.status, exchange.body.text]),
        [
          [409, typed],
          [200, `${typed} Edited.`],
        ]
      );
    },
    { v9: true }
  );
});

test('real Fastify/Mongo: a target start the service refuses offers its text again on the next target', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const fixture = await researchFixture(f);
      const { account, journal, options } = await ready(f, fixture);
      const text = 'SYNTHETIC: a long description the participant should not have to retype.';
      const offered: (string | undefined)[] = [];
      const prompts: TargetPrompts = {
        text: async (initial) => {
          offered.push(initial);
          return initial ?? text;
        },
        decision: async () => 'decline',
      };
      // The compact v5 policy pins go-v1.6/go-v1.7 only: it refuses this go-v1.10 start, which authorizes nothing.
      assert.notEqual(await run(['target'], fixture.context, { ...options, targetPrompts: prompts }), 0);
      assert.equal((await journal.latest(account.accountId))!.startRejected, true);
      assert.notEqual(await run(['target'], fixture.context, { ...options, targetPrompts: prompts }), 0);
      assert.deepEqual(offered, [undefined, text]);
      assert.match(
        fixture.output(),
        /refused your previous target start, so nothing was started; its description is restored for editing/
      );
      assert.equal(fixture.calls.length, 0);
    },
    { compact: true }
  );
});
