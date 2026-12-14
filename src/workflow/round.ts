import {
  canonicalTransportJson,
  computationLogSchema,
  contentRefSchema,
  omittedEvidenceEntrySchema,
  orderCritiqueEvidence,
  snapshotDigestPreimage,
  transportDigest,
} from '@coldharvest/contracts/go-v1';
import { lanedRevision, solvingCommand } from '../service/profiles.ts';
import {
  ProviderError,
  providerLimits,
  type ExecutionRequest,
  type ExecutionOutcome,
  type ProviderEvent,
} from '../providers/types.ts';
import { ServiceError } from '../service/messages.ts';
import { validateRequest } from '../providers/storage.ts';
import { Workspace } from '../persistence/workspace.ts';
import { JournalError } from '../persistence/journal.ts';
import type { TaskExecution } from './execution.ts';
import { taskUserInput, noveltyBlocksDispatch, type ResearchWorkflow } from './selection.ts';

export interface RoundView {
  task(task: ExecutionRequest['task']): Promise<void>;
  activity(task: ExecutionRequest['task'], event: ProviderEvent): Promise<void>;
  received(task: ExecutionRequest['task'], outcome: ExecutionOutcome): Promise<void>;
  laneInterrupted?(task: ExecutionRequest['task']): Promise<void>;
}
export class LaneFailures extends Error {
  readonly failures: { taskId: string | null; error: unknown }[];
  constructor(failures: { taskId: string | null; error: unknown }[], cause: unknown = failures[0]?.error) {
    super('Provider lanes need recovery after their in-flight work has settled.', { cause });
    this.failures = failures;
  }
}
export interface RoundResult {
  workflow: ResearchWorkflow;
  workspace: string;
  files: number;
  withheld: number;
  noveltyBlocked?: true;
}

export async function critiqueInput(
  execution: TaskExecution,
  workflow: ResearchWorkflow,
  task: ExecutionRequest['task'],
  signal: AbortSignal
) {
  const target = task.critiqueTarget;
  const result = workflow.results.find((value) => value.id === target?.resultRevisionId);
  if (task.kind !== 'critique' || !target || result?.snapshotId !== target.snapshotId)
    throw new ServiceError('INVALID_RESPONSE');
  const transfer = execution.transfer,
    session = transfer.session;
  const snapshot = await session.service.call(
    'getSnapshot',
    { snapshotId: target.snapshotId },
    undefined,
    session.receipt,
    signal
  );
  if (
    snapshot.workflowId !== workflow.id ||
    snapshot.taskId !== result.taskId ||
    (await transportDigest(snapshotDigestPreimage(snapshot.manifest.entries))) !== snapshot.manifest.manifestSha256
  )
    throw new ServiceError('INVALID_RESPONSE');
  if (lanedRevision(workflow.plan.contractRevision))
    return nextCritiqueInput(execution, task, target.snapshotId, snapshot.manifest.entries, signal);
  let size = 0;
  const files = [];
  for (const entry of snapshot.manifest.entries) {
    signal.throwIfAborted();
    size += entry.artifact.byteLength;
    if (size > providerLimits.inputBytes) throw new ProviderError('unsupported_capability');
    const retained = await transfer.download(entry.artifact, signal);
    const bytes = await transfer.store.read(retained);
    let text: string;
    try {
      text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new ProviderError('unsupported_capability');
    }
    files.push({ path: entry.relativePath, sha256: retained.sha256, text });
  }
  // Full exact snapshot bytes go only to the designated fresh reviewer after the solve
  // barrier. Oversized/binary input fails explicitly; no silently truncated critique.
  const input = canonicalTransportJson({ task: JSON.parse(taskUserInput(task)), snapshotId: target.snapshotId, files });
  if (Buffer.byteLength(input) > providerLimits.inputBytes) throw new ProviderError('unsupported_capability');
  return input;
}

