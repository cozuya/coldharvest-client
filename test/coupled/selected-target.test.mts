// #41 B06: `ch target` through the real CLI, Fastify and isolated Mongo with synthetic BYOK providers and the
// staged resolver policy. Resolver work authorizes nothing: no screen or solve starts before an explicit Yes on the
// exact proposal shown, edits restore the previous text, and stale or declined proposals are never applied.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withCoupled } from '../helpers/coupled.mts';
import { coupledServer } from '../helpers/coupled-server.mts';
import { researchFixture } from '../helpers/research.mts';
import { ready } from '../helpers/resume-fixture.mts';
import { run } from '../helpers/go-v1-app.mts';
import { PromptCancelled } from '../../src/ui/local.ts';
import type { TargetDecision, TargetPrompts } from '../../src/workflow/target.ts';

async function catalogProblem(f: any, problemNo: number, catalogState = 'active') {
  const server: any = await coupledServer();
  const owner = await f.db.collectionOf(f.store, 'participants').findOne({});
  const { problem, version: v1 } = server.problemWithVersion(owner, {
    problemNo,
    title: `SYNTHETIC target ${problemNo}`,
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
  });
  return { problem, v2 };
}

/** Scripted editor and decisions; every prompt is recorded in one timeline with the provider calls. */
function scripted(timeline: string[], texts: string[], decisions: TargetDecision[], onDecision?: () => Promise<void>) {
  const initialValues: (string | undefined)[] = [];
  const offered: (readonly TargetDecision[])[] = [];
  const prompts: TargetPrompts = {
    async text(initialValue) {
      initialValues.push(initialValue);
      const next = texts.shift();
      if (next === undefined) throw new PromptCancelled();
      timeline.push('text');
      return next;
    },
    async decision(proposal, options) {
      offered.push(options);
      await onDecision?.();
      const next = decisions.shift();
      if (next === undefined) throw new PromptCancelled();
      timeline.push(`decision:${next}:${proposal.outcome}`);
      return next;
    },
  };
  return { prompts, initialValues, offered };
}

const ESC = '\u001b';
const description =
  'SYNTHETIC: the class A question (Question A) at https://example.invalid/conjectures, full statement.\n' +
  'Not the special case from my notes.\r\n\tKeep the exact quantifiers.';

test('real Fastify/Mongo: a fresh target resolves, waits for Yes, then screens and solves exactly that problem', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const timeline: string[] = [];
      const fixture = await researchFixture(f, async (request, research) => {
        timeline.push(request.task.kind);
        if (research.result.kind === 'target_resolution')
          // Hostile model text: terminal controls must never reach the participant's terminal.
          research.result.candidate!.title = `SYNTHETIC ${ESC}[31mresolved${ESC}[0m target\u202e`;
        return { research };
      });
      const { account, journal, options } = await ready(f, fixture);
      const script = scripted(timeline, [description], ['confirm']);
      const exit = await run(['target'], fixture.context, { ...options, targetPrompts: script.prompts });
      assert.equal(exit, 0, fixture.output());
      // Nothing is screened or solved before Yes, and the resolver runs exactly once.
      assert.deepEqual(timeline.slice(0, 3), ['text', 'target_resolution', 'decision:confirm:resolved']);
      assert.equal(timeline.filter((kind) => kind === 'target_resolution').length, 1);
      assert(timeline.indexOf('novelty') > timeline.indexOf('decision:confirm:resolved'));
      assert.deepEqual(script.offered[0], ['confirm', 'revise', 'decline']);
      const output = fixture.output();
      assert.match(output, /Proposed new catalog problem CH-\d+, recorded from your description/);
      assert.doesNotMatch(output, new RegExp(`${ESC}\\[31m|\u202e`), 'no model-supplied terminal control is shown');
      // Issue 46 B02: the raw description is echoed exactly once, in the submitted-text block before the resolver
      // request (CR shown as a token, the tab expanded), and never in status or proposal lines.
      const echo = output.indexOf(`Submitted (3 lines, ${Buffer.byteLength(description)} bytes):`);
      assert(echo >= 0, 'the submitted text is echoed');
      assert.equal(output.split('Not the special case from my notes').length, 2, 'echoed once');
      assert(echo < output.indexOf('Not the special case from my notes.[U+000D]'));
      assert(output.indexOf('Not the special case') < output.indexOf('target resolution; requested'));
      assert.match(output, /\n {8}Keep the exact quantifiers\./);
      const entry = (await journal.latest(account.accountId))!;
      assert.equal(entry.command, 'target');
      assert.equal((entry.startRequest as any).text, description, 'the exact text, CRLF and tabs included');
      assert.equal(entry.workflow!.status, 'completed');
      assert.equal(entry.workflow!.selected!.admission, 'admitted');
      const problem = entry.workflow!.selected!.problem!;
      const starts = f.exchanges.filter((exchange: any) => exchange.path === '/v1/target-resolutions');
      assert.equal(starts.length, 1);
      const confirms = f.exchanges.filter((exchange: any) => exchange.path.endsWith('/target-confirmation'));
      assert.equal(confirms.length, 1);
      const history = await f.service.call(
        'getProblemHistory',
        { problemRef: String(problem.problemNo) },
        undefined,
        account.receipt,
        f.signal
      );
      assert.equal(history.problem.origin, 'participant_target');
      assert.deepEqual(
        history.attempts.map((attempt: any) => attempt.workflowId),
        [entry.workflow!.id]
      );
      assert.equal(fixture.calls.filter((call) => call.request.task.kind === 'scout').length, 0);
    },
    { v9: true }
  );
});

