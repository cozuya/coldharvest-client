// A whole go-v2 `go` attempt, task by task, against the pinned go-v2.1 server and the synthetic native
// executables: scout, screen, preparation, one solve per provider with captured files, and their critiques.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { completionRecordSchema, failureRecordSchema, snapshotManifestSchema } from '@coldharvest/contracts/go-v2';
import type { LaunchTask, LaunchWorkflow } from '../../src/launch/session.ts';
import { runLaunchTask, type LaunchTaskOptions } from '../../src/launch/task.ts';
import { SubscriptionExecutor } from '../../src/providers/subscription.ts';
import { ProviderError } from '../../src/providers/types.ts';
import { withLaunchCoupled, type LaunchFixture } from '../helpers/launch-coupled.mts';
import { nativeBinaries, roleScenario } from '../helpers/launch-native.mts';

const scenario = roleScenario;

test('a go attempt runs to completion: every produced file is a research output and every claim is reviewed', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { session, transfer, workflow: started } = await f.start('go');
    const native = await nativeBinaries(f.scratch);
    const executionsRoot = path.join(f.scratch, 'executions');
    const options: LaunchTaskOptions = {
      session,
      transfer,
      executor: new SubscriptionExecutor({
        root: executionsRoot,
        env: native.env,
        binaries: native.binaries,
        reserveSpace: native.reserveSpace,
        timeoutMs: 20000,
      }),
      executionsRoot,
      scope: f.signal,
      interrupt: f.signal,
    };
    let workflow: LaunchWorkflow = started;
    const roles: string[] = [];
    const inputs = new Map<string, string>();
    for (let step = 0; step < 12 && !['completed', 'closed'].includes(workflow.status); step++) {
      const header = workflow.tasks.find((value) => ['awaiting_input', 'ready'].includes(value.state));
      assert(header, `no runnable task in ${workflow.phase}/${workflow.status}`);
      const task = await session.task(header.id, f.signal);
      await native.setScenario({
        ...scenario(task),
        model: task.profile.model.modelId,
        effort: task.profile.model.effort,
      });
      const result = await runLaunchTask(options, task.id);
      assert.equal(
        result?.delivered,
        'complete',
        JSON.stringify([task.profile.role, result?.settlement, result?.issues])
      );
      // R6: every role, the compact solve included, delivered its output through the `submit` tool.
      assert.deepEqual(
        [result!.observation.outputSource, result!.observation.submissions],
        ['submit', { calls: 1, accepted: 1, rejected: 0 }],
        task.profile.role
      );
      roles.push(task.profile.role);
      inputs.set(
        task.profile.role,
        (await transfer.download((await session.task(task.id, f.signal)).input!.artifact, f.signal)).toString()
      );
      workflow = result!.workflow;
    }
    assert.equal(workflow.status, 'completed');
    // A critique is allocated as soon as its solve is adopted, so the two lanes may interleave.
    assert.deepEqual(roles.slice(0, 4), ['scout', 'novelty', 'solve_preparation', 'solve']);
    assert.deepEqual([...roles].sort(), [
      'critique',
      'critique',
      'novelty',
      'scout',
      'solve',
      'solve',
      'solve_preparation',
    ]);
    assert.equal(workflow.results.length, 2);
    assert(workflow.results.every((result) => result.review === 'supports' && result.targetMatch === 'exact'));
    // The solve received the prepared prompt itself; the critic received the text of the solve's files.
    assert(JSON.parse(inputs.get('solve')!).user.includes('Synthetic prepared solve prompt.'));
    assert(JSON.parse(inputs.get('critique')!).user.includes('Synthetic notes: 42'));
    // The critic also received each sandbox command with what it printed, and not the log file as a file.
    const review = JSON.parse(
      JSON.parse(inputs.get('critique')!).user.split('Files of the result under review (JSON):\n')[1]
    );
    assert.deepEqual(
      review.commands.map((command: { command: string; output: string }) => [command.command, command.output.trim()]),
      [
        ['python3 check.py', '42'],
        ['python3 check.py > notes.txt', '42'],
      ]
    );
    assert.equal(review.omittedCommands, 0);
    // K4: the finding cites notes.txt as its evidence, so the critic is given it before the uncited program.
    assert.deepEqual(
      review.files.map((file: { path: string }) => file.path),
      ['notes.txt', 'check.py']
    );
    // Each solve's snapshot holds every file it wrote, uploaded as research outputs, with the log as evidence.
    const uploads = (await session.entry()).uploads;
    for (const record of uploads.filter((upload) => upload.label.endsWith(':complete'))) {
      const completion = await transfer.json(record.artifact!, completionRecordSchema, f.signal);
      if (completion.output.kind !== 'solve') continue;
      const id = completion.clientExecutionId;
      const manifest = await transfer.json(
        uploads.find((upload) => upload.label === `manifest:${id}`)!.artifact!,
        snapshotManifestSchema,
        f.signal
      );
      assert.deepEqual(manifest.entries.map((entry) => entry.relativePath).sort(), [
        '.coldharvest/computation-log.json',
        'check.py',
        'notes.txt',
      ]);
      const notes = manifest.entries.find((entry) => entry.relativePath === 'notes.txt')!;
      assert.equal((await transfer.download(notes.artifact, f.signal)).toString(), 'Synthetic notes: 42\n');
      const log = uploads.find((upload) => upload.label === `computation:${id}:log`)!;
      assert.equal(log.purpose, 'computation_log');
      assert(completion.evidenceArtifactIds.includes(log.artifact!.id));
      assert.equal(completion.observation.computation?.commands, 2);
      // The rating was stated before the first command and repeated exactly: its checkpoint is uploaded
      // and named, and the answer keeps the rating.
      const checkpoint = uploads.find((upload) => upload.label === `checkpoint:${id}`)!;
      assert.deepEqual(completion.preAttemptObservation, {
        checkpointArtifactId: checkpoint.artifact!.id,
        beforeFirstTool: true,
        reason: null,
      });
      assert.deepEqual(JSON.parse((await transfer.download(checkpoint.artifact!, f.signal)).toString()), {
        kind: 'pre_attempt',
        rating: completion.output.preAttempt,
      });
      assert.equal(completion.output.preAttemptUnavailable, null);
      // Nothing uploaded names the host.
      for (const upload of uploads.filter(
        (value) => value.label.includes(id) && !value.label.startsWith('input:') && !value.label.startsWith('request:')
      ))
        assert(!(await transfer.download(upload.artifact!, f.signal)).toString().includes(f.scratch), upload.label);
    }
    // Both solves' pre-attempt ratings are on record, each with the model that gave it.
    const before = await f.collection('ratings').find({ phase: 'pre_attempt' }).toArray();
    assert.equal(before.length, 2);
  });
});

