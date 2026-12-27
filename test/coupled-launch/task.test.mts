// One go-v2 task from instructions to an acknowledged delivery, against the pinned go-v2.1 server and the
// synthetic native executables. No provider is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { completionRecordSchema, failureRecordSchema, researchContractRevision } from '@coldharvest/contracts/go-v2';
import { LaunchServiceError } from '../../src/launch/service.ts';
import { LaunchTaskError, runLaunchTask, type LaunchTaskOptions } from '../../src/launch/task.ts';
import { SubscriptionExecutor } from '../../src/providers/subscription.ts';
import { ProviderError } from '../../src/providers/types.ts';
import { withLaunchCoupled, type LaunchFixture } from '../helpers/launch-coupled.mts';
import { launchOutput, nativeBinaries, rankedScout, writeUsageReport } from '../helpers/launch-native.mts';

async function running(f: LaunchFixture) {
  const started = await f.start('go');
  const native = await nativeBinaries(f.scratch);
  const executionsRoot = path.join(f.scratch, 'executions');
  const options: LaunchTaskOptions = {
    session: started.session,
    transfer: started.transfer,
    executor: new SubscriptionExecutor({
      root: executionsRoot,
      env: native.env,
      binaries: native.binaries,
      reserveSpace: native.reserveSpace,
      timeoutMs: 10000,
    }),
    executionsRoot,
    scope: f.signal,
    interrupt: f.signal,
  };
  const scout = started.workflow.tasks.find((task) => task.role === 'scout')!;
  return { ...started, native, options, scout };
}
/**
 * Client-go S (go-v2.25): a menu scout may retrieve only for rows that lack a statement or locator. These menus lack
 * locators, so the scout's retrieval (and the evidence rules that need it) apply.
 */
const retrievingMenu = { inventoryOverrides: (base: any) => ({ edition: { ...base.edition, locator: null } }) };
/**
 * Client-go S (go-v2.25): a menu scout's retrieval allowance is a maximum, so the role that must rest on retrieved
 * evidence is the novelty screen. A delivered scout leaves its first candidate's screen to run.
 */
async function screening(f: LaunchFixture) {
  const started = await running(f);
  await started.native.setScenario({ research: rankedScout(2) });
  const scouted = await runLaunchTask(started.options, started.scout.id);
  assert.equal(scouted?.delivered, 'complete');
  const screen = scouted!.workflow.tasks.find((header) => header.role === 'novelty')!;
  const output = { ...launchOutput('novelty'), targetVersionId: screen.targetVersionId };
  return { ...started, screen, output };
}
const posts = (f: LaunchFixture, suffix: string) =>
  f.exchanges.filter((exchange) => exchange.method === 'POST' && exchange.path.endsWith(suffix));

test('a scout is prepared, dispatched, run and delivered; its screen follows and passes', async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const { native, options, scout, session, transfer } = await running(f);
      // Several tool round trips: the harness sends many model requests, ColdHarvest issued one. Client-go S (go-v2.25):
      // the menu's rows have no locator, so the scout may retrieve, at most 3 times.
      await native.setScenario({ research: rankedScout(2), actions: ['search', 'fetch', 'search'] });
      const result = await runLaunchTask(options, scout.id);
      assert.equal(result?.delivered, 'complete');
      assert.deepEqual([result?.observation.requests, result?.observation.toolCalls], [1, 3]);
      assert.equal(result?.disposition, 'adopted');
      assert.deepEqual(result?.issues, []);
      // R5: both ranked candidates were saved, and the first is being screened.
      assert.deepEqual(
        result!.workflow.ranked?.candidates.map((candidate) => candidate.state),
        ['screening', 'pending']
      );
      assert.equal(result!.workflow.calls.byRole.scout, 1);
      // The exact prepared input was registered before dispatch, and again as the physical request.
      const task = await session.task(scout.id, f.signal);
      assert.equal(task.state, 'returned');
      const input = JSON.parse((await transfer.download(task.input!.artifact, f.signal)).toString());
      assert.equal(input.adapter, 'codex-app-server');
      assert.equal(typeof input.system, 'string');
      assert.equal(posts(f, '/request-inputs').length, 1);
      // The delivery record names the output artifact, the observation and shape-only evidence.
      const record = (await session.entry()).uploads.find((upload) => upload.label.endsWith(':complete'))!;
      const completion = await transfer.json(record.artifact!, completionRecordSchema, f.signal);
      assert.equal(completion.observation.outputSource, 'final_envelope');
      assert.equal(completion.observation.adapter, 'native-cli');
      assert.equal(completion.evidenceArtifactIds.length, 1);
      const evidence = (await session.entry()).uploads.find((upload) => upload.label.startsWith('evidence:'))!;
      const summary = JSON.parse((await transfer.download(evidence.artifact!, f.signal)).toString());
      assert.equal(summary.format, 'launch-execution-evidence-v1');
      assert(
        summary.captures.every(
          (capture: Record<string, unknown>) => Object.keys(capture).sort().join() === 'byteLength,name,sha256'
        )
      );
      assert(!JSON.stringify(summary).includes(f.scratch));
      // #110: the accepted delivery is followed by its private telemetry, stored only in the secrets database.
      assert.ok(posts(f, '/telemetry').length >= 2);
      const telemetry = f.collection('execution_telemetry');
      assert.equal(telemetry.dbName, f.store.target.secrets);
      const [stored, ...others] = await telemetry.find().toArray();
      assert.deepEqual(others, []);
      assert.equal(stored.taskId, scout.id);
      assert.equal(stored.contractRevision, researchContractRevision);
      assert.equal(stored.harness.name, 'codex');
      assert.equal(stored.toolCalls.observed, 3);
      const calls = await f.collection('telemetry_tool_calls').find({ executionId: stored.executionId }).toArray();
      assert.equal(calls.length, stored.toolCalls.observed - stored.toolCalls.omitted);
      assert.equal(
        await f.collection('telemetry_responses').countDocuments({ executionId: stored.executionId }),
        stored.responses.observed - stored.responses.omitted
      );
      assert(!JSON.stringify([stored, calls]).includes(f.scratch));
      // A settled task is not run again.
      assert.equal(await runLaunchTask(options, scout.id), null);
      assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 1);

      const screen = result!.workflow.tasks.find((header) => header.role === 'novelty')!;
      await native.setScenario({ research: { ...launchOutput('novelty'), targetVersionId: screen.targetVersionId } });
      const screened = await runLaunchTask(options, screen.id);
      assert.equal(screened?.delivered, 'complete');
      assert.equal(screened!.workflow.ranked?.candidates[0]!.state, 'passed');
      assert.notEqual(screened!.workflow.runId, null);
    },
    retrievingMenu
  );
});