test('real Fastify/Mongo: No restores the previous text; an edit resolves to an existing catalog problem', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const existing = await catalogProblem(f, 4300);
      const timeline: string[] = [];
      let resolutions = 0;
      const fixture = await researchFixture(f, async (request, research) => {
        timeline.push(request.task.kind);
        if (research.result.kind === 'target_resolution' && resolutions++ === 0)
          Object.assign(research.result, {
            outcome: 'ambiguous',
            candidate: null,
            catalogChoice: null,
            note: 'SYNTHETIC: which of the two readings is intended?',
            alternatives: [
              { summary: 'SYNTHETIC reading one.', distinction: 'SYNTHETIC: bounded walks only.' },
              { summary: 'SYNTHETIC reading two.', distinction: 'SYNTHETIC: unbounded walks.' },
            ],
          });
        else if (research.result.kind === 'target_resolution')
          Object.assign(research.result, { catalogChoice: existing.problem._id });
        return { research };
      });
      const { account, journal, options } = await ready(f, fixture);
      const revised = `${description}\nI mean catalog problem CH-4300.`;
      const script = scripted(timeline, [description, revised], ['revise', 'decline']);
      const exit = await run(['target'], fixture.context, { ...options, targetPrompts: script.prompts });
      assert.equal(exit, 0, fixture.output());
      // An unresolved proposal never offers Yes; No reopens the editor with the exact previous text.
      assert.deepEqual(script.offered[0], ['revise', 'decline']);
      assert.deepEqual(script.initialValues, [undefined, description]);
      assert.match(fixture.output(), /could mean more than one problem/);
      assert.match(fixture.output(), /Proposed existing catalog problem CH-4300/);
      const revisions = f.exchanges.filter((exchange: any) => exchange.path.endsWith('/target-revisions'));
      assert.equal(revisions.length, 1);
      assert.equal(revisions[0].body.text, revised);
      // Declined: the target ends withdrawn with no screen, solve or attempt on the existing problem.
      assert.deepEqual(timeline, [
        'text',
        'target_resolution',
        'decision:revise:ambiguous',
        'text',
        'target_resolution',
        'decision:decline:resolved',
      ]);
      const entry = (await journal.latest(account.accountId))!;
      assert.equal(entry.workflow!.status, 'completed');
      assert.equal(entry.workflow!.selected!.admission, 'withdrawn');
      assert.match(fixture.output(), /was withdrawn before any problem was confirmed/);
      const history = await f.service.call(
        'getProblemHistory',
        { problemRef: '4300' },
        undefined,
        account.receipt,
        f.signal
      );
      assert.equal(history.attempts.length, 0);
    },
    { v9: true }
  );
});

