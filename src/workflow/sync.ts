import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Journal } from '../persistence/journal.ts';
import { EvidenceStore } from '../persistence/evidence.ts';
import { Workspace, WorkspaceError } from '../persistence/workspace.ts';
import { DevelopmentService } from '../development/service.ts';
import { ResearchSession } from './session.ts';
import { EvidenceTransfer, type ProgressSink } from './transfer.ts';
import { TaskExecution, type SyncFailure } from './execution.ts';
import { ServiceError } from '../service/messages.ts';

export interface SyncResult {
  state: 'empty' | 'pending_start' | 'rejected_start' | 'synced';
  delivered: number;
  files: number;
  withheld: number;
  workspace: string | null;
  through: number;
  failures: SyncFailure[];
  localOnly?: number;
}
export class SyncRecoveryError extends Error {
  readonly failures: SyncFailure[];
  constructor(cause: unknown, failures: SyncFailure[]) {
    super('Research recovery stopped after collecting execution issues.', { cause });
    this.failures = failures;
  }
}

export async function syncResearch(
  journal: Journal,
  service: DevelopmentService,
  accountId: string,
  receipt: string,
  signal: AbortSignal,
  workspacePath?: string,
  progress?: ProgressSink
): Promise<SyncResult> {
  const entries = await journal.load(accountId);
  const empty = { delivered: 0, files: 0, withheld: 0, workspace: null, through: 0, failures: [] };
  let entry = workspacePath ? undefined : entries.invocations.find((value) => value.invocationId === entries.latest);
  if (!workspacePath) {
    if (!entry) return { state: 'empty', ...empty };
    if (!entry.workflow) return { state: entry.startRejected ? 'rejected_start' : 'pending_start', ...empty };
  }
  // The account journal is shared even when an explicit path selects older work.
  // Sync has no live worker grant and must not borrow the stored owner's lease.
  if (entries.invocations.some((value) => value.workflow)) {
    const latest = (await service.call('latestWorkflow', {}, undefined, receipt, signal)).workflow;
    if (latest?.lease && Date.parse(latest.lease.expiresAt) > Date.now()) throw new ServiceError('WORKFLOW_ACTIVE');
  }
  let selectedWorkspace: Workspace | null = null;
  if (workspacePath) {
    const destination = path.resolve(workspacePath);
    let selected: Workspace | null = null;
    try {
      selected = await Workspace.open(destination, accountId);
    } catch (error) {
      if (!(error instanceof WorkspaceError) || error.reason !== 'missing') throw error;
    }
    if (selected) {
      entry = entries.invocations.find((value) => value.invocationId === selected.invocationId);
      const recorded =
        entry &&
        [{ workflow: entry.workflow, workspace: entry.workspace }, ...(entry.retired ?? [])].some(
          (value) => value.workspace?.path === destination && value.workflow?.runId === selected!.runId
        );
      if (!entry || !recorded || entry.workflow?.id !== selected.workflowId) throw new WorkspaceError('account');
      selectedWorkspace = selected;
    } else {
      const matches = entries.invocations.filter(
        (value) =>
          (value.workspace?.path ?? value.destination) === destination ||
          value.retired?.some((retired) => retired.workspace?.path === destination)
      );
      if (matches.length > 1) throw new WorkspaceError('ambiguous');
      if (matches.length === 0) throw new WorkspaceError('missing');
      entry = matches[0];
      if (entry!.retired?.some((retired) => retired.workspace?.path === destination))
        throw new WorkspaceError('missing');
    }
  }
  if (!entry) return { state: 'empty', ...empty };
  if (!entry.workflow) return { state: entry.startRejected ? 'rejected_start' : 'pending_start', ...empty };
  // No lease is granted to sync. Pin a distinct identity so a concurrent resume
  // cannot lend us its worker ID by updating the shared journal after the check.
  const session = new ResearchSession(journal, service, accountId, receipt, entry.invocationId, randomUUID());
  await session.refresh(signal);
  const transfer = new EvidenceTransfer(
    session,
    new EvidenceStore(path.join(path.dirname(journal.root), 'evidence'), accountId, entry.invocationId),
    progress
  );
  const executor = new TaskExecution(transfer, () => {
    throw new Error('Transfer-only sync cannot construct a provider executor.');
  });
  const { delivered, failures, localOnly } = await executor.sync(signal);
  try {
    const inventory = await transfer.recover(signal);
    const latest = await session.entry();
    let files = 0,
      withheld = 0,
      workspace: string | null = null;
    if (selectedWorkspace || (latest.workflow?.runId && latest.workflow.targetCard)) {
      const target = selectedWorkspace ?? (await Workspace.create(session, true, signal));
      ({ files, withheld } = await target.publish(transfer, inventory, signal));
      workspace = target.root;
    }
    signal.throwIfAborted();
    return { state: 'synced', delivered, files, withheld, workspace, through: inventory.through, failures, localOnly };
  } catch (error) {
    if (failures.length) throw new SyncRecoveryError(error, failures);
    throw error;
  }
}
