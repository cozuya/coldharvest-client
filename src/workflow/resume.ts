import { packageVersion } from '../context.ts';
import {
  clientCapabilities,
  supportsPlan,
  lanedRevision,
  solvingCommand,
  planClientRevision,
} from '../service/profiles.ts';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { researchOperations, targetRecoveryContractRevisions, transportLimits } from '@coldharvest/contracts/go-v1';
import { Journal, type Invocation } from '../persistence/journal.ts';
import { EvidenceStore } from '../persistence/evidence.ts';
import { Workspace } from '../persistence/workspace.ts';
import type { Accounts, LocalAccount } from '../persistence/accounts.ts';
import { DevelopmentService } from '../development/service.ts';
import { ServiceError } from '../service/messages.ts';
import { ResearchSession } from './session.ts';
import { EvidenceTransfer } from './transfer.ts';
import {
  TaskExecution,
  QuarantinedEvidenceError,
  MissingEvidenceError,
  type ExecutorFactory,
  type SyncFailure,
} from './execution.ts';
import { readiness } from './readiness.ts';
import { researchGo, ResearchInterrupted, retainAfterStop, type ResearchResult, type ResearchView } from './go.ts';
import { pendingTargetRecovery, targetRecovery } from './target.ts';
import { closableAttempt, closeStrandedAttempt, closureExplanation, pendingClosure } from './closure.ts';
import { collectResearch } from './seed.ts';
import { SyncRecoveryError } from './sync.ts';
import { withLease } from './lease.ts';
import type { ResearchWorkflow } from './selection.ts';
import { isStartRejection, recordStartRejection } from './entry.ts';
import { ProviderError } from '../providers/types.ts';
import { abandonUnknownTasks, replayAbandonments } from './abandon.ts';
import { runBindsProblem, targetBinds } from './selected.ts';

