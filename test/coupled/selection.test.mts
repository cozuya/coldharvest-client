import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { SubscriptionExecutor } from '../../src/providers/subscription.ts';
import { Journal } from '../../src/persistence/journal.ts';
import { ResearchSession } from '../../src/workflow/session.ts';
import { EvidenceTransfer } from '../../src/workflow/transfer.ts';
import { researchFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { withCoupled } from '../helpers/coupled.mts';
import { LegacyCaptureFixture } from '../helpers/legacy-capture.mts';
import { TaskExecution, QuarantinedEvidenceError } from '../../src/workflow/execution.ts';
import { selectTarget, taskUserInput, type SelectionEvent } from '../../src/workflow/selection.ts';
import { LocalUi } from '../../src/ui/local.ts';
import { SelectionUi } from '../../src/ui/selection.ts';
import { LOCAL_DEVELOPMENT } from '../../src/profile.ts';
import type { ExecutionRequest, ReturnedResearch } from '../../src/providers/types.ts';
import { anthropicEvents, openaiEvents, sse, streaming } from '../fixtures/api-provider.mts';

async function fixtureDriver(
  f: any,
  started: Awaited<ReturnType<typeof f.start>>,
  respond: (
    request: ExecutionRequest,
    call: number
  ) => Promise<{ research: ReturnedResearch; mode?: string } | Response>
) {
  let output = '';
  const ui = new SelectionUi(
    new LocalUi({
      invocationCwd: f.scratch,
      commandName: 'ch',
      version: '0.0.0-dev.0',
      profile: LOCAL_DEVELOPMENT,
      env: {},
      stdout: {
        write: (text) => {
          output += text;
        },
      },
      stderr: {
        write: (text) => {
          output += text;
        },
      },
    })
  );
  const events: SelectionEvent[] = [];
  const calls: ExecutionRequest[] = [];
  const execution = new TaskExecution(
    started.transfer,
    (task, root) =>
      new LegacyCaptureFixture({
        root,

        response: async () => {
          const entry = await started.session.entry();
          const local = entry.executions.findLast((value: any) => value.taskId === task.id)!;
          const prepared = JSON.parse(await fs.readFile(`${root}/${local.clientExecutionId}/prepared.json`, 'utf8'));
          const request = prepared.request as ExecutionRequest;

          assert(local.inputs[0].receipt, 'private input was acknowledged before the actual provider request');
          assert(local.dispatch, 'dispatch was acknowledged before the actual provider request');
          calls.push(request);
          const response = await respond(request, calls.length);
          if (response instanceof Response) return response;
          return streaming(
            sse(
              task.model.provider === 'anthropic'
                ? anthropicEvents(request, response.research, response.mode)
                : openaiEvents(request, response.research, response.mode)
            )
          );
        },
      })
  );
  return {
    execution,
    calls,
    events,
    output: () => output,
    view: {
      plan: ui.plan.bind(ui),
      task: ui.task.bind(ui),
      activity: ui.activity.bind(ui),
      received: ui.received.bind(ui),
      async event(event: SelectionEvent) {
        events.push(event);
        await ui.event(event);
      },
      continueSearch: (signal: AbortSignal) => ui.continueSearch(signal),
    },
  };
}

async function outputs() {
  const shared = await researchFixtures();
  const scout = shared.outputs.find((value) => value.kind === 'scout')!;
  assert.equal(scout.outcome.kind, 'candidate');
  const novelty = shared.outputs.find((value) => value.kind === 'novelty')!;
  return {
    scout,
    novelty,
    forTask(request: ExecutionRequest): ReturnedResearch {
      if (request.task.kind === 'scout') return { result: structuredClone(scout), files: [] };
      if (request.task.kind === 'novelty')
        return { result: { ...novelty, problemVersionId: request.task.problemVersionId! }, files: [] };
      if (request.task.kind === 'solve_preparation')
        return {
          result: {
            kind: 'solve_preparation',
            problemVersionId: request.task.problemVersionId!,
            preparedPrompt: 'SYNTHETIC private preparation for an independent initial solve.',
          },
          files: [],
        };
      throw new Error('Unexpected provider role; no solving is authorized by this fixture.');
    },
  };
}

test('real Fastify/Mongo: new target is persisted before novelty, revealed once, then preparation starts without consent', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const shared = await outputs();
    const started = await f.start('anthropic', true);
    assert.equal(started.workflow.initialBranch, 'scout_task');
    const driver = await fixtureDriver(f, started, async (request) => {
      if (request.task.kind === 'novelty') {
        assert.equal(
          driver.events.some((event) => event.kind === 'selected'),
          false
        );
        assert(
          !driver
            .output()
            .includes(shared.scout.outcome.kind === 'candidate' ? shared.scout.outcome.candidate.title : '')
        );
        assert(await f.db.collectionOf(f.store, 'problem_versions').findOne({ _id: request.task.problemVersionId }));
      }
      return { research: shared.forTask(request) };
    });
    let preparations = 0;
    driver.view.continueSearch = async () => {
      throw new Error('Positive novelty must never prompt.');
    };
    const result = await selectTarget(driver.execution, driver.view, f.signal, async (workspace, workflow, signal) => {
      preparations++;
      assert.equal(driver.events.at(-1)?.kind, 'selected');
      assert.match(
        driver.output(),
        /No credible exact-scope resolution found in the bounded checked sources\. This permits an attempt; it does not certify novelty or open status\. Starting the initial solve with OpenAI and Anthropic now\./
      );
      await fs.access(`${workspace.root}/.ch/manifest.json`);
      const task = workflow.tasks[0]!;
      assert.equal(task.kind, 'solve_preparation');
      const prepared = await driver.execution.execute(task.id, taskUserInput(task), signal);
      const next = await driver.execution.deliver(prepared.prepared, prepared.outcome, signal);
      assert.equal(next.phase, 'solving');
      return workspace.root;
    });
    assert.equal(result.state, 'selected');
    assert.equal(preparations, 1);
    assert.deepEqual(
      driver.calls.map((request) => request.task.kind),
      ['scout', 'novelty', 'solve_preparation']
    );
    assert(driver.calls.every((request) => request.task.model.provider === 'anthropic'));
    assert.equal(driver.events.filter((event) => event.kind === 'selected').length, 1);
    assert.match(driver.output(), /In plain language:/);
    assert.match(driver.output(), /Technical statement:/);
    assert.match(driver.output(), /retrieving sources/);
    assert(!driver.output().includes('SYNTHETIC private preparation'));
  });
});