test('an output the contract refuses is delivered as a settled failure with its paths and rules', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session, transfer } = await running(f);
    const invalid = rankedScout(1);
    delete invalid.retrieval;
    invalid.outcome.candidates[0].title = 'SECRET returned text';
    await native.setScenario({ research: invalid });
    const result = await runLaunchTask(options, scout.id);
    assert.equal(result?.delivered, 'failure');
    assert.deepEqual(result?.issues, [{ path: 'retrieval', rule: 'invalid_type' }]);
    assert.equal(result?.settlement?.cause, 'output_contract');
    assert.equal(result?.settlement?.check, 'field_shape');
    const task = await session.task(scout.id, f.signal);
    assert.equal(task.state, 'failed');
    assert.deepEqual(task.settlement.validationIssues, [{ path: 'retrieval', rule: 'invalid_type' }]);
    const record = (await session.entry()).uploads.find((upload) => upload.label.endsWith(':failure'))!;
    const failure = await transfer.json(record.artifact!, failureRecordSchema, f.signal);
    assert.equal(failure.settlement.state, 'failed');
    // Nothing of the refused output reaches the service.
    const uploaded = await Promise.all(
      (await session.entry()).uploads
        .filter((upload) => !upload.label.startsWith('input:') && !upload.label.startsWith('request:'))
        .map(async (upload) => (await transfer.download(upload.artifact!, f.signal)).toString())
    );
    assert(!uploaded.join('\n').includes('SECRET'));
    // The search goes on: a definite scout failure spends its cycle and the next scout is allocated.
    assert.equal(result!.workflow.status, 'active');
  });
});

test('a delivery whose reply is lost is replayed, and a restarted client delivers a retained output', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session } = await running(f);
    await native.setScenario({ research: rankedScout(1) });
    f.loseNext((exchange) => exchange.method === 'POST' && exchange.path.endsWith('/complete'));
    await assert.rejects(runLaunchTask(options, scout.id), /Synthetic lost response/);
    // The provider ran once; the journal holds the returned execution and the pending delivery.
    const held = (await session.entry()).executions.find((execution) => execution.taskId === scout.id)!;
    assert.deepEqual([held.state, held.delivered, held.outputFile], ['returned', null, 'outcome.json']);
    // The service had adopted the first request. The journaled delivery is replayed under its own key, the
    // service answers with the same receipt, and the journal records the acknowledgment.
    const replayed = await runLaunchTask(options, scout.id);
    assert.deepEqual([replayed?.delivered, replayed?.disposition], ['complete', 'adopted']);
    assert.equal((await session.task(scout.id, f.signal)).state, 'returned');
    assert.equal(
      (await session.entry()).executions.find((execution) => execution.taskId === scout.id)!.delivered,
      'complete'
    );
    assert.equal(await runLaunchTask(options, scout.id), null);
    assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 1);
  });
});

test('a session that expires while the provider runs keeps the output, which is delivered after login', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session } = await running(f);
    await native.setScenario({ research: rankedScout(1) });
    // The session expires while the provider runs: every later service request is refused.
    const original = options.executor.dispatchLaunch.bind(options.executor);
    options.executor.dispatchLaunch = async (...args) => {
      const outcome = await original(...args);
      await f.collection('sessions').updateMany({}, [{ $set: { validUntil: { $add: ['$lastUsedAt', 1] } } }]);
      f.advance(1000);
      return outcome;
    };
    await assert.rejects(
      runLaunchTask(options, scout.id),
      (error: unknown) => (error as { code?: string }).code === 'AUTH_EXPIRED'
    );
    const held = (await session.entry()).executions.find((execution) => execution.taskId === scout.id)!;
    assert.deepEqual([held.state, held.delivered], ['returned', null]);
    assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 1);
    // `ch login` replaces the receipt; the retained output is delivered without another provider run.
    session.receipt = (await f.login()).receipt;
    const result = await runLaunchTask(options, scout.id);
    assert.equal(result?.delivered, 'complete');
    assert.equal(result?.disposition, 'adopted');
    assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 1);
  });
});