/** Runs the attempt's tasks up to its first solve, which is returned unstarted. */
async function untilSolve(f: LaunchFixture, provider?: 'openai' | 'anthropic') {
  const { session, transfer, workflow: started } = await f.start('go');
  const native = await nativeBinaries(f.scratch);
  const executionsRoot = path.join(f.scratch, 'executions');
  const options: LaunchTaskOptions = {
    session,
    transfer,
    executor: new SubscriptionExecutor({
      root: executionsRoot,
      env: native.env,
      binaries: native.binaries,
      reserveSpace: native.reserveSpace,
      timeoutMs: 20000,
    }),
    executionsRoot,
    scope: f.signal,
    interrupt: f.signal,
  };
  let workflow: LaunchWorkflow = started;
  for (let step = 0; step < 6; step++) {
    const open = await Promise.all(
      workflow.tasks
        .filter((value) => ['awaiting_input', 'ready'].includes(value.state))
        .map((value) => session.task(value.id, f.signal))
    );
    // The two solves are allocated together; a test may ask for one provider's.
    const task =
      open.find(
        (value) => value.profile.role === 'solve' && (!provider || value.profile.model.provider === provider)
      ) ?? open[0]!;
    if (task.profile.role === 'solve') {
      const completion = async () => {
        const entry = await session.entry();
        const id = entry.executions.find((execution) => execution.taskId === task.id)!.clientExecutionId;
        const record = await transfer.json(
          entry.uploads.find((upload) => upload.label === `record:${id}:complete`)!.artifact!,
          completionRecordSchema,
          f.signal
        );
        assert(record.output.kind === 'solve');
        return { id, uploads: entry.uploads, output: record.output, observed: record.preAttemptObservation };
      };
      return { session, transfer, native, options, solve: task, completion };
    }
    await native.setScenario({
      ...scenario(task),
      model: task.profile.model.modelId,
      effort: task.profile.model.effort,
    });
    workflow = (await runLaunchTask(options, task.id))!.workflow;
  }
  throw new Error('The attempt allocated no solve.');
}