test('real Fastify/Mongo: a stale Yes is never applied; the current proposal is shown and confirmed instead', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const timeline: string[] = [];
      const fixture = await researchFixture(f, async (request, research) => {
        timeline.push(request.task.kind);
        return { research };
      });
      const { account, journal, options } = await ready(f, fixture);
      let raced = false;
      // Another command supersedes the shown proposal while this participant is deciding.
      const script = scripted(timeline, [description], ['confirm', 'confirm'], async () => {
        if (raced) return;
        raced = true;
        const entry = (await journal.latest(account.accountId))!;
        const { workflow } = await f.service.call(
          'getWorkflow',
          { workflowId: entry.workflow!.id },
          undefined,
          account.receipt,
          f.signal
        );
        await f.service.call(
          'reviseTarget',
          { workflowId: workflow.id },
          {
            ...f.mutation(),
            workflowRevision: workflow.revision,
            lease: { workerId: workflow.lease.workerId, generation: workflow.lease.generation },
            proposalId: workflow.selected.proposal.id,
            text: `${description} (revised elsewhere)`,
          },
          account.receipt,
          f.signal
        );
      });
      const exit = await run(['target'], fixture.context, { ...options, targetPrompts: script.prompts });
      assert.equal(exit, 0, fixture.output());
      assert.match(fixture.output(), /no longer matched the current proposal, so it was not applied/);
      const confirms = f.exchanges.filter((exchange: any) => exchange.path.endsWith('/target-confirmation'));
      assert.equal(confirms.length, 1, 'the stale Yes is refused locally before it is sent');
      const entry = (await journal.latest(account.accountId))!;
      assert.equal(entry.workflow!.selected!.submissions, 2);
      assert.equal(entry.workflow!.status, 'completed');
      assert.equal(timeline.filter((kind) => kind === 'target_resolution').length, 2);
      assert(timeline.indexOf('novelty') > timeline.lastIndexOf('decision:confirm:resolved'));
    },
    { v9: true }
  );
});

test('real Fastify/Mongo: cancelling, a missing terminal and a lost start ACK never start extra work', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const timeline: string[] = [];
      const fixture = await researchFixture(f, async (request, research) => {
        timeline.push(request.task.kind);
        return { research };
      });
      const { account, journal, options } = await ready(f, fixture);
      const starts = () => f.exchanges.filter((exchange: any) => exchange.path === '/v1/target-resolutions');
      // No interactive terminal: nothing is typed, journaled or sent.
      assert.equal(await run(['target'], fixture.context, options), 2, fixture.output());
      assert.match(fixture.output(), /needs an interactive terminal/);
      // Ctrl+C in the editor before submission: no start and no model call.
      assert.notEqual(
        await run(['target'], fixture.context, { ...options, targetPrompts: scripted(timeline, [], []).prompts }),
        0
      );
      assert.equal(starts().length, 0);
      assert.equal(await journal.latest(account.accountId), null);
      assert.equal(fixture.calls.length, 0);

      // The accepted start's reply is lost: resume replays the exact journaled text and key, then continues.
      f.loseNext((exchange: any) => exchange.path === '/v1/target-resolutions' && exchange.status === 200);
      const first = scripted(timeline, [description], []);
      assert.equal(
        await run(['target'], fixture.context, { ...options, targetPrompts: first.prompts }),
        1,
        fixture.output()
      );
      const pending = (await journal.latest(account.accountId))!;
      assert.equal(pending.workflow, null);
      assert.equal(fixture.calls.length, 0);
      f.advance(120000);
      const later = scripted(timeline, [], ['decline']);
      assert.equal(
        await run(['resume'], fixture.context, { ...options, targetPrompts: later.prompts }),
        0,
        fixture.output()
      );
      const keys = starts()
        .filter((exchange: any) => exchange.body?.invocationId === pending.invocationId)
        .map((exchange: any) => [exchange.body.idempotencyKey, exchange.body.text]);
      assert.deepEqual(keys, [
        [pending.startKey, description],
        [pending.startKey, description],
      ]);
      assert.deepEqual(later.initialValues, [], 'resume never retypes the description');
      const recovered = (await journal.latest(account.accountId))!;
      assert.equal(recovered.invocationId, pending.invocationId);
      assert.equal(recovered.workflow!.selected!.admission, 'withdrawn');
      assert.deepEqual(
        fixture.calls.map((call) => call.request.task.kind),
        ['target_resolution']
      );
    },
    { v9: true }
  );
});