test('a failure delivery interrupted after its record was uploaded is sent again as the same bytes', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session } = await running(f);
    const invalid = rankedScout(1);
    delete invalid.retrieval;
    await native.setScenario({ research: invalid });
    // The record is uploaded and journaled; the failure request itself never reaches the service.
    f.failBefore((exchange) => exchange.method === 'POST' && exchange.path.endsWith('/failure'));
    await assert.rejects(runLaunchTask(options, scout.id), /Synthetic interruption/);
    const record = (await session.entry()).uploads.find((upload) => upload.label.endsWith(':failure'))!;
    assert.equal(record.finalized, true);
    f.failBefore(null);
    f.advance(5000);
    const result = await runLaunchTask(options, scout.id);
    assert.equal(result?.delivered, 'failure');
    assert.equal(result?.settlement?.state, 'failed');
    const again = (await session.entry()).uploads.filter((upload) => upload.label.endsWith(':failure'));
    assert.deepEqual(
      again.map((upload) => upload.sha256),
      [record.sha256]
    );
    assert.equal((await session.task(scout.id, f.signal)).state, 'failed');
  });
});

test('a provider the wall clock stopped settles as a confirmed local stop and is retried once (R4)', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session } = await running(f);
    // go-v2.14 (#93): each scout says what its instructions pin about its source, an adopted retry too.
    const sources: unknown[] = [];
    options.events = (event) => void (event.kind === 'source' && sources.push(event.source));
    // #157: a GO ranks the fixture's seed inventory menu.
    const searched = { mode: 'inventory', entries: 4 };
    await native.setScenario({ mode: 'hang' });
    options.executor = new SubscriptionExecutor({
      root: options.executionsRoot,
      env: native.env,
      binaries: native.binaries,
      reserveSpace: native.reserveSpace,
      timeoutMs: 500,
    });
    const result = await runLaunchTask(options, scout.id);
    assert.equal(result?.delivered, 'failure');
    assert.deepEqual([result?.settlement?.state, result?.settlement?.localStop?.outputCaptured], ['failed', false]);
    const task = await session.task(scout.id, f.signal);
    assert.equal(task.state, 'failed');
    // The process ended before the task's own deadline with nothing captured: the service allocates
    // attempt 2 in the same slot.
    const retry = result!.workflow.tasks.find((header) => header.role === 'scout' && header.id !== scout.id)!;
    assert.equal((await session.task(retry.id, f.signal)).retryOfTaskId, scout.id);
    // Attempt 2 arrives ready with attempt 1's accepted input. The harness changed version in between; the
    // accepted preparation is adopted unchanged and the retry runs.
    options.executor = new SubscriptionExecutor({
      root: options.executionsRoot,
      env: native.env,
      binaries: native.binaries,
      reserveSpace: native.reserveSpace,
      timeoutMs: 10000,
    });
    await native.setScenario({ research: rankedScout(1), codexVersion: '0.999.0' });
    const retried = await runLaunchTask(options, retry.id);
    assert.deepEqual([retried?.delivered, retried?.disposition], ['complete', 'adopted']);
    assert.deepEqual(sources, [searched, searched], 'the adopted preparation still names its source');
    const attempts = (await session.entry()).executions.map((execution) => execution.taskId);
    assert.deepEqual(attempts, [scout.id, retry.id]);
    const accepted = (await session.task(retry.id, f.signal)).input!.artifact.sha256;
    assert.equal(accepted, (await session.task(scout.id, f.signal)).input!.artifact.sha256);
  });
});

test('a valid answer that arrived as a limit was crossed is delivered as a completion (R2c)', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout } = await running(f);
    await native.setScenario({ research: rankedScout(1) });
    // The harness finished with a valid output just as the wall clock ran out: the receipt states both.
    const original = options.executor.dispatchLaunch.bind(options.executor);
    options.executor.dispatchLaunch = async (...args) => ({ ...(await original(...args)), failure: 'timeout' });
    const result = await runLaunchTask(options, scout.id);
    assert.deepEqual([result?.delivered, result?.disposition], ['complete', 'adopted']);
  });
});

test('an accepted submission is delivered although the harness then went away before its terminal frame (R6)', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session, transfer } = await running(f);
    const output = rankedScout(1);
    // The model submitted, the tool accepted, and the harness exited without a terminal frame.
    await native.setScenario({ research: output, submissions: [output], omitTerminal: true });
    const result = await runLaunchTask(options, scout.id);
    assert.deepEqual(
      [result?.delivered, result?.disposition],
      ['complete', 'adopted'],
      JSON.stringify(result?.settlement)
    );
    assert.deepEqual(
      [result!.observation.outputSource, result!.observation.submissions],
      ['submit', { calls: 1, accepted: 1, rejected: 0 }]
    );
    assert.equal((await session.task(scout.id, f.signal)).state, 'returned');
    const record = (await session.entry()).uploads.find((upload) => upload.label.endsWith(':complete'))!;
    assert.equal(
      (await transfer.json(record.artifact!, completionRecordSchema, f.signal)).observation.outputSource,
      'submit'
    );
  });
});