test('a rating stated after the work began is omitted with its reason, and the research is delivered', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, solve, completion } = await untilSolve(f);
    const answer = scenario(solve) as { checkpoint: { text: string; late?: boolean } };
    answer.checkpoint.late = true;
    await native.setScenario({ ...answer, model: solve.profile.model.modelId, effort: solve.profile.model.effort });
    const result = await runLaunchTask(options, solve.id);
    assert.deepEqual([result?.delivered, result?.preAttempt], ['complete', 'late']);
    const { id, uploads, output, observed } = await completion();
    assert.deepEqual(
      [output.preAttempt, output.preAttemptUnavailable, observed],
      [null, 'late', { checkpointArtifactId: null, beforeFirstTool: false, reason: 'late' }]
    );
    assert(!uploads.some((upload) => upload.label === `checkpoint:${id}`));
    // The service recorded the rating given after the attempt and none from before it.
    const phases = (await f.collection('ratings').find({}).toArray()).map((value: { phase: string }) => value.phase);
    assert(phases.includes('post_attempt') && !phases.includes('pre_attempt'), phases.join());
  });
});

test('a computing solve names a flag only its sandbox check passes, before that check runs (R3e)', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, solve } = await untilSolve(f, 'anthropic');
    assert.equal(solve.profile.model.provider, 'anthropic');
    await native.setScenario({
      ...scenario(solve),
      model: solve.profile.model.modelId,
      effort: solve.profile.model.effort,
      missingHelpFlags: ['--disallowedTools'],
    });
    await assert.rejects(
      runLaunchTask(options, solve.id),
      (error: unknown) =>
        error instanceof ProviderError &&
        error.kind === 'unsupported_capability' &&
        /print-mode launch flag --disallowedTools/.test(String(error.detail))
    );
  });
});

test('a solve receipt from before the checkpoint was looked for is delivered as it was then', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, options, solve, completion } = await untilSolve(f);
    await native.setScenario({
      ...scenario(solve),
      model: solve.profile.model.modelId,
      effort: solve.profile.model.effort,
    });
    // As an older client wrote it: the receipt says nothing about a checkpoint.
    const dispatch = options.executor.dispatchLaunch.bind(options.executor);
    options.executor.dispatchLaunch = async (...args) => {
      const outcome = await dispatch(...args);
      const { preAttempt: _, ...launch } = outcome.launch!;
      return { ...outcome, launch };
    };
    const result = await runLaunchTask(options, solve.id);
    assert.deepEqual([result?.delivered, result?.preAttempt], ['complete', null]);
    const { id, uploads, output, observed } = await completion();
    // The answer is untouched (it still states its rating), and the checkpoint is stated as unobserved.
    assert.notEqual(output.preAttempt, null);
    assert.equal(output.preAttemptUnavailable, null);
    assert.deepEqual(observed, { checkpointArtifactId: null, beforeFirstTool: false, reason: 'missing' });
    assert(!uploads.some((upload) => upload.label === `checkpoint:${id}`));
  });
});