test('real Fastify/Mongo: normalized source URLs complete search while original responses remain privately recoverable', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const shared = await outputs();
    const started = await f.start();
    const raw = 'HTTPS://EXAMPLE.ORG:443';
    const driver = await fixtureDriver(f, started, async (request) => {
      const research = shared.forTask(request);
      const result = research.result;
      if ('retrieval' in result) result.retrieval.sources[0]!.url = raw;
      if (result.kind === 'scout' && result.outcome.kind === 'candidate')
        result.outcome.candidate.sources[0]!.url = raw;
      return { research };
    });
    const selected = await selectTarget(
      driver.execution,
      driver.view,
      f.signal,
      async (_workspace, workflow) => workflow
    );
    assert.equal(selected.state, 'selected');
    assert.deepEqual(
      driver.calls.map((request) => request.task.kind),
      ['scout', 'novelty']
    );
    const completions = f.exchanges.filter((exchange: any) => exchange.path.endsWith('/complete'));
    assert.equal(completions.length, 2);
    for (const completion of completions) {
      assert.equal(completion.status, 200);
      assert.equal(completion.body.output.retrieval.sources[0].url, 'https://example.org/');
      if (completion.body.output.kind === 'scout')
        assert.equal(completion.body.output.outcome.candidate.sources[0].url, 'https://example.org/');
    }
    const inventory = await started.transfer.recover(f.signal);
    let captures = 0;
    for (const entry of inventory.entries) {
      if (entry.kind !== 'upload' || entry.purpose !== 'private_input') continue;
      const bytes = await started.transfer.store.read(inventory.files[entry.artifact.id]!);
      if (bytes.toString().includes(raw)) captures++;
    }
    assert(captures >= 2, 'both original raw API responses remain recoverable from private server evidence');
    assert.deepEqual((await driver.execution.sync(f.signal)).failures, []);
    assert.equal(driver.calls.length, 2);
  });
});