test('an accepted submission is delivered whatever ended the session afterwards, except a session that was not the authorized one (R6)', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout } = await running(f);
    const output = rankedScout(1);
    await native.setScenario({ research: output, submissions: [output] });
    // A provider error in the request after the acceptance, reported in an orderly terminal frame.
    const original = options.executor.dispatchLaunch.bind(options.executor);
    options.executor.dispatchLaunch = async (...args) => ({
      ...(await original(...args)),
      state: 'interrupted',
      failure: 'allowance_exhausted',
    });
    const result = await runLaunchTask(options, scout.id);
    assert.deepEqual(
      [result?.delivered, result?.disposition],
      ['complete', 'adopted'],
      JSON.stringify(result?.settlement)
    );
    assert.equal(result!.observation.outputSource, 'submit');
  });
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout } = await running(f);
    const output = rankedScout(1);
    await native.setScenario({ research: output, submissions: [output] });
    // Another model answered: the accepted output is not that of the authorized session.
    const original = options.executor.dispatchLaunch.bind(options.executor);
    options.executor.dispatchLaunch = async (...args) => ({
      ...(await original(...args)),
      state: 'interrupted',
      failure: 'model_rollback',
    });
    const result = await runLaunchTask(options, scout.id);
    assert.equal(result?.delivered, 'failure');
  });
});

test('an accepted submission with no successful retrieval behind it is never a completion (R6)', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, screen, output, session } = await screening(f);
    // The screen's only search failed; the tool accepted a schema-valid answer; the session ended in success.
    await native.setScenario({ research: output, submissions: [output], failedCalls: [0] });
    const result = await runLaunchTask(options, screen.id);
    assert.equal(result?.delivered, 'failure', JSON.stringify(result?.settlement));
    assert.equal(result!.observation.outputSource, null);
    assert.notEqual((await session.task(screen.id, f.signal)).state, 'returned');
  });
});

test('without an accepted submission the same disconnect is not a completion', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout } = await running(f);
    await native.setScenario({ research: rankedScout(1), omitTerminal: true });
    const result = await runLaunchTask(options, scout.id);
    assert.notEqual(result?.delivered, 'complete');
  });
});

/** #193: an account with only a Claude subscription, so its scout runs on Claude Code, whose notices name requests. */
const claudeOnly = { routes: [{ provider: 'anthropic' as const, mode: 'subscription' as const }] };

test('#193: a refused task keeps its request ID in the private receipt; its uploads state only the category', async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const { native, options, scout, session, transfer } = await running(f);
      assert.equal((await session.task(scout.id, f.signal)).profile.model.provider, 'anthropic');
      const requestId = 'req_syntheticCoupledRefusal';
      await native.setScenario({ mode: 'refusal', refusalCategory: 'cryptanalysis', refusalRequestId: requestId });
      const result = await runLaunchTask(options, scout.id);
      assert.deepEqual([result?.delivered, result?.settlement?.cause], ['failure', 'provider_refusal']);
      assert.deepEqual(result?.refusal, { category: 'cryptanalysis' });
      const uploads = (await session.entry()).uploads.filter((upload) => upload.artifact);
      const evidence = uploads.findLast((upload) => upload.label.startsWith('evidence:'))!;
      const summary = JSON.parse((await transfer.download(evidence.artifact!, f.signal)).toString());
      assert.deepEqual(
        summary.refusals.map((refusal: { category: string }) => refusal.category),
        ['cryptanalysis']
      );
      // Nothing uploaded (public evidence, the failure record) names the request.
      for (const upload of uploads)
        assert(!(await transfer.download(upload.artifact!, f.signal)).toString().includes(requestId), upload.label);
      // go-v2.69: the failure record states the refusal (before any output) and names no request; the provider's
      // request IDs and explanation go only in the failure body, which the service keeps privately.
      const record = uploads.findLast((upload) => upload.label.endsWith(':failure'))!;
      const failure = await transfer.json(record.artifact!, failureRecordSchema, f.signal);
      assert.deepEqual(failure.refusal, { category: 'cryptanalysis', beforeOutput: true });
      assert.equal(failure.observation.providerRequestId, null);
      const body = f.exchanges.findLast(
        (exchange) => exchange.method === 'POST' && exchange.path === `/v2/tasks/${scout.id}/failure`
      )?.body;
      assert.deepEqual(body?.providerRequestIds, [requestId]);
      assert.equal(typeof body?.providerExplanation, 'string');
      // The private receipt on this machine keeps it.
      const receipts = (await fs.readdir(options.executionsRoot, { recursive: true })).filter(
        (name) => path.basename(name) === 'outcome.json'
      );
      const kept = await Promise.all(
        receipts.map(async (name) => JSON.parse(await fs.readFile(path.join(options.executionsRoot, name), 'utf8')))
      );
      assert(kept.some((value) => value.outcome?.launch?.refusalRequestIds?.includes(requestId)));
    },
    claudeOnly
  );
});

test('#193: a task whose model the plan refused says so, whatever cause closes it, for the command to record', async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const { native, options, scout, session } = await running(f);
      const model = (await session.task(scout.id, f.signal)).profile.model;
      assert.equal(model.provider, 'anthropic');
      await native.setScenario({ mode: 'model_not_found' });
      const result = await runLaunchTask(options, scout.id);
      assert.equal(result?.delivered, 'failure');
      // Only Mythos 5.2 closes the attempt as model_unavailable; the refusal is told either way.
      assert.equal(result?.settlement?.cause === 'model_unavailable', model.modelId === 'claude-mythos-5-2');
      assert.equal(result?.modelRefused, true);
      assert.equal(result?.refusal, undefined);
    },
    claudeOnly
  );
});