export class ResumeError extends Error {}
export async function resumeResearch(
  journal: Journal,
  service: DevelopmentService,
  accounts: Accounts,
  account: LocalAccount,
  factory: ExecutorFactory,
  view: ResearchView,
  signal: AbortSignal,
  leaseIntervalMs = transportLimits.heartbeatSeconds * 1000
): Promise<ResearchResult | null> {
  let local: Invocation | null = null;
  let latest: ResearchWorkflow | null = null;
  const replayStart = async (entry: Invocation) => {
    if (!entry.startRequest || entry.startRejected)
      throw new ResumeError('The latest invocation needs its original accepted start request.');
    const operation =
      entry.command === 'go'
        ? 'startGo'
        : entry.command === 'run'
          ? 'startRun'
          : entry.command === 'target'
            ? 'startTarget'
            : 'startCollection';
    let accepted;
    try {
      accepted = (
        await service.call(
          operation,
          {},
          researchOperations[operation].body.parse(entry.startRequest),
          account.receipt,
          signal
        )
      ).workflow;
    } catch (error) {
      if (!isStartRejection(error)) throw error;
      const current = (
        await service.call('latestWorkflow', {}, undefined, account.receipt, signal, { includeNoveltyStanding: '1' })
      ).workflow;
      if (current?.invocationId !== entry.invocationId) {
        await recordStartRejection(journal, account.accountId, entry.invocationId);
        return current;
      }
      // Capability checks can reject a replay after this exact start was accepted.
      // The authoritative latest projection still proves that acceptance.
      accepted = current;
    }
    if (
      accepted.invocationId !== entry.invocationId ||
      accepted.command !== entry.command ||
      ('problem' in entry.startRequest && !runBindsProblem(entry.startRequest.problem, accepted)) ||
      ('text' in entry.startRequest && !targetBinds(accepted))
    )
      throw new ServiceError('INVALID_RESPONSE');
    await journal.update(account.accountId, entry.invocationId, (value) => {
      value.workflow = accepted;
    });
    return (
      await service.call('latestWorkflow', {}, undefined, account.receipt, signal, { includeNoveltyStanding: '1' })
    ).workflow;
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const history = await journal.load(account.accountId);
    local = history.invocations.find((entry) => entry.invocationId === history.latest) ?? null;
    latest = (
      await service.call('latestWorkflow', {}, undefined, account.receipt, signal, { includeNoveltyStanding: '1' })
    ).workflow;
    // Refuse the visible live owner before even selecting or refreshing the shared
    // journal. A stored worker ID never proves that its process has stopped.
    if (latest?.lease && Date.parse(latest.lease.expiresAt) > Date.now()) throw new ServiceError('WORKFLOW_ACTIVE');
    if (local && !local.workflow && local.startRequest && !local.startRejected) {
      // Only observed acceptance proves replay cannot allocate a new workflow.
      // A newer remote start can commit after this read; an unused start key has
      // no atomic latest precondition and could otherwise supersede that work.
      const previous = latest && history.invocations.find((value) => value.invocationId === latest!.invocationId);
      if (latest?.invocationId === local.invocationId) latest = await replayStart(local);
      else if (
        !latest ||
        (previous &&
          history.invocations.indexOf(previous) <
            history.invocations.findIndex((value) => value.invocationId === local!.invocationId))
      ) {
        throw new ResumeError(
          'The pending start has no confirmed workflow. Resume cannot safely create it or select older work. Start a new invocation explicitly when ready; the pending request and earlier research remain saved.'
        );
      }
    }
    if (!latest) return null;
    local =
      (await journal.load(account.accountId)).invocations.find(
        (value) => value.invocationId === latest!.invocationId
      ) ?? null;
    if (!local) {
      if (['completed', 'stopped'].includes(latest.status))
        return { workflow: latest, workspace: null, files: 0, withheld: 0 };
      throw new ResumeError(
        'The latest invocation was started on another client. Restore its account journal and private execution cache before resuming; no older invocation was selected.'
      );
    }
    if (!local.workflow) {
      if (!local.startRequest) throw new ResumeError('The latest invocation needs its original saved start request.');
      // Local latest may be a later, rejected start. Bind the entry selected by the
      // server by replaying that entry's exact start, never the rejected replacement.
      const current = await replayStart(local);
      if (current?.id !== latest.id) throw new ServiceError('NOT_LATEST');
    }
    if (await journal.selectLatest(account.accountId, local.invocationId, history.latest)) break;
    local = null;
  }
  if (!local)
    throw new ResumeError(
      'A newer local invocation changed during recovery. Run resume again to reconcile the latest intent.'
    );
  const session = new ResearchSession(
    journal,
    service,
    account.accountId,
    account.receipt!,
    local.invocationId,
    randomUUID()
  );
  latest = await session.refresh(signal);
  if (local.startRequest)
    await accounts.accepted(
      account.accountId,
      local.startRequest.settings,
      (await session.entry()).workflow!.plan.settings
    );
  await view.plan?.(latest.plan);
  const execution = new TaskExecution(
    new EvidenceTransfer(
      session,
      new EvidenceStore(path.join(path.dirname(journal.root), 'evidence'), account.accountId, local.invocationId),
      view.progress
    ),
    factory
  );
  const warnings = new Map<string, SyncFailure>();
  const blockingIssues = async (failures: SyncFailure[], recoverySignal: AbortSignal, needsLease = false) => {
    // A later sync can settle a previously unknown receipt or recover its files.
    warnings.clear();
    const entry = await session.entry();
    const blocking: SyncFailure[] = [];
    for (const failure of failures) {
      const { error, executionId } = failure;
      if (
        (error instanceof QuarantinedEvidenceError || error instanceof MissingEvidenceError) &&
        executionId &&
        entry.operations?.some(
          (operation) =>
            operation.state === 'acknowledged' &&
            ['complete', 'failure'].includes(operation.operation) &&
            operation.label === `${operation.operation}:${executionId}`
        )
      ) {
        warnings.set(`${executionId}:${error.constructor.name}`, failure);
        continue;
      }
      if (needsLease && error instanceof ServiceError && ['LEASE_LOST', 'REVISION_CONFLICT'].includes(error.code))
        continue;
      // The server keeps this exact uncertain slot occupied. It need not prevent
      // the other provider from continuing, and it can be explicitly abandoned
      // below. Never treat an unbound/local-only uncertainty as that proof.
      if (
        solvingCommand(entry.workflow?.command) &&
        lanedRevision(entry.workflow?.plan.contractRevision) &&
        ((error instanceof ProviderError && error.kind === 'unknown') ||
          error instanceof QuarantinedEvidenceError ||
          error instanceof MissingEvidenceError) &&
        executionId
      ) {
        const local = entry.executions.find((value) => value.clientExecutionId === executionId);
        if (local?.dispatch) {
          const task = await session.currentTask(local.taskId, recoverySignal);
          if (
            (['solve', 'critique'].includes(task.kind) ||
              // go-v1.8 (#46): an uncertain resolver call is withdrawn, never repeated; it no longer blocks resume.
              (task.kind === 'target_resolution' &&
                targetRecoveryContractRevisions.includes(entry.workflow?.plan.contractRevision ?? ''))) &&
            ['unknown', 'abandoned'].includes(task.state) &&
            task.execution?.executionId === local.dispatch.executionId &&
            task.execution.dispatchId === local.dispatch.dispatchId
          ) {
            warnings.set(`${executionId}:${error.constructor.name}`, failure);
            continue;
          }
        }
      }
      blocking.push(failure);
    }
    return blocking;
  };
  try {
    const acquire = async (workflow: NonNullable<typeof latest>, label: string) => {
      if (!['completed', 'stopped'].includes(workflow.status)) {
        // Mirrors the server: unfinished work resumes only under this client's exact contract.
        // Archive recovery of finished research and evidence reconciliation never negotiate.
        // Older unfinished plans transfer through evidence-only sync, without a takeover lease.
        if (!supportsPlan(workflow.plan))
          throw new ResumeError(
            'The latest invocation was started under an older research contract. This client never resumes or repeats its provider work; its retained evidence stays readable and transferable with sync.'
          );
        readiness(account, workflow.plan.settings.preferences);
      }
      await session.mutate(
        label,
        'resume',
        { workflowId: workflow.id },
        (key) => ({
          ...session.mutation(key),
          workflowRevision: workflow.revision,
          workerId: session.workerId!,
          // A pinned plan resumes under its own revision; unprofiled plans use this client's current one.
          client: clientCapabilities(packageVersion(), planClientRevision(workflow.plan)),
        }),
        signal
      );
      const current = await session.refresh(signal);
      if (current.lease && current.lease.workerId !== session.workerId) throw new ServiceError('WORKFLOW_ACTIVE');
      if (current.lease)
        await journal.update(account.accountId, local!.invocationId, (value) => {
          value.workerId = session.workerId!;
        });
      return current;
    };
    // Even a matching old worker ID is not evidence that the old process died.
    // Check readiness on this takeover path as well as the no-lease path below.
    if (latest.lease) latest = await acquire(latest, `resume:${session.workerId}:check`);
    const reconcile = async (recoverySignal: AbortSignal) => {
      await execution.reconcile(recoverySignal);
      const before = await execution.sync(recoverySignal);
      await replayAbandonments(session, recoverySignal);
      const blocking = await blockingIssues(before.failures, recoverySignal, true);
      if (blocking.length)
        throw new SyncRecoveryError(
          new ResumeError(
            'Retained executions need reconciliation before more provider work. An uncertain dispatch will not be repeated.'
          ),
          blocking
        );
      return session.refresh(recoverySignal);
    };
    let workflow =
      latest.lease?.workerId === session.workerId
        ? await withLease(session, signal, reconcile, leaseIntervalMs)
        : await reconcile(signal);
    if (!['completed', 'stopped'].includes(workflow.status) || workflow.archive === 'pending') {
      if (workflow.status !== 'stopped' && workflow.lease?.workerId !== session.workerId) {
        // Resume is control, not a provider dispatch or evidence receipt. Replaying
        // an unreceived old request could grant a new lease to a dead worker.
        workflow = await acquire(workflow, `resume:${session.workerId}`);
      }
    }
    if (workflow.lease?.workerId === session.workerId) {
      const decision = await withLease(
        session,
        signal,
        (workSignal) => abandonUnknownTasks(session, view.abandonUnknown?.bind(view), workSignal),
        leaseIntervalMs
      );
      workflow = decision.workflow;
      // Abandoning an interrupted review can pause the workflow. This explicit
      // resume command may request its replacement, under a fresh renewal scope.
      if (decision.abandoned && workflow.status === 'paused' && !workflow.lease)
        workflow = await acquire(workflow, `resume:${session.workerId}:after-abandon`);
    }
    const continueWork = async (workSignal: AbortSignal): Promise<ResearchResult> => {
      const after = await execution.sync(workSignal);
      const blocking = await blockingIssues(after.failures, workSignal);
      if (blocking.length)
        throw new SyncRecoveryError(
          new ResumeError('Pending research could not be fully reconciled. No further provider work was started.'),
          blocking
        );
      workflow = await session.refresh(workSignal);
      // #54: an interrupted non-laned step has nothing left to reconcile. The participant may close it explicitly
      // (journaled, replayed if its reply was lost, never a provider call); the plan then continues under a new lease.
      const closable = closableAttempt(workflow);
      let closure: Awaited<ReturnType<typeof closeStrandedAttempt>> = 'none';
      if (closable || pendingClosure(await session.entry())) {
        closure = await closeStrandedAttempt(session, view, workSignal);
        // Another resume may have closed or continued it meanwhile: never recover or report from the stale state.
        workflow = await session.refresh(workSignal);
        const owner = workflow.lease && Date.parse(workflow.lease.expiresAt) > Date.now() ? workflow.lease : null;
        if (owner && owner.workerId !== session.workerId) throw new ServiceError('WORKFLOW_ACTIVE');
        const settled = ['completed', 'stopped'].includes(workflow.status);
        if (closure === 'closed' || closure === 'rejected') {
          // A closure without a live lease leaves the plan paused; this resume continues it under a new lease.
          if (!closableAttempt(workflow) && !settled && workflow.lease?.workerId !== session.workerId)
            workflow = await acquire(workflow, `resume:${session.workerId}:after-close`);
        } else if (closable && !closableAttempt(workflow) && !settled)
          // Closed elsewhere while this resume left it or could not ask: never continue without this participant.
          throw new ResumeError(
            'That interrupted step was already closed by another resume; nothing was sent to any provider. Run resume again to continue from its current state.'
          );
      }
      // go-v1.8 (#46): a paused target whose resolver failed or is uncertain is answered (restart or withdraw) by the
      // driver instead of ending here; nothing is repeated without the participant's explicit choice.
      // A choice already journaled (its reply lost) is replayed even without a terminal.
      const recovery = targetRecovery(workflow);
      const recoverable =
        !!recovery &&
        (!!view.targetPrompts?.recovery || !!pendingTargetRecovery(await session.entry(), recovery.task.id));
      // #54: a target stopped by a model rollback skipped the takeover readiness check. Recovering it can start provider
      // work (Restart), so it needs the same setup, key and disclosure checks a paused target gets, but only when a
      // choice can actually be made; otherwise its evidence is recovered as for any stopped invocation.
      if (recoverable && workflow.status === 'stopped') readiness(account, workflow.plan.settings.preferences);
      if (
        // #54: a target stopped by a model rollback still takes the participant's Restart or Withdraw.
        (['completed', 'stopped'].includes(workflow.status) && !recoverable) ||
        (['reconcile_dispatch', 'restart_or_withdraw'].includes(workflow.recovery) && !recoverable)
      ) {
        let published = { files: 0, withheld: 0 },
          workspace: string | null = null;
        const inventory = await execution.transfer.recover(workSignal);
        if (
          workflow.runId &&
          workflow.targetCard &&
          ((await session.entry()).workspace || workflow.status === 'completed')
        ) {
          const target = await Workspace.create(session, true, workSignal);
          published = await target.publish(execution.transfer, inventory, workSignal);
          workspace = target.root;
          workflow = (await session.entry()).workflow!;
        }
        // go-v1.10 (#54): a settled resolver waits for the participant's choice, which needs an interactive terminal.
        if (workflow.recovery === 'restart_or_withdraw')
          throw new ResumeError(
            'The latest target resolver failed definitely. Run resume in an interactive terminal to withdraw it, or to restart it with the same text while submissions remain; nothing was repeated.'
          );
        // #54: say why it is stuck and how to close it, instead of waiting for a reconciliation that cannot come.
        const stranded = closableAttempt(workflow);
        if (workflow.recovery === 'reconcile_dispatch' && stranded)
          throw new ResumeError(
            closure === 'later'
              ? 'You left the interrupted step as it is; nothing was sent to any provider. Run resume again to close it and continue.'
              : closure === 'rejected' || view.closurePrompts
                ? 'The interrupted step was not closed; nothing was sent to any provider. Run resume again to see its current state and choose.'
                : `${closureExplanation(stranded)} Run resume in an interactive terminal to close it and continue.`
          );
        if (workflow.recovery === 'reconcile_dispatch')
          throw new ResumeError(
            'The latest invocation has an unresolved provider dispatch. Preserve its private execution cache for result recovery; no call was repeated.'
          );
        return {
          workflow,
          workspace,
          ...published,
          localOnly: after.localOnly,
          recoveryIssues: [...warnings.values()],
        };
      }
      // Reconstruct only the recorded destination, never the caller's current directory.
      // A retained target card can require fresh novelty again. Reconstruct only
      // an existing workspace here; selectTarget creates a new one after that pass.
      if ((await session.entry()).workspace) await Workspace.create(session, true, workSignal);
      const result = await (workflow.command === 'seed'
        ? collectResearch(session, factory, view, workSignal)
        : researchGo(session, factory, view, workSignal));
      const localOnly = (await session.entry()).executions.filter((value) => value.abandonedPreparation).length;
      return { ...result, localOnly, recoveryIssues: [...warnings.values()] };
    };
    return workflow.lease?.workerId === session.workerId
      ? await withLease(session, signal, continueWork, leaseIntervalMs)
      : await continueWork(signal);
  } catch (error) {
    if (error instanceof ResearchInterrupted) throw error;
    // This invocation is still owned by a different live process. Reading its
    // growing captures or writing recovery receipts can interrupt that worker.
    if (error instanceof ServiceError && error.code === 'WORKFLOW_ACTIVE') throw error;
    throw new ResearchInterrupted(error, await retainAfterStop(execution, error, signal.aborted));
  }
}