test('real Fastify/Mongo: existing target still requires fresh novelty on the default OpenAI provider', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const shared = await outputs();
    const first = await f.start();
    const seed = await fixtureDriver(f, first, async (request) => ({ research: shared.forTask(request) }));
    const task = first.workflow.tasks[0];
    const found = await seed.execution.execute(task.id, taskUserInput(task), f.signal);
    await seed.execution.deliver(found.prepared, found.outcome, f.signal);
    const control = await first.session.authority(f.signal);
    await f.service.call(
      'pause',
      { workflowId: first.workflow.id },
      {
        ...f.mutation(),
        workflowRevision: control.workflowRevision,
        lease: control.lease,
        reason: 'participant_interrupted',
      },
      f.login.receipt,
      f.signal
    );
    const started = await f.start('openai', true);
    assert.equal(started.workflow.initialBranch, 'existing_target');
    assert.equal(started.workflow.targetCard, null);
    const driver = await fixtureDriver(f, started, async (request) => {
      assert.equal(request.task.kind, 'novelty');
      assert(!driver.events.some((event) => event.kind === 'selected'));
      return { research: shared.forTask(request) };
    });
    driver.view.continueSearch = async () => {
      throw new Error('No positive novelty confirmation.');
    };
    let handoffs = 0;
    const result = await selectTarget(driver.execution, driver.view, f.signal, async () => {
      handoffs++;
    });
    assert.equal(result.state, 'selected');
    assert.equal(handoffs, 1);
    assert.equal(driver.calls.length, 1);
    assert.equal(driver.calls[0]!.task.model.provider, 'openai');
  });
});

for (const verdict of ['prior_resolution_found', 'check_incomplete'] as const)
  test(`real Fastify/Mongo: ${verdict}, duplicate and no candidate consume only three cycles; resume stays at limit`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const shared = await outputs();
      const started = await f.start();
      const driver = await fixtureDriver(f, started, async (request) => {
        const research = shared.forTask(request);
        if (research.result.kind === 'novelty') {
          research.result.verdict = verdict;
          research.result.retrieval = {
            ...research.result.retrieval,
            sources: research.result.retrieval.sources.map((source) => ({ ...source, matchesExactStatement: true })),
          };
        } else if (research.result.kind === 'scout') {
          const cycle = (await started.session.entry()).workflow!.cycles.consumed;
          if (cycle === 3 || cycle > 3)
            research.result.outcome = { kind: 'no_target', reason: 'SYNTHETIC no candidate in this cycle.' };
          // Cycle two deliberately returns the same candidate: server-owned dedupe rejects it.
        }
        return { research };
      });
      const forbidden = async () => {
        throw new Error('Rejected/duplicate/incomplete targets cannot start solving.');
      };
      let result = await selectTarget(driver.execution, driver.view, f.signal, forbidden);
      assert.equal(result.state, 'limit');
      assert.deepEqual((await started.session.entry()).workflow!.cycles, { consumed: 3, allowed: 3 });
      assert(driver.events.some((event) => event.kind === 'outcome' && event.outcome === verdict));
      assert(driver.events.some((event) => event.kind === 'outcome' && event.outcome === 'not_selected'));
      assert(driver.events.some((event) => event.kind === 'outcome' && event.outcome === 'no_target'));
      assert.equal((await started.session.entry()).workspace, null);
      assert(!driver.events.some((event) => event.kind === 'selected'));
      const count = driver.calls.length;
      result = await selectTarget(driver.execution, driver.view, f.signal, forbidden);
      assert.equal(result.state, 'limit');
      assert.equal(driver.calls.length, count);
      assert.equal(f.exchanges.filter((exchange: any) => exchange.path.endsWith('/continue-search')).length, 0);
      let prompts = 0;
      driver.view.continueSearch = async () => ++prompts === 1;
      result = await selectTarget(driver.execution, driver.view, f.signal, forbidden);
      assert.equal(result.state, 'limit');
      assert.deepEqual((await started.session.entry()).workflow!.cycles, { consumed: 6, allowed: 6 });
      assert.equal(driver.calls.length, count + 3);
      assert.equal(prompts, 2);
    });
  });