test('real Fastify/Mongo: an uncertain resolver failure pauses the target, screens nothing and is never repeated', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const timeline: string[] = [];
      const fixture = await researchFixture(f, async (request, research) => {
        timeline.push(request.task.kind);
        if (request.task.kind === 'target_resolution')
          return new Response(JSON.stringify({ error: { type: 'server_error', message: 'SYNTHETIC outage' } }), {
            status: 500,
          });
        return { research };
      });
      const { account, journal, options } = await ready(f, fixture);
      const first = scripted(timeline, [description], []);
      assert.equal(await run(['target'], fixture.context, { ...options, targetPrompts: first.prompts }), 4);
      assert.match(fixture.output(), /target resolution stopped \(transport\)/);
      const paused = (await journal.latest(account.accountId))!;
      assert.equal(paused.workflow!.phase, 'resolving');
      assert.equal(paused.workflow!.status, 'paused');
      assert.equal(paused.workflow!.lease, null, 'the failed command released its lease');
      assert.equal(paused.workflow!.selected!.proposal, null);
      assert.deepEqual(timeline, ['text', 'target_resolution']);
      f.advance(120000);
      // The provider may have run: resume never repeats it, asks nothing and starts no screen.
      const later = scripted(timeline, [], []);
      assert.equal(await run(['resume'], fixture.context, { ...options, targetPrompts: later.prompts }), 4);
      assert.match(fixture.output(), /unresolved provider dispatch/);
      assert.deepEqual(timeline, ['text', 'target_resolution']);
      assert.deepEqual(later.initialValues, []);
      const after = (await journal.latest(account.accountId))!;
      assert.equal(after.workflow!.selected!.admission, 'pending');
      assert.equal(after.workflow!.selected!.problem, null);
    },
    { v9: true }
  );
});

test('real Fastify/Mongo: Ctrl+C at the decision pauses unconfirmed; resume waits without a terminal, then confirms', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const timeline: string[] = [];
      const fixture = await researchFixture(f, async (request, research) => {
        timeline.push(request.task.kind);
        return { research };
      });
      const { account, journal, options } = await ready(f, fixture);
      // The decision prompt is cancelled (no scripted decision left).
      const first = scripted(timeline, [description], []);
      assert.notEqual(await run(['target'], fixture.context, { ...options, targetPrompts: first.prompts }), 0);
      const paused = (await journal.latest(account.accountId))!;
      assert.equal(paused.workflow!.status, 'paused');
      assert.equal(paused.workflow!.pauseReason, 'participant_interrupted');
      assert.equal(paused.workflow!.lease, null);
      f.advance(120000);
      // No terminal: the proposal is shown again and left unconfirmed; nothing is screened.
      assert.equal(await run(['resume'], fixture.context, options), 4, fixture.output());
      assert.match(fixture.output(), /resume in an interactive terminal to confirm, edit or decline/);
      const waiting = (await journal.latest(account.accountId))!;
      assert.equal(waiting.workflow!.selected!.admission, 'pending');
      assert.equal(waiting.workflow!.lease, null, 'a waiting target releases its lease');
      assert.deepEqual(timeline, ['text', 'target_resolution']);
      f.advance(120000);
      const later = scripted(timeline, [], ['confirm']);
      assert.equal(
        await run(['resume'], fixture.context, { ...options, targetPrompts: later.prompts }),
        0,
        fixture.output()
      );
      assert.deepEqual(timeline.slice(0, 3), ['text', 'target_resolution', 'decision:confirm:resolved']);
      assert.equal(timeline.filter((kind) => kind === 'target_resolution').length, 1, 'the resolver is never rerun');
      const done = (await journal.latest(account.accountId))!;
      assert.equal(done.invocationId, paused.invocationId);
      assert.equal(done.workflow!.status, 'completed');
      assert.equal(done.workflow!.selected!.admission, 'admitted');
    },
    { v9: true }
  );
});