test('an answer the harness kept refusing but normalization accepts is delivered, with its corrections counted', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session, transfer } = await running(f);
    options.executor = new SubscriptionExecutor({
      root: options.executionsRoot,
      env: native.env,
      binaries: native.binaries,
      reserveSpace: native.reserveSpace,
      timeoutMs: 10000,
    });
    // The scout route of this fixture is Codex, which has no harness retry; a Claude Code screen shows it.
    await native.setScenario({ research: rankedScout(1) });
    const scouted = await runLaunchTask(options, scout.id);
    const screen = scouted!.workflow.tasks.find((header) => header.role === 'novelty')!;
    const task = await session.task(screen.id, f.signal);
    const answer = { ...launchOutput('novelty'), targetVersionId: screen.targetVersionId };
    await native.setScenario(
      task.profile.model.provider === 'anthropic'
        ? { structuredAttempts: Array.from({ length: 3 }, () => ({ input: JSON.stringify(answer), valid: false })) }
        : { research: answer, finalText: JSON.stringify(JSON.stringify(answer)) }
    );
    const result = await runLaunchTask(options, screen.id);
    assert.deepEqual([result?.delivered, result?.disposition], ['complete', 'adopted']);
    assert.deepEqual(result?.applied, [{ kind: 'json_string', path: '(root)' }]);
    assert.equal(result?.observation.harnessRetries, task.profile.model.provider === 'anthropic' ? 2 : 0);
    const record = (await session.entry()).uploads.findLast((upload) => upload.label.endsWith(':complete'))!;
    assert.equal((await transfer.json(record.artifact!, completionRecordSchema, f.signal)).output.kind, 'novelty');
  });
});

test('a lease scope that closes before the provider starts launches nothing', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session } = await running(f);
    await native.setScenario({ research: rankedScout(1) });
    const scope = new AbortController();
    // The scope closes as the request input is acknowledged, the last service step before the provider.
    f.loseNext((exchange) => {
      if (exchange.path.endsWith('/request-inputs')) scope.abort(new Error('Synthetic lease loss.'));
      return false;
    });
    await assert.rejects(runLaunchTask({ ...options, scope: scope.signal }, scout.id), /Synthetic lease loss/);
    assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 0);
    const held = (await session.entry()).executions.find((execution) => execution.taskId === scout.id)!;
    assert.equal(held.requests[0]?.started ?? false, false);
  });
});

test('a start prevented by a closed lease scope settles under its own cause and is retried by the service', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session } = await running(f);
    await native.setScenario({ research: rankedScout(1) });
    // The scope closes while the start is being journaled, the last step before the provider.
    const scope = new AbortController();
    const update = session.journal.update.bind(session.journal);
    session.journal.update = async (...args) => {
      await update(...args);
      if ((await session.entry()).executions.some((execution) => execution.requests[0]?.started))
        scope.abort(new Error('Synthetic lease loss.'));
    };
    // The delivery that follows is cancelled by the closed scope; the receipt stays retained.
    await assert.rejects(runLaunchTask({ ...options, scope: scope.signal }, scout.id));
    session.journal.update = update;
    // No provider ran, and the journaled start has its receipt.
    assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 0);
    const result = await runLaunchTask(options, scout.id);
    assert.equal(result?.delivered, 'failure');
    assert.deepEqual(
      [result?.settlement?.state, result?.settlement?.cause, result?.settlement?.localStop?.outputCaptured],
      ['failed', 'authority_lost_before_start', false]
    );
    // Not the participant's interrupt: the service allocates the one automatic retry.
    const retry = result!.workflow.tasks.find((header) => header.role === 'scout' && header.id !== scout.id)!;
    assert.equal((await session.task(retry.id, f.signal)).retryOfTaskId, scout.id);
  });
});

// R1c: the CH repair turn, on a harness with no structured-output retry of its own (Codex).
const refusedScout = () => {
  const invalid = structuredClone(rankedScout(1)) as Record<string, unknown>;
  delete invalid.retrieval;
  return JSON.stringify(invalid);
};