test('real Fastify/Mongo: retrieval failure, capacity and transport pause the same cycle without reveal or solve', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const shared = await outputs();
    for (const mode of ['tool_error', 'no_retrieval', 'capacity', 'transport']) {
      const started = await f.start();
      const driver = await fixtureDriver(f, started, async (request) => {
        if (mode === 'transport') throw new Error('Synthetic provider disconnect.');
        if (mode === 'capacity')
          return new Response(
            JSON.stringify({
              type: 'error',
              error: { type: 'billing_error', message: 'Synthetic insufficient quota.' },
            }),
            { status: 400 }
          );
        return { research: shared.forTask(request), mode };
      });
      driver.view.continueSearch = async () => {
        throw new Error('Failure cannot spend another cycle.');
      };
      try {
        const result = await selectTarget(driver.execution, driver.view, f.signal, async () => {
          throw new Error('Failure cannot solve.');
        });
        assert.equal(result.state, 'halted');
      } catch (error) {
        // An aborted stream can retain a quarantined raw tail. Its explicit archive
        // warning must propagate even though the server acknowledged the failure.
        assert(error instanceof QuarantinedEvidenceError, `${mode}: ${String(error)}`);
        assert((await started.session.entry()).executions.some((value: any) => value.quarantinedCapture));
      }
      const workflow = (await started.session.entry()).workflow!;
      assert.equal(workflow.status, 'paused');
      assert.deepEqual(workflow.cycles, { consumed: 1, allowed: 3 });
      assert.equal(workflow.targetCard, null);
      assert.equal(driver.calls.length, 1);
      assert(!driver.events.some((event) => event.kind === 'selected' || event.kind === 'outcome'));
    }
  });
});

test('real Fastify/Mongo: private echoes rejected during delivery never become terminal selection verdicts', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const shared = await outputs();
    for (const role of ['scout', 'novelty'] as const) {
      const started = await f.start();
      const driver = await fixtureDriver(f, started, async (request) => {
        const research = shared.forTask(request);
        if (role === 'scout' && research.result.kind === 'scout')
          research.result.outcome = { kind: 'no_target', reason: request.user };
        if (role === 'novelty' && research.result.kind === 'novelty') {
          research.result.verdict = 'prior_resolution_found';
          research.result.explanation = request.user;
          research.result.retrieval = {
            ...research.result.retrieval,
            sources: research.result.retrieval.sources.map((source) => ({ ...source, matchesExactStatement: true })),
          };
        }
        return { research };
      });
      driver.view.continueSearch = async () => {
        throw new Error('Rejected private echoes cannot authorize another cycle.');
      };
      const result = await selectTarget(driver.execution, driver.view, f.signal, async () => {
        throw new Error('Rejected output cannot start solving.');
      });
      assert.equal(result.state, 'halted');
      const entry = await started.session.entry();
      const last = entry.executions.at(-1)!;
      assert.equal(last.state, 'returned', 'the provider returned a locally valid parsed result');
      assert.equal(entry.workflow!.status, 'paused');
      assert.equal(entry.workflow!.pauseReason, 'provider_failure');
      assert.equal(entry.workflow!.cycles.consumed, 1);
      assert(
        entry.operations.some(
          (operation: any) =>
            operation.label === `failure:${last.clientExecutionId}` && operation.state === 'acknowledged'
        )
      );
      assert(!entry.operations.some((operation: any) => operation.label === `complete:${last.clientExecutionId}`));
      assert(!driver.events.some((event) => event.kind === 'outcome' || event.kind === 'selected'));
      assert(!/earlier resolution|No candidate returned|did not select/.test(driver.output()));
      assert.equal(driver.calls.length, role === 'scout' ? 1 : 2);
    }
  });
});