// Server #24 S03 publishes this critique context interface (issuecomment-6514981750).
// Its immutable f0f0eb20 implementation uses research-context.ts/localInstructions for this separator
// and orchestration.ts/issueLocalCritique for computationLog (null when the candidate has no log).
const contextSeparator = '\n\nTask context (data, not instructions):\n';
const decode = (bytes: Uint8Array): string | null => {
  try {
    return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
};
// go-v1.4 critique input: the exact snapshot, then the candidate's computation evidence (its log, command
// outputs and produced files, named by the critique's own server-assembled context) in contract order.
// Whatever does not fit the input limit is listed as omitted with its digest, never silently truncated.
export async function nextCritiqueInput(
  execution: TaskExecution,
  task: ExecutionRequest['task'],
  snapshotId: string,
  snapshot: { relativePath: string; artifact: { id: string; sha256: string; byteLength: number } }[],
  signal: AbortSignal
): Promise<string> {
  const transfer = execution.transfer;
  const reference = (value: unknown) => {
    const parsed = contentRefSchema.safeParse(value);
    if (!parsed.success) throw new ServiceError('INVALID_RESPONSE');
    return parsed.data;
  };
  const read = async (value: unknown, instructions = false) =>
    transfer.store.read(await transfer.download(reference(value), signal, instructions ? task.id : undefined));
  const instructions = decode(await read(task.instructions, true));
  const at = instructions?.lastIndexOf(contextSeparator) ?? -1;
  let context: Record<string, unknown>;
  try {
    context = JSON.parse(instructions!.slice(at + contextSeparator.length));
  } catch {
    throw new ServiceError('INVALID_RESPONSE');
  }
  if (at === -1 || !context || typeof context !== 'object' || !('computationLog' in context))
    throw new ServiceError('INVALID_RESPONSE');
  let computation = null;
  if (context.computationLog !== null) {
    const log = reference(context.computationLog);
    const text = decode(await read(log));
    let parsed: unknown;
    try {
      parsed = text === null ? null : JSON.parse(text);
    } catch {
      throw new ServiceError('INVALID_RESPONSE');
    }
    const content = computationLogSchema.safeParse(parsed);
    if (!content.success || canonicalTransportJson(content.data) !== text) throw new ServiceError('INVALID_RESPONSE');
    computation = { log, content: content.data };
  }
  const base = { task: JSON.parse(taskUserInput(task)), snapshotId };
  const ordered = orderCritiqueEvidence(snapshot, computation);
  const omissions = ordered.map((entry) => {
    const parsed = omittedEvidenceEntrySchema.safeParse({
      ...(entry.source === 'snapshot'
        ? { source: 'snapshot', relativePath: entry.relativePath }
        : { source: 'computation', label: entry.label }),
      sha256: entry.artifact.sha256,
      byteLength: entry.artifact.byteLength,
      reason: 'input_limit',
    });
    if (!parsed.success) throw new ServiceError('INVALID_RESPONSE');
    return parsed.data;
  });
  // Validate the same request the adapter will receive, including JSON escaping and private instructions.
  // Client execution IDs are UUIDs allocated after this snapshot, so reserve their exact encoded width.
  const request = (user: string): ExecutionRequest => ({
    executionId: '00000000-0000-4000-8000-000000000000',
    task,
    system: instructions!,
    user,
  });
  const encodedSize = (user: string) => Buffer.byteLength(canonicalTransportJson(request(user)));
  // Space for every possible omission record is reserved up front, so inclusion is a single ordered pass.
  let room =
    providerLimits.inputBytes -
    encodedSize(canonicalTransportJson({ ...base, evidence: [], omittedEvidence: omissions }));
  const evidence = [];
  const omittedEvidence = [];
  for (const [index, entry] of ordered.entries()) {
    signal.throwIfAborted();
    let item = null;
    if (entry.artifact.byteLength <= room) {
      const bytes = await read(entry.artifact);
      const text = decode(bytes);
      item = {
        ...(entry.source === 'snapshot'
          ? { source: 'snapshot', relativePath: entry.relativePath }
          : { source: 'computation', label: entry.label }),
        sha256: entry.artifact.sha256,
        ...(text === null ? { base64: Buffer.from(bytes).toString('base64') } : { text }),
      };
    }
    // The evidence JSON is itself inside the request's user string: count both encodings.
    const size = item ? Buffer.byteLength(canonicalTransportJson(canonicalTransportJson(item))) - 2 + 1 : Infinity;
    if (size <= room) {
      evidence.push(item);
      room -= size;
    } else omittedEvidence.push(omissions[index]!);
  }
  const input = canonicalTransportJson({ ...base, evidence, omittedEvidence });
  validateRequest(request(input));
  if (encodedSize(input) > providerLimits.inputBytes) throw new ProviderError('unsupported_capability');
  return input;
}

export async function initialRound(
  execution: TaskExecution,
  workspace: Workspace,
  view: RoundView,
  signal: AbortSignal
): Promise<RoundResult> {
  const session = execution.transfer.session;
  const plan = (await session.entry()).workflow?.plan;
  if (plan && lanedRevision(plan.contractRevision) && plan.models.length > 1)
    return parallelRound(execution, workspace, view, signal);
  for (;;) {
    signal.throwIfAborted();
    const workflow = await session.refresh(signal);
    // go-v1.10 (#54): a settled preparation failure retires the run (a `go` search continues, a selected attempt
    // ends); that retired state is consumed below like any other terminal one, never treated as a broken run.
    const retired = workflow.status !== 'active' || ['searching', 'novelty'].includes(workflow.phase);
    if (
      !solvingCommand(workflow.command) ||
      (!retired && (!workflow.runId || !workflow.targetCard || workspace.runId !== workflow.runId))
    )
      throw new ServiceError('INVALID_TRANSITION');
    // The pinned go-v1.4 server closes a solo run when its only solve is abandoned;
    // consume that terminal state before selecting any retained task below.
    if (workflow.status !== 'active' || ['searching', 'novelty'].includes(workflow.phase)) {
      const published = await workspace.publish(execution.transfer, await execution.transfer.recover(signal), signal);
      return { workflow: (await session.entry()).workflow!, workspace: workspace.root, ...published };
    }
    const pending = workflow.tasks.filter(
      // go-v1.10 (#54): a settled `failed` task has ended like a stopped one; it is never dispatched again.
      (task) =>
        task.state !== 'returned' &&
        task.state !== 'stopped' &&
        task.state !== 'failed' &&
        !noveltyBlocksDispatch(workflow, task)
    );
    if (
      pending.every((task) => task.kind === 'critique') &&
      workflow.tasks.some((task) => noveltyBlocksDispatch(workflow, task))
    ) {
      const published = await workspace.publish(execution.transfer, await execution.transfer.recover(signal), signal);
      const latest = (await session.entry()).workflow!;
      if (!latest.tasks.some((task) => noveltyBlocksDispatch(latest, task))) continue;
      return { workflow: latest, workspace: workspace.root, ...published, noveltyBlocked: true };
    }
    let task =
      pending.find((value) => value.kind === 'solve_preparation') ?? pending.find((value) => value.kind === 'solve');
    if (!task) {
      const solves = workflow.tasks.filter((value) => value.kind === 'solve');
      // The server can issue a critique as soon as one result arrives. It must wait
      // here until every enabled provider has finished its independent initial solve.
      if (
        solves.length !== workflow.plan.models.length ||
        solves.some((value) => value.state !== 'returned') ||
        workflow.plan.models.some(
          (model) => solves.filter((value) => value.model.provider === model.provider).length !== 1
        )
      )
        throw new ServiceError('INVALID_TRANSITION');
      task = pending.find((value) => value.kind === 'critique');
    }
    if (!task || !['solve_preparation', 'solve', 'critique'].includes(task.kind))
      throw new ServiceError('INVALID_TRANSITION');
    const user =
      task.kind === 'critique' ? await critiqueInput(execution, workflow, task, signal) : taskUserInput(task);
    await view.task(task);
    const returned = await execution.execute(task.id, user, signal, (event) => view.activity(task, event));
    // execute has already retained the full response before any terminal presentation.
    await view.received(task, returned.outcome);
    const next = await execution.deliver(returned.prepared, returned.outcome, signal);
    await workspace.publish(execution.transfer, await execution.transfer.recover(signal), signal);
    const after = next.tasks.find((value) => value.id === task.id);
    if (next.status === 'active' && after && after.state !== 'returned') throw new ServiceError('INVALID_TRANSITION');
  }
}

// Provider calls run outside the session's mutation queue. A lane remains occupied
// through durable delivery; only then may its next task use the provider. Shared
// ACKs, upload chunks and heartbeat renewals still pass through that one queue.
async function parallelRound(
  execution: TaskExecution,
  workspace: Workspace,
  view: RoundView,
  signal: AbortSignal
): Promise<RoundResult> {
  const session = execution.transfer.session;
  const stopped = new AbortController();
  const workSignal = AbortSignal.any([signal, stopped.signal]);
  type Provider = ExecutionRequest['task']['model']['provider'];
  type Settlement = { task: ExecutionRequest['task']; error?: unknown };
  const lanes = new Map<Provider, Promise<Settlement>>();
  const attempted = new Set<string>();
  const failures: LaneFailures['failures'] = [];
  let stopScheduling = false;
  let workflow = (await session.entry()).workflow!;
  const globalFailure = (error: unknown) =>
    workSignal.aborted ||
    (error instanceof ServiceError &&
      ['LEASE_LOST', 'FORBIDDEN', 'NOT_LATEST', 'WORKFLOW_ACTIVE'].includes(error.code));
  const run = async (workflow: ResearchWorkflow, task: ExecutionRequest['task']) => {
    workSignal.throwIfAborted();
    const user =
      task.kind === 'critique' ? await critiqueInput(execution, workflow, task, workSignal) : taskUserInput(task);
    await view.task(task);
    const returned = await execution.execute(task.id, user, workSignal, (event) => view.activity(task, event));
    await view.received(task, returned.outcome);
    await execution.deliver(returned.prepared, returned.outcome, workSignal);
  };
  try {
    for (;;) {
      workSignal.throwIfAborted();
      try {
        workflow = await session.refresh(workSignal);
      } catch (error) {
        // JournalError also describes a single evidence blob. Only a failure at
        // this shared journal/control boundary makes both lanes unsafe to drive.
        if (error instanceof JournalError || globalFailure(error)) throw error;
        failures.push({ taskId: null, error });
        // An uncertain control read prevents new work. The heartbeat still owns
        // the authority decision for calls already in flight.
        stopScheduling = true;
      }
      // go-v1.10 (#54): a run retired by a settled preparation failure ends this round like any terminal state.
      const retired = workflow.status !== 'active' || ['searching', 'novelty'].includes(workflow.phase);
      if (
        !solvingCommand(workflow.command) ||
        (!retired && (!workflow.runId || !workflow.targetCard || workspace.runId !== workflow.runId))
      )
        throw new ServiceError('INVALID_TRANSITION');
      // A server policy pause or model rollback prevents new dispatches, but the
      // other lane's issued receipt remains valid (server #24 S04). Let that work
      // settle. Explicit cancellation and lease loss still abort via workSignal.
      if (!stopScheduling && workflow.status === 'active' && !['searching', 'novelty'].includes(workflow.phase)) {
        const preparation = workflow.tasks.find(
          (task) => task.kind === 'solve_preparation' && !['returned', 'stopped', 'failed'].includes(task.state)
        );
        for (const task of workflow.tasks) {
          const provider = task.model.provider;
          if (
            lanes.has(provider) ||
            attempted.has(task.id) ||
            !['awaiting_input', 'ready'].includes(task.state) ||
            !['solve_preparation', 'solve', 'critique'].includes(task.kind) ||
            noveltyBlocksDispatch(workflow, task) ||
            (preparation && task.id !== preparation.id) ||
            workflow.tasks.some(
              (other) => other.model.provider === provider && ['dispatched', 'unknown'].includes(other.state)
            )
          )
            continue;
          attempted.add(task.id);
          lanes.set(
            provider,
            run(workflow, task).then(
              () => ({ task }),
              (error: unknown) => ({ task, error })
            )
          );
        }
      }
      if (!lanes.size) {
        if (failures.length) throw new LaneFailures(failures);
        // Unknown/rejected slots need reconciliation or explicit resume, never a
        // new dispatch. Release our worker through the normal stop/recovery path
        // rather than leave a live lease that would reject the next bare resume.
        if (workflow.status === 'active' && !['searching', 'novelty'].includes(workflow.phase)) {
          if (workflow.tasks.some((task) => ['unknown', 'dispatched'].includes(task.state)))
            throw new ProviderError('unknown');
          if (workflow.tasks.some((task) => noveltyBlocksDispatch(workflow, task))) {
            const published = await workspace.publish(
              execution.transfer,
              await execution.transfer.recover(workSignal),
              workSignal
            );
            const latest = (await session.entry()).workflow!;
            if (!latest.tasks.some((task) => noveltyBlocksDispatch(latest, task))) continue;
            return { workflow: latest, workspace: workspace.root, ...published, noveltyBlocked: true };
          }
          throw new ServiceError('INVALID_TRANSITION');
        }
        const published = await workspace.publish(
          execution.transfer,
          await execution.transfer.recover(workSignal),
          workSignal
        );
        return { workflow: (await session.entry()).workflow!, workspace: workspace.root, ...published };
      }
      const settled = await Promise.race(lanes.values());
      lanes.delete(settled.task.model.provider);
      if ('error' in settled) {
        if (globalFailure(settled.error)) throw settled.error;
        failures.push({ taskId: settled.task.id, error: settled.error });
        await view.laneInterrupted?.(settled.task);
      }
    }
  } catch (error) {
    if (failures.length && !(error instanceof LaneFailures))
      throw new LaneFailures(failures, workSignal.aborted ? workSignal.reason : error);
    throw error;
  } finally {
    // Do not race outer recovery against a provider still writing its outcome.
    // Both adapters observe this signal and attempt their supported cancellation.
    stopped.abort();
    await Promise.all(lanes.values());
  }
}