test('a refused output is corrected in a repair turn: a new session with no tools, under the same dispatch (R1c)', async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const { native, options, scout, session, transfer } = await running(f);
      // The first final message is refused by the contract; the repair session returns a valid one.
      await native.setScenario({ research: rankedScout(1), finalText: refusedScout() });
      const phases: string[] = [];
      options.events = (event) => void (event.kind === 'phase' && phases.push(event.phase));
      const result = await runLaunchTask(options, scout.id);
      assert.deepEqual(
        [result?.delivered, result?.disposition],
        ['complete', 'adopted'],
        JSON.stringify(result?.settlement)
      );
      assert.deepEqual(phases, ['preparing', 'dispatching', 'running', 'repairing', 'delivering']);
      // Two requests were issued, one of them a repair; nothing else was spent.
      const { observation } = result!;
      assert.deepEqual(
        [observation.requests, observation.repairTurns, observation.harnessRetries, observation.finalAnswerTurns],
        [2, 1, 0, 0]
      );
      assert.equal(observation.outputSource, 'final_envelope');
      // Both sessions' counts are in the one observation: the search ran once, in the first session.
      assert.equal(observation.searchCalls + observation.fetchCalls, 1);
      const rows = await native.audit();
      assert.equal(rows.filter((row) => row.kind === 'dispatch').length, 2);
      // The service journaled both request inputs, the second as a repair naming the failed check.
      const registered = posts(f, '/request-inputs').map((exchange) => [
        exchange.body.requestIndex,
        exchange.body.kind,
        exchange.body.failedCheck,
      ]);
      assert.deepEqual(registered, [
        [1, 'ordinary', null],
        [2, 'repair', 'field_shape'],
      ]);
      const execution = (await session.entry()).executions[0]!;
      assert.deepEqual(
        execution.requests.map((request) => [request.index, request.kind, request.started]),
        [
          [1, 'ordinary', true],
          [2, 'repair', true],
        ]
      );
      assert.deepEqual([execution.state, execution.delivered], ['returned', 'complete']);
      // The repair session was told what was wrong, by path and rule, and was given the refused output.
      const input = JSON.parse(
        (
          await transfer.download(
            (await session.entry()).uploads.find((upload) => upload.label.endsWith(':2'))!.artifact!,
            f.signal
          )
        ).toString()
      );
      assert.match(input.user, /Correction requested\./);
      assert.match(input.user, /retrieval: invalid_type/);
      // go-v2.25 (client-go S): the menu scout's acknowledged input names its submit-only mode and allowance.
      // go-v2.27: a menu scout's requests are the policy's scout budget (32), not the frontier's.
      assert.deepEqual(input.launch, {
        outputRole: 'scout',
        repairs: 1,
        requests: 32,
        submit: true,
        submitOnly: true,
        retrievalAllowance: 3,
        repair: 2,
      });
      assert.equal(input.retrieval, 'disabled');
      assert.equal((await session.task(scout.id, f.signal)).state, 'returned');
      // Nothing is run again for a settled task.
      assert.equal(await runLaunchTask(options, scout.id), null);
    },
    retrievingMenu
  );
});

test('repair turns stop when the shared allowance is spent, and the failure names the last refusal (R1c)', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session } = await running(f);
    const refused = refusedScout();
    await native.setScenario({
      research: rankedScout(1),
      finalText: refused,
      repairs: [{ finalText: refused }, { finalText: refused }, { finalText: refused }],
    });
    const result = await runLaunchTask(options, scout.id);
    assert.equal(result?.delivered, 'failure');
    assert.deepEqual([result!.settlement?.cause, result!.issues.length > 0], ['output_contract', true]);
    // The profile grants two corrections: three requests in all, never a fourth.
    assert.deepEqual([result!.observation.requests, result!.observation.repairTurns], [3, 2]);
    assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 3);
    assert.equal((await session.task(scout.id, f.signal)).state, 'failed');
  });
});

test('a repaired output whose delivery was lost is delivered by a later run, and no session runs again (R1c)', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session } = await running(f);
    await native.setScenario({ research: rankedScout(1), finalText: refusedScout() });
    // Both sessions ran; the completion never reached the service.
    f.failBefore((exchange) => exchange.method === 'POST' && exchange.path.endsWith('/complete'));
    await assert.rejects(runLaunchTask(options, scout.id), /Synthetic interruption/);
    f.failBefore(null);
    assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 2);
    const result = await runLaunchTask(options, scout.id);
    assert.deepEqual([result?.delivered, result?.disposition], ['complete', 'adopted']);
    assert.deepEqual([result!.observation.requests, result!.observation.repairTurns], [2, 1]);
    // The receipts of both sessions were read back; nothing was dispatched again.
    assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 2);
    assert.equal((await session.task(scout.id, f.signal)).state, 'returned');
  });
});

test('no repair turn follows a refused output that had no retrieval evidence behind it (R1c)', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, screen, output } = await screening(f);
    const dispatched = (await native.audit()).filter((row) => row.kind === 'dispatch').length;
    // The screen's only search failed: a session without tools could not make its output good.
    const refused = structuredClone(output) as Record<string, unknown>;
    delete refused.retrieval;
    await native.setScenario({ research: output, finalText: JSON.stringify(refused), failedCalls: [0] });
    const result = await runLaunchTask(options, screen.id);
    assert.equal(result?.delivered, 'failure');
    assert.deepEqual([result!.observation.requests, result!.observation.repairTurns], [1, 0]);
    assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, dispatched + 1);
  });
});

test('a repair start prevented by a closed lease scope settles under its own cause, not as an interrupt (R1c)', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session } = await running(f);
    await native.setScenario({ research: rankedScout(1), finalText: refusedScout() });
    // The scope closes while the repair's start is being journaled, the last step before its provider.
    const scope = new AbortController();
    const update = session.journal.update.bind(session.journal);
    session.journal.update = async (...args) => {
      await update(...args);
      if ((await session.entry()).executions.some((execution) => execution.requests[1]?.started))
        scope.abort(new Error('Synthetic lease loss.'));
    };
    await assert.rejects(runLaunchTask({ ...options, scope: scope.signal }, scout.id));
    session.journal.update = update;
    // Only the first session ran a provider; the journaled repair start has its receipt.
    assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 1);
    const result = await runLaunchTask(options, scout.id);
    assert.equal(result?.delivered, 'failure');
    assert.deepEqual([result?.settlement?.state, result?.settlement?.cause], ['failed', 'authority_lost_before_start']);
    // The execution did capture provider output, in its first session: the settlement says so.
    assert.equal(result?.settlement?.localStop?.outputCaptured, true);
    assert.deepEqual([result!.observation.requests, result!.observation.repairTurns], [2, 1]);
  });
});