test('real Fastify/Mongo: accepted scout followed by a policy pause is not a rejected candidate', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const shared = await outputs();
    const started = await f.start();
    const driver = await fixtureDriver(f, started, async (request) => {
      assert.equal(request.task.kind, 'scout');
      // Fault injection touches only this fixture's isolated synthetic database.
      await f.db.collectionOf(f.store, 'local_policy_selectors').deleteOne({ _id: 'novelty' });
      return { research: shared.forTask(request) };
    });
    const result = await selectTarget(driver.execution, driver.view, f.signal, async () => {
      throw new Error('Unavailable novelty cannot solve.');
    });
    assert.equal(result.state, 'halted');
    const entry = await started.session.entry();
    assert.equal(entry.workflow!.status, 'paused');
    assert.equal(entry.workflow!.pauseReason, 'unsupported_capability');
    assert.equal(entry.workflow!.cycles.consumed, 1);
    assert.equal(driver.calls.length, 1);
    const saved = await f.db
      .collectionOf(f.store, 'local_search_outcomes')
      .findOne({ workflowId: started.workflow.id });
    assert.equal(saved.outcome, 'accepted');
    assert(await f.db.collectionOf(f.store, 'problems').findOne({ _id: saved.problemId }));
    assert(!driver.events.some((event) => event.kind === 'outcome' || event.kind === 'selected'));
    assert(!/did not select|No candidate returned/.test(driver.output()));
  });
});

test('real Fastify/Mongo: no-target message survives next-cycle selection of an existing target', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const shared = await outputs();
    const first = await f.start();
    const seed = await fixtureDriver(f, first, async (request) => ({ research: shared.forTask(request) }));
    const found = await seed.execution.execute(
      first.workflow.tasks[0].id,
      taskUserInput(first.workflow.tasks[0]),
      f.signal
    );
    const seeded = await seed.execution.deliver(found.prepared, found.outcome, f.signal);
    const control = await first.session.authority(f.signal);
    await f.service.call(
      'pause',
      { workflowId: first.workflow.id },
      {
        ...f.mutation(),
        workflowRevision: control.workflowRevision,
        lease: control.lease,
        reason: 'participant_interrupted',
      },
      f.login.receipt,
      f.signal
    );
    const problemId = seeded.selection!.problemId;
    await f.db.collectionOf(f.store, 'problems').updateOne({ _id: problemId }, { $set: { catalogState: 'hidden' } });
    const started = await f.start();
    assert.equal(started.workflow.initialBranch, 'scout_task');
    const driver = await fixtureDriver(f, started, async (request) => {
      const research = shared.forTask(request);
      if (research.result.kind === 'scout') {
        await f.db
          .collectionOf(f.store, 'problems')
          .updateOne({ _id: problemId }, { $set: { catalogState: 'active' } });
        research.result.outcome = { kind: 'no_target', reason: 'SYNTHETIC no candidate in this cycle.' };
      } else {
        assert.equal((await started.session.entry()).workflow!.cycles.consumed, 2);
        assert.equal(request.task.problemVersionId, seeded.selection!.versionId);
        assert(driver.events.some((event) => event.kind === 'outcome' && event.outcome === 'no_target'));
      }
      return { research };
    });
    const result = await selectTarget(driver.execution, driver.view, f.signal, async () => {});
    assert.equal(result.state, 'selected');
    assert.equal(driver.events.filter((event) => event.kind === 'outcome' && event.outcome === 'no_target').length, 1);
    assert(!driver.events.some((event) => event.kind === 'outcome' && event.outcome === 'not_selected'));
    assert.deepEqual(
      driver.calls.map((request) => request.task.kind),
      ['scout', 'novelty']
    );
  });
});