test('a solve that returns no valid answer still delivers the files it produced, and its task settles', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { session, transfer, workflow: started } = await f.start('go');
    const native = await nativeBinaries(f.scratch);
    const executionsRoot = path.join(f.scratch, 'executions');
    const options: LaunchTaskOptions = {
      session,
      transfer,
      executor: new SubscriptionExecutor({
        root: executionsRoot,
        env: native.env,
        binaries: native.binaries,
        reserveSpace: native.reserveSpace,
        timeoutMs: 20000,
      }),
      executionsRoot,
      scope: f.signal,
      interrupt: f.signal,
    };
    let workflow: LaunchWorkflow = started;
    let solve: LaunchTask | null = null;
    for (let step = 0; step < 6 && !solve; step++) {
      const header = workflow.tasks.find((value) => ['awaiting_input', 'ready'].includes(value.state))!;
      const task = await session.task(header.id, f.signal);
      if (task.profile.role === 'solve') {
        solve = task;
        break;
      }
      await native.setScenario({
        ...scenario(task),
        model: task.profile.model.modelId,
        effort: task.profile.model.effort,
      });
      workflow = (await runLaunchTask(options, task.id))!.workflow;
    }
    assert(solve);
    // The answer names a file the solve never wrote: a contract failure the service is told by path and rule.
    const answer = scenario(solve) as { research: { files: { path: string }[] } };
    answer.research.files = [{ path: 'missing.txt' }];
    await native.setScenario({ ...answer, model: solve.profile.model.modelId, effort: solve.profile.model.effort });
    const result = await runLaunchTask(options, solve.id);
    assert.equal(result?.delivered, 'failure');
    assert.deepEqual(result?.issues, [{ path: 'files', rule: 'compact_paths' }]);
    assert.equal((await session.task(solve.id, f.signal)).state, 'failed');
    // Both files it did write are uploaded research outputs in a snapshot, with the command log as evidence.
    const uploads = (await session.entry()).uploads;
    const id = (await session.entry()).executions.find(
      (execution) => execution.taskId === solve!.id
    )!.clientExecutionId;
    const manifest = await transfer.json(
      uploads.find((upload) => upload.label === `manifest:${id}`)!.artifact!,
      snapshotManifestSchema,
      f.signal
    );
    assert.deepEqual(manifest.entries.map((entry) => entry.relativePath).sort(), [
      '.coldharvest/computation-log.json',
      'check.py',
      'notes.txt',
    ]);
    assert(uploads.some((upload) => upload.label === `computation:${id}:log` && upload.finalized));
  });
});

test('a solve whose capture lost a file delivers the surviving file as evidence and settles with the gap', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { session, transfer, workflow: started } = await f.start('go');
    const native = await nativeBinaries(f.scratch);
    const executionsRoot = path.join(f.scratch, 'executions');
    const options: LaunchTaskOptions = {
      session,
      transfer,
      executor: new SubscriptionExecutor({
        root: executionsRoot,
        env: native.env,
        binaries: native.binaries,
        reserveSpace: native.reserveSpace,
        timeoutMs: 20000,
      }),
      executionsRoot,
      scope: f.signal,
      interrupt: f.signal,
    };
    let workflow: LaunchWorkflow = started;
    let solve: LaunchTask | null = null;
    for (let step = 0; step < 6 && !solve; step++) {
      const header = workflow.tasks.find((value) => ['awaiting_input', 'ready'].includes(value.state))!;
      const task = await session.task(header.id, f.signal);
      if (task.profile.role === 'solve') {
        solve = task;
        break;
      }
      await native.setScenario({
        ...scenario(task),
        model: task.profile.model.modelId,
        effort: task.profile.model.effort,
      });
      workflow = (await runLaunchTask(options, task.id))!.workflow;
    }
    assert(solve);
    // The provider returns a valid answer; one captured file is then lost before delivery.
    await native.setScenario({
      ...scenario(solve),
      model: solve.profile.model.modelId,
      effort: solve.profile.model.effort,
    });
    const original = options.executor.dispatchLaunch.bind(options.executor);
    options.executor.dispatchLaunch = async (prepared, ...rest) => {
      const outcome = await original(prepared, ...rest);
      const files = path.join(prepared.directory, 'computation', 'files');
      const lost = (await fs.readdir(files, { recursive: true, withFileTypes: true })).find(
        (entry) => entry.isFile() && entry.name === 'check.py'
      )!;
      await fs.unlink(path.join(lost.parentPath, lost.name));
      return outcome;
    };
    const result = await runLaunchTask(options, solve.id);
    assert.equal(result?.delivered, 'failure');
    assert.deepEqual(
      [result?.settlement?.state, result?.settlement?.cause, result?.settlement?.check],
      ['failed', 'capture_missing', null]
    );
    const uploads = (await session.entry()).uploads;
    const id = (await session.entry()).executions.find(
      (execution) => execution.taskId === solve!.id
    )!.clientExecutionId;
    // The surviving file is an uploaded research output named in the failure record; no snapshot or log exists.
    const survivors = uploads.filter((upload) => upload.label.startsWith(`file:${id}:`));
    assert.deepEqual(
      survivors.map((upload) => upload.relativePath),
      ['notes.txt']
    );
    assert(!uploads.some((upload) => upload.label === `manifest:${id}` || upload.label === `computation:${id}:log`));
    const record = uploads.find((upload) => upload.label === `record:${id}:failure`)!;
    const failure = await transfer.json(record.artifact!, failureRecordSchema, f.signal);
    assert(failure.evidenceArtifactIds.includes(survivors[0]!.artifact!.id));
  });
});