test('a repair that cannot be prepared delivers the refusal it would have corrected (R1c)', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session } = await running(f);
    await native.setScenario({ research: rankedScout(1), finalText: refusedScout() });
    const prepare = options.executor.prepareLaunch.bind(options.executor);
    let calls = 0;
    options.executor.prepareLaunch = async (...args) => {
      // The first request is prepared as usual; the repair request is refused by the adapter's own bounds.
      if (++calls > 1) throw new ProviderError('unsupported_capability', 'synthetic input bound');
      return prepare(...args);
    };
    const result = await runLaunchTask(options, scout.id);
    assert.equal(result?.delivered, 'failure');
    assert.deepEqual([result!.settlement?.cause, result!.issues.length > 0], ['output_contract', true]);
    assert.deepEqual([result!.observation.requests, result!.observation.repairTurns], [1, 0]);
    assert.equal((await session.task(scout.id, f.signal)).state, 'failed');
  });
});

test('only the run that ran the first session starts a repair: a later run delivers the refusal as it stands (R1c)', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session } = await running(f);
    await native.setScenario({ research: rankedScout(1), finalText: refusedScout() });
    // The lease scope closes as the first session ends: no repair is started, and the delivery that follows
    // is cut off, possibly after its evidence was journaled.
    const scope = new AbortController();
    const dispatch = options.executor.dispatchLaunch.bind(options.executor);
    options.executor.dispatchLaunch = async (...args) => {
      const outcome = await dispatch(...args);
      scope.abort(new Error('Synthetic lease loss.'));
      return outcome;
    };
    await assert.rejects(runLaunchTask({ ...options, scope: scope.signal }, scout.id));
    options.executor.dispatchLaunch = dispatch;
    // The next run found the execution already run. It starts nothing and delivers without a journal conflict.
    const result = await runLaunchTask(options, scout.id);
    assert.equal(result?.delivered, 'failure');
    assert.deepEqual([result!.settlement?.cause, result!.issues.length > 0], ['output_contract', true]);
    assert.deepEqual([result!.observation.requests, result!.observation.repairTurns], [1, 0]);
    assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 1);
    assert.equal((await session.entry()).executions.find((value) => value.taskId === scout.id)!.requests.length, 1);
  });
});

test('a repair whose request is registered too late to run inside the deadline is not started (R1c)', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session } = await running(f);
    await native.setScenario({ research: rankedScout(1), finalText: refusedScout() });
    // Preparing the repair request takes longer than the reserve kept back for it.
    const prepare = options.executor.prepareLaunch.bind(options.executor);
    const now = Date.now;
    let calls = 0;
    options.executor.prepareLaunch = async (...args) => {
      const prepared = await prepare(...args);
      if (++calls === 2) Date.now = () => now() + 45_000;
      return prepared;
    };
    const result = await runLaunchTask(options, scout.id).finally(() => {
      Date.now = now;
    });
    assert.equal(result?.delivered, 'failure');
    assert.deepEqual([result!.settlement?.cause, result!.issues.length > 0], ['output_contract', true]);
    // The service registered the request, so it is counted; no provider ran for it.
    assert.deepEqual([result!.observation.requests, result!.observation.repairTurns], [2, 1]);
    assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 1);
    const held = (await session.entry()).executions.find((value) => value.taskId === scout.id)!;
    assert.deepEqual([held.requests[1]?.started, held.requests[1]?.inputId !== null], [false, true]);
  });
});

test('a repair whose registration the service refuses for good delivers the refusal it would have corrected (R1c)', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session } = await running(f);
    await native.setScenario({ research: rankedScout(1), finalText: refusedScout() });
    const mutate = session.mutate.bind(session);
    session.mutate = (async (label: string, ...rest: unknown[]) => {
      if (/^request-input:.*:2$/.test(label)) throw new LaunchServiceError('INVALID_TRANSITION');
      return (mutate as (...args: unknown[]) => unknown)(label, ...rest);
    }) as typeof session.mutate;
    const result = await runLaunchTask(options, scout.id);
    session.mutate = mutate;
    assert.equal(result?.delivered, 'failure');
    assert.deepEqual([result!.settlement?.cause, result!.issues.length > 0], ['output_contract', true]);
    assert.deepEqual([result!.observation.requests, result!.observation.repairTurns], [1, 0]);
    assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 1);
    assert.equal((await session.task(scout.id, f.signal)).state, 'failed');
  });
});

for (const legacy of [false, true])
  test(`a repair an earlier run registered without journaling its start is neither started nor settled later: delivery is held (R1c, #59; earlier client's settlement: ${legacy})`, async (t) => {
    await withLaunchCoupled(t, async (f) => {
      const { native, options, scout, session } = await running(f);
      await native.setScenario({ research: rankedScout(1), finalText: refusedScout() });
      // The service registers the repair input; its reply is lost and the lease scope closes with it.
      const scope = new AbortController();
      let inputs = 0;
      f.loseNext((exchange) => {
        if (!exchange.path.endsWith('/request-inputs') || ++inputs < 2) return false;
        scope.abort(new Error('Synthetic lease loss.'));
        return true;
      });
      await assert.rejects(runLaunchTask({ ...options, scope: scope.signal }, scout.id));
      const held = (await session.entry()).executions.find((execution) => execution.taskId === scout.id)!;
      assert.deepEqual([held.requests.length, held.requests[1]?.started, held.requests[1]?.inputId], [2, false, null]);
      // An earlier client journaled the id a replay returned, with no decision about the start.
      if (legacy) {
        const record = await f.collection('public_inputs').findOne({ requestIndex: 2 });
        await session.journal.update(session.accountId, session.invocationId, (value) => {
          value.executions.find((execution) => execution.taskId === scout.id)!.requests[1]!.inputId = String(
            record!._id
          );
        });
      }
      // The later run replays the registration and learns that the service holds it. This journal cannot tell
      // whether a copy of it started that repair elsewhere (#59): it neither starts the repair nor delivers the
      // refusal it follows, and the participant is asked about the task.
      await assert.rejects(
        runLaunchTask(options, scout.id),
        (error) => (error as LaunchTaskError).reason === 'no_receipt'
      );
      const after = (await session.entry()).executions.find((execution) => execution.taskId === scout.id)!;
      assert.deepEqual(
        [after.delivered, after.requests[1]?.started, after.requests[1]?.inputId !== null],
        [null, false, legacy]
      );
      assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 1);
      assert.notEqual((await session.task(scout.id, f.signal)).state, 'failed');
    });
  });