for (const provider of ['openai', 'anthropic'] as const)
  test(`real Fastify/Mongo: ${provider} native novelty without retrieval remains failed after restart`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const started = await f.start(provider, false, 'subscription');
      const bin = path.join(f.scratch, 'native');
      await fs.mkdir(bin, { mode: 0o700 });
      for (const name of ['codex', 'claude']) {
        await fs.copyFile(new URL('../fixtures/native-provider.mjs', import.meta.url), path.join(bin, name));
        await fs.chmod(path.join(bin, name), 0o700);
      }
      await fs.copyFile(
        new URL('../fixtures/research-output.mjs', import.meta.url),
        path.join(bin, 'research-output.mjs')
      );
      await fs.writeFile(path.join(bin, 'package.json'), '{"type":"module"}');
      await fs.writeFile(
        path.join(bin, 'scenario.json'),
        JSON.stringify({
          mode: 'success',
          roleModes: { novelty: 'no_retrieval' },
          outputs: (await researchFixtures()).outputs,
        })
      );
      const execution = new TaskExecution(
        started.transfer,
        (_task, root) =>
          new SubscriptionExecutor({
            root,
            env: { PATH: process.env.PATH, HOME: f.scratch },
            binaries: { codex: path.join(bin, 'codex'), claude: path.join(bin, 'claude') },
          })
      );
      const scout = started.workflow.tasks[0]!;
      assert.equal(scout.kind, 'scout');
      const found = await execution.execute(scout.id, taskUserInput(scout), f.signal);
      assert.equal(found.outcome.failure, null);
      const next = await execution.deliver(found.prepared, found.outcome, f.signal);
      const novelty = next.tasks[0]!;
      assert.equal(novelty.kind, 'novelty');
      const checked = await execution.execute(novelty.id, taskUserInput(novelty), f.signal);
      assert.equal(checked.outcome.failure, 'unsupported_capability');
      assert.equal(checked.outcome.research?.result.kind, 'novelty');
      assert.equal(checked.outcome.state, 'returned');
      const original = started.session;
      // Crash before delivery, then recover retained bytes through a fresh journal/session.
      await f.restart();
      const session = new ResearchSession(
        new Journal(original.journal.root),
        f.service,
        original.accountId,
        original.receipt,
        original.invocationId
      );
      const recovered = new TaskExecution(new EvidenceTransfer(session, started.transfer.store), () => {
        throw new Error('Retained terminal evidence must never redispatch a provider.');
      });
      const synced = await recovered.sync(f.signal);
      assert.deepEqual(synced.failures, []);
      const entry = await session.entry();
      const local = entry.executions.find((value) => value.taskId === novelty.id)!;
      assert(local.inputs?.[0]?.receipt);
      assert(local.dispatch);
      assert(
        entry.operations?.some(
          (value) => value.label === `failure:${local.clientExecutionId}` && value.state === 'acknowledged'
        )
      );
      assert(!entry.operations?.some((value) => value.label === `complete:${local.clientExecutionId}`));
      assert(entry.uploads.some((value) => value.label?.includes(`capture:${local.clientExecutionId}`)));
      const events: SelectionEvent[] = [];
      const result = await selectTarget(
        recovered,
        {
          async event(event) {
            events.push(event);
          },
          async continueSearch() {
            throw new Error('No new search consent.');
          },
        },
        f.signal,
        async () => {
          throw new Error('No target reveal or solve without fresh novelty.');
        }
      );
      assert.equal(result.state, 'halted');
      assert(!events.some((event) => event.kind === 'selected'));
      assert.equal(entry.workflow?.targetCard, null);
      await recovered.sync(f.signal);
      const audit = (await fs.readFile(path.join(bin, 'audit.ndjson'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        audit.filter((row) => row.kind === 'dispatch').map((row) => row.role),
        ['scout', 'novelty']
      );
    });
  });