test('real Fastify/Mongo: a revision accepted with a lost reply is reconciled, so No restores the revised text', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const timeline: string[] = [];
      const fixture = await researchFixture(f, async (request, research) => {
        timeline.push(request.task.kind);
        return { research };
      });
      const { account, journal, options } = await ready(f, fixture);
      const revised = `${description}\nRevised: keep only the bounded case.`;
      f.loseNext((exchange: any) => exchange.path.endsWith('/target-revisions') && exchange.status === 200);
      const first = scripted(timeline, [description, revised], ['revise']);
      assert.notEqual(await run(['target'], fixture.context, { ...options, targetPrompts: first.prompts }), 0);
      f.advance(120000);
      // Resume replays the exact revision (accepted, frozen receipt), runs the new resolver task once and asks again.
      const later = scripted(timeline, [], ['revise', 'decline']);
      const reopened: (string | undefined)[] = later.initialValues;
      later.prompts.text = async (initialValue) => {
        reopened.push(initialValue);
        timeline.push('text');
        return `${initialValue} Final.`;
      };
      assert.equal(
        await run(['resume'], fixture.context, { ...options, targetPrompts: later.prompts }),
        0,
        fixture.output()
      );
      assert.deepEqual(reopened, [revised], 'No restores the accepted revision, not the older text');
      const revisions = f.exchanges.filter((exchange: any) => exchange.path.endsWith('/target-revisions'));
      assert.deepEqual(
        revisions.map((exchange: any) => exchange.body.text),
        [revised, revised, `${revised} Final.`]
      );
      assert.equal(revisions[0].body.idempotencyKey, revisions[1].body.idempotencyKey, 'the replay reuses its key');
      const entry = (await journal.latest(account.accountId))!;
      assert.equal(entry.workflow!.selected!.submissions, 3);
      assert.equal(entry.workflow!.selected!.admission, 'withdrawn');
      assert(!entry.operations!.some((operation) => operation.state === 'pending'));
      assert.equal(timeline.filter((kind) => kind === 'target_resolution').length, 3);
    },
    { v9: true }
  );
});

test('real Fastify/Mongo: a decision never received is refused on replay after takeover, then asked again', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const timeline: string[] = [];
      const fixture = await researchFixture(f, async (request, research) => {
        timeline.push(request.task.kind);
        return { research };
      });
      const { account, journal, options } = await ready(f, fixture);
      f.failBeforeNext((pathname: string) => pathname.endsWith('/target-confirmation'));
      const first = scripted(timeline, [description], ['confirm']);
      assert.notEqual(await run(['target'], fixture.context, { ...options, targetPrompts: first.prompts }), 0);
      const interrupted = (await journal.latest(account.accountId))!;
      assert(
        interrupted.operations!.some(
          (operation) => operation.operation === 'confirmTarget' && operation.state === 'pending'
        )
      );
      f.advance(120000);
      const later = scripted(timeline, [], ['confirm']);
      assert.equal(
        await run(['resume'], fixture.context, { ...options, targetPrompts: later.prompts }),
        0,
        fixture.output()
      );
      assert.equal(later.offered.length, 1, 'the refused replay is followed by the same proposal and a new decision');
      const confirms = f.exchanges.filter((exchange: any) => exchange.path.endsWith('/target-confirmation'));
      assert.equal(confirms.length, 2);
      assert.equal(confirms[0].status, 409);
      assert.equal(confirms[1].status, 200);
      const entry = (await journal.latest(account.accountId))!;
      assert.equal(entry.workflow!.status, 'completed');
      assert.equal(entry.workflow!.selected!.admission, 'admitted');
      assert.equal(timeline.filter((kind) => kind === 'target_resolution').length, 1);
    },
    { v9: true }
  );
});

test('real Fastify/Mongo: Yes on a refused proposal records the attempt unstarted and still reports the archive', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const resolved = await catalogProblem(f, 4310, 'prior_resolved');
      const timeline: string[] = [];
      const fixture = await researchFixture(f, async (request, research) => {
        timeline.push(request.task.kind);
        if (research.result.kind === 'target_resolution')
          Object.assign(research.result, { catalogChoice: resolved.problem._id });
        return { research };
      });
      const { account, journal, options } = await ready(f, fixture);
      const script = scripted(timeline, [`SYNTHETIC: catalog problem CH-${resolved.problem.problemNo}.`], ['confirm']);
      assert.equal(
        await run(['target'], fixture.context, { ...options, targetPrompts: script.prompts }),
        0,
        fixture.output()
      );
      assert.match(
        fixture.output(),
        /Yes records an attempt that will not start: the catalog records this problem as already resolved/
      );
      const entry = (await journal.latest(account.accountId))!;
      assert.equal(entry.workflow!.selected!.admission, 'refused');
      assert.deepEqual(timeline, ['text', 'target_resolution', 'decision:confirm:resolved'], 'no screen or solve');
      // The resolver's evidence is part of this attempt: its archive state is reported, unlike a refused `run` start.
      assert.match(fixture.output(), /Central archive: (complete|pending)\./);
      assert.match(fixture.output(), /was recorded but not started/);
    },
    { v9: true }
  );
});