test('a call that holds no lease runs an unstarted dispatch but starts no repair turn (R1c)', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session } = await running(f);
    await native.setScenario({ research: rankedScout(1), finalText: refusedScout() });
    const blocked = {
      ...options,
      unleased: true,
      beforeProviderStart: () => {
        throw new Error('fallback is off');
      },
    };
    await assert.rejects(runLaunchTask(blocked, scout.id), /fallback is off/);
    assert.equal((await session.entry()).executions.find((e) => e.taskId === scout.id)!.requests[0]!.started, false);
    assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 0);
    // As the driver's reconciliation runs a task: the first session is started by this call, with no lease.
    const result = await runLaunchTask({ ...options, unleased: true }, scout.id);
    assert.equal(result?.delivered, 'failure');
    assert.deepEqual([result!.settlement?.cause, result!.issues.length > 0], ['output_contract', true]);
    assert.deepEqual([result!.observation.requests, result!.observation.repairTurns], [1, 0]);
    assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 1);
    assert.equal((await session.entry()).executions.find((value) => value.taskId === scout.id)!.requests.length, 1);
  });
});

test('an interrupt while the repair request is being registered starts no session: the refusal is delivered (R1c)', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session } = await running(f);
    await native.setScenario({ research: rankedScout(1), finalText: refusedScout() });
    const interrupt = new AbortController();
    let inputs = 0;
    f.loseNext((exchange) => {
      if (exchange.path.endsWith('/request-inputs') && ++inputs === 2) interrupt.abort(new Error('Synthetic Ctrl-C.'));
      return false;
    });
    const phases: string[] = [];
    const result = await runLaunchTask(
      {
        ...options,
        interrupt: interrupt.signal,
        events: (event) => {
          if (event.kind === 'phase') phases.push(event.phase);
        },
      },
      scout.id
    );
    assert.equal(result?.delivered, 'failure');
    // Not a cancelled correction: the refusal with its paths and rules.
    assert.deepEqual([result!.settlement?.cause, result!.issues.length > 0], ['output_contract', true]);
    assert.deepEqual([result!.observation.requests, result!.observation.repairTurns], [2, 1]);
    assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 1);
    // The participant was never told a correction was running.
    assert(!phases.includes('repairing'));
    const held = (await session.entry()).executions.find((value) => value.taskId === scout.id)!;
    assert.deepEqual([held.requests[1]?.started, held.requests[1]?.inputId !== null], [false, true]);
  });
});

test('a delivery record the journal holds is resumed as it was built, whatever a later client estimates (H07)', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, scout, session } = await running(f);
    await native.setScenario({ research: rankedScout(1) });
    // The record was built and journaled; its delivery never reached the service.
    f.failBefore((exchange) => exchange.method === 'POST' && exchange.path.endsWith('/complete'));
    await assert.rejects(runLaunchTask(options, scout.id), /Synthetic interruption/);
    f.failBefore(null);
    const execution = (await session.entry()).executions.find((value) => value.taskId === scout.id)!;
    const label = `record:${execution.clientExecutionId}:complete`;
    const first = (await session.entry()).uploads.find((upload) => upload.label === label)!;
    // The execution's usage report now says something else, as a newer estimator would.
    const directory = path.join(options.executionsRoot, execution.clientExecutionId);
    for (const name of ['usage-report.json', 'usage-ledger.json'])
      await fs.chmod(path.join(directory, name), 0o600).catch(() => {});
    await writeUsageReport(directory, {
      estimateMicrousd: {
        ordinaryInput: 1,
        cacheRead: 0,
        cacheWrite: { low: 0, high: 0 },
        output: 999_998,
        total: { low: 999_999, high: 999_999 },
      },
    });
    const result = await runLaunchTask(
      { ...options, beforeProviderStart: () => assert.fail('delivery must not need start consent') },
      scout.id
    );
    assert.equal(result?.delivered, 'complete');
    // The same record was delivered: no second upload under that label, and its estimate is the first one.
    const records = (await session.entry()).uploads.filter((upload) => upload.label === label);
    assert.deepEqual(
      records.map((upload) => upload.sha256),
      [first.sha256]
    );
    const delivered = await options.transfer.json(first.artifact!, completionRecordSchema, f.signal);
    assert.notEqual(delivered.observation.apiEquivalentEstimate.amountMicrousd, 999_999);
  });
});
