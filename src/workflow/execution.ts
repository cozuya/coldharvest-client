import { hasSettledNativeControl, publicNativeControl } from '../providers/native-control.ts';
import { restoreRuntimeUser, usesRuntimeCapabilities } from '../providers/runtime-capabilities.ts';
import * as fs from 'node:fs/promises';
import { ProfileBudget, publicEffort } from '../providers/profile-budget.ts';
import { profileBinding, supportsPlan, lanedRevision } from '../service/profiles.ts';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  canonicalTransportJson,
  executionObservationSchema,
  taskOutputSchema,
  transportDigest,
  researchOperations,
  transportPathKey,
  solveInputSeparator,
  type ResearchTaskDto,
  type TaskOutput,
} from '@coldharvest/contracts/go-v1';
type SolveInputAssembly = NonNullable<ResearchTaskDto['solveInput']>;
import { JournalError } from '../persistence/journal.ts';
import { privateFolder, type RetainedFile } from '../persistence/evidence.ts';
import {
  readPrivate,
  readCapture,
  captureNamePattern,
  quarantinedNamePattern,
  digest,
  privateInputTexts,
  checkPrepared,
} from '../providers/storage.ts';
import { recoverReceipt, recoverCaptures } from '../providers/receipt.ts';
import { containsEncodedText } from '../providers/private-text.ts';
import {
  readComputationEvidence,
  hasCaptureGap,
  recoverComputationBytes,
  MissingComputationRecordError,
  publicComputation,
  uploadComputationLog,
  uploadPrivateComputation,
} from './computation-evidence.ts';
import { archiveUnknownComputation, readOriginalComputationFile } from './computation-recovery.ts';
import {
  ProviderError,
  requestSchema,
  type ProviderExecutor,
  type ExecutionRequest,
  type PreparedExecution,
  type ExecutionOutcome,
  type PrivateSubmission,
  type ProviderEvent,
} from '../providers/types.ts';
import { ServiceError, encodeMessage } from '../service/messages.ts';
import { EvidenceTransfer, SnapshotLimitError, type Authority } from './transfer.ts';
import {
  snapshotFiles,
  compactSnapshotFiles,
  snapshotResultPath,
  selectSnapshotEntries,
  type SnapshotEntry,
  type SnapshotFile,
} from './snapshot-files.ts';
import { compactProfile, reliableProfile } from '../providers/profile-format.ts';
import { definiteSettlement } from '../providers/settlement.ts';
import { verifyFileBudgetGuidance } from './file-budget-guidance.ts';

// A go-v1.4 solve's private instructions are the server-assembled components joined by the fixed
// separator. Each component is checked against its declared digest before any provider work.
export function solveInputMatches(assembly: SolveInputAssembly, bytes: Uint8Array): boolean {
  const separator = Buffer.from(solveInputSeparator);
  let offset = 0;
  for (const [index, component] of assembly.components.entries()) {
    if (index > 0 && !Buffer.from(bytes.subarray(offset, offset + separator.length)).equals(separator)) return false;
    if (index > 0) offset += separator.length;
    const part = bytes.subarray(component.offset, component.offset + component.byteLength);
    if (component.offset !== offset || part.length !== component.byteLength || digest(part) !== component.sha256)
      return false;
    offset += component.byteLength;
  }
  return offset === bytes.length;
}
export type ExecutorFactory = (task: ExecutionRequest['task'], root: string) => ProviderExecutor;
export class QuarantinedEvidenceError extends Error {
  constructor() {
    super(
      'Raw provider evidence was quarantined because credential-safe decoding could not be verified. These raw bytes are not centrally archived; preserve the local cache.'
    );
  }
}
export class MissingEvidenceError extends Error {
  constructor(cause?: unknown) {
    super(
      'Provider evidence is missing, changed, or lacks a verifiable inventory. The research archive is incomplete; preserve the local cache for reconciliation.',
      { cause }
    );
  }
}
function executionCacheError(error: unknown): unknown {
  return (error instanceof ProviderError && error.kind === 'storage') ||
    error instanceof SyntaxError ||
    ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'EIO', 'ERR_ENCODING_INVALID_ENCODED_DATA'].includes(
      (error as NodeJS.ErrnoException | null)?.code ?? ''
    )
    ? new MissingEvidenceError(error)
    : error;
}
export interface SyncFailure {
  executionId: string | null;
  uploadId?: string;
  error: unknown;
}
export class TaskExecution {
  readonly transfer: EvidenceTransfer;
  private readonly factory: ExecutorFactory;
  private readonly checkedProfiles = new Map<string, Promise<void>>();
  constructor(transfer: EvidenceTransfer, factory: ExecutorFactory) {
    this.transfer = transfer;
    this.factory = factory;
  }
  private async checkProfiles(task: ExecutionRequest['task'], root: string, signal: AbortSignal) {
    const workflow = (await this.transfer.session.entry()).workflow!;
    // Fresh provider work only; recovering a known outcome or transferring evidence never negotiates.
    if (!supportsPlan(workflow.plan))
      throw new ProviderError('unsupported_capability', 'research contract revision of this invocation');
    const profiles = workflow.plan.roleProfiles;
    if (!profiles && !task.profile) return;
    if (
      !profiles ||
      !task.profile ||
      !profiles.some((profile) => profileBinding({ profile }).profileSha256 === profileBinding(task).profileSha256)
    )
      throw new ProviderError('unsupported_capability');
    // A resumed lane needs only its own role's capabilities. A failed computation
    // setup must not prevent a fresh, read-only review on that same provider.
    const required =
      lanedRevision(workflow.plan.contractRevision) && ['solve', 'critique'].includes(task.kind)
        ? [task.profile]
        : profiles;
    const groups = new Map<string, typeof profiles>();
    for (const profile of required) {
      const key = `${profile.model.provider}:${profile.model.mode}`;
      groups.set(key, [...(groups.get(key) ?? []), profile]);
    }
    for (const group of groups.values()) {
      const pending = new Set<Promise<void>>();
      const missing = group.filter((profile) => {
        const check = this.checkedProfiles.get(canonicalTransportJson(profile));
        if (check) pending.add(check);
        return !check;
      });
      if (missing.length) {
        const keys = missing.map((profile) => canonicalTransportJson(profile));
        // Publish the promise before invoking a probe so simultaneous callers
        // share it. Failed checks may be retried by a later explicit recovery.
        const check = Promise.resolve()
          .then(async () => {
            const executor = this.factory({ ...task, model: missing[0]!.model }, root);
            if (!executor.checkProfiles) throw new ProviderError('unsupported_capability');
            await executor.checkProfiles(missing, signal);
          })
          .catch((error) => {
            for (const key of keys) if (this.checkedProfiles.get(key) === check) this.checkedProfiles.delete(key);
            throw error;
          });
        for (const key of keys) this.checkedProfiles.set(key, check);
        pending.add(check);
      }
      await Promise.all(pending);
    }
  }
  private async local(id: string) {
    const execution = (await this.transfer.session.entry()).executions.find((value) => value.clientExecutionId === id);
    if (!execution) throw new JournalError('conflict');
    return execution;
  }
  private async update(id: string, change: (execution: Awaited<ReturnType<TaskExecution['local']>>) => void) {
    const s = this.transfer.session;
    await s.journal.update(s.accountId, s.invocationId, (value) => {
      const execution = value.executions.find((item) => item.clientExecutionId === id);
      if (!execution) throw new JournalError('conflict');
      change(execution);
    });
  }
  private async verifyCall(prepared: PreparedExecution, signal: AbortSignal) {
    const s = this.transfer.session;
    await s.authority(signal);
    const workflow = (await s.entry()).workflow!,
      task = await s.currentTask(prepared.request.task.id, signal),
      local = await this.local(prepared.request.executionId);
    if (
      workflow.status !== 'active' ||
      !workflow.tasks.some((value) => value.id === task.id) ||
      task.state !== 'dispatched' ||
      !local.dispatch ||
      canonicalTransportJson(task.execution) !== canonicalTransportJson(local.dispatch) ||
      canonicalTransportJson(task.model) !== canonicalTransportJson(prepared.request.task.model) ||
      canonicalTransportJson(profileBinding(task)) !== canonicalTransportJson(profileBinding(prepared.request.task))
    )
      throw new ServiceError('DISPATCH_UNKNOWN');
    return task;
  }
  async acknowledge(
    prepared: PreparedExecution,
    submission: PrivateSubmission,
    signal: AbortSignal,
    start: boolean
  ): Promise<void> {
    const s = this.transfer.session,
      id = prepared.request.executionId,
      taskId = prepared.request.task.id;
    const retained = await this.transfer.store.put(Buffer.from(submission.input));
    if (retained.sha256 !== submission.inputSha256) throw new JournalError('conflict');
    let local = await this.local(id),
      input = local.inputs?.[submission.sequence];
    if (input && (input.sha256 !== retained.sha256 || input.byteLength !== retained.byteLength))
      throw new JournalError('conflict');
    if (!input) {
      if (submission.sequence !== (local.inputs?.length ?? 0)) throw new JournalError('conflict');
      input = { sequence: submission.sequence, ...retained, receipt: null, started: false };
      const pending = input;
      await this.update(id, (value) => (value.inputs ??= []).push(pending));
    }
    if (submission.sequence === 0) {
      if (
        submission.input !== prepared.input ||
        !input.receipt ||
        !local.dispatch ||
        input.receipt.inputId !== local.dispatch.inputId
      )
        throw new JournalError('conflict');
      // Initial provider-start was journaled immediately before entering the adapter.
      return;
    }
    if (start && input.started) throw new ProviderError('unknown');
    if (!local.dispatch) throw new JournalError('conflict');
    const dispatch = local.dispatch;
    const authority: Authority = {
      kind: 'continuation_input',
      executionId: dispatch.executionId,
      dispatchId: dispatch.dispatchId,
    };
    const artifact = await this.transfer.upload(
      taskId,
      `input:${id}:${submission.sequence}`,
      retained,
      'private_input',
      async () => authority,
      signal
    );
    const receipt = await s.mutate(
      `continuation:${id}:${submission.sequence}`,
      'registerContinuationInput',
      { taskId },
      async (key) => {
        const control = await s.authority(signal),
          task = await s.currentTask(taskId, signal);
        return {
          ...s.mutation(key),
          workflowRevision: control.workflowRevision,
          lease: control.lease,
          taskRevision: task.revision,
          ...profileBinding(task),
          executionId: dispatch.executionId,
          dispatchId: dispatch.dispatchId,
          sequence: submission.sequence,
          artifact,
        };
      },
      signal
    );
    if (receipt.workflowId !== (await s.entry()).workflow?.id) throw new ServiceError('INVALID_RESPONSE');
    await this.update(id, (value) => {
      value.inputs![submission.sequence]!.receipt = receipt.input;
    });
    if (start) {
      await this.verifyCall(prepared, signal);
      // This is a conservative intent marker before the next external boundary, never cleared
      // by acknowledgment replay. A crash here cannot license repeating an uncertain call.
      await this.update(id, (value) => {
        value.inputs![submission.sequence]!.started = true;
      });
    }
  }
  async execute(
    taskId: string,
    user: string,
    signal: AbortSignal,
    events?: (event: ProviderEvent, signal: AbortSignal) => Promise<void>
  ) {
    const s = this.transfer.session;
    let task = await s.currentTask(taskId, signal);
    const profiles = (await s.entry()).workflow?.plan.roleProfiles;
    if (
      !!profiles !== !!task.profile ||
      (profiles &&
        !profiles.some((profile) => profileBinding({ profile }).profileSha256 === profileBinding(task).profileSha256))
    )
      throw new ProviderError('unsupported_capability');
    let local = (await s.entry()).executions.findLast((value) => value.taskId === taskId);
    if (
      local?.state === 'intent' &&
      !local.inputs?.length &&
      ['awaiting_input', 'ready'].includes(task.state) &&
      !task.execution
    ) {
      const directory = path.join(this.transfer.store.root, 'executions', local.clientExecutionId);
      const files = await fs.readdir(directory).catch((error) => {
        if (error.code === 'ENOENT') return [] as string[];
        throw error;
      });
      let incomplete = !files.includes('prepared.json');
      if (!incomplete) {
        try {
          JSON.parse(await readPrivate(directory, 'prepared.json'));
        } catch (error) {
          if (
            !(error instanceof SyntaxError) &&
            !(
              error instanceof TypeError &&
              (error as NodeJS.ErrnoException).code === 'ERR_ENCODING_INVALID_ENCODED_DATA'
            )
          )
            throw error;
          incomplete = true;
        }
      }
      if (files.length && incomplete) {
        if (
          files.some((name) => ['dispatch.json', 'outcome.json', 'outcome.pending'].includes(name)) ||
          (await s.entry()).operations?.some(
            (operation) =>
              operation.state !== 'rejected' &&
              [`dispatch:${local!.clientExecutionId}`, `input:${local!.clientExecutionId}:0`].includes(operation.label)
          )
        )
          throw new ProviderError('unknown');
        // A fresh directory avoids stealing a crashed preparer's lock or overwriting
        // partial files. Only a lease holder with no dispatch can abandon preparation.
        await s.authority(signal);
        await this.update(local.clientExecutionId, (value) => {
          value.abandonedPreparation = true;
        });
        local = undefined;
      }
    }
    if (
      local?.state === 'rejected_before_execution' &&
      ['awaiting_input', 'ready'].includes(task.state) &&
      !task.execution
    ) {
      const failure = (await s.entry()).operations?.some(
        (value) => value.label === `failure:${local!.clientExecutionId}` && value.state === 'acknowledged'
      );
      if (!failure || local.inputs?.some((input) => input.sequence > 0)) throw new ProviderError('unknown');
      local = undefined; // Server reopened the same logical slot after a definitive rejection.
    }
    if (local?.abandonedPreparation) local = undefined;
    if (!local) {
      if (!['awaiting_input', 'ready'].includes(task.state)) throw new ProviderError('unknown');
      local = {
        taskId,
        clientExecutionId: randomUUID(),
        provider: task.model.provider,
        dispatch: null,
        state: 'intent',
        providerRequestId: null,
        providerSessionId: null,
        outputFile: null,
        inputs: [],
      };
      const record = local;
      await s.journal.update(s.accountId, s.invocationId, (value) => value.executions.push(record));
    }
    const id = local.clientExecutionId,
      root = path.join(this.transfer.store.root, 'executions');
    await this.transfer.store.initialize();
    await privateFolder(root);
    const executor = this.factory(task, root);
    let prepared: PreparedExecution;
    try {
      prepared = JSON.parse(await readPrivate(path.join(root, id), 'prepared.json')) as PreparedExecution;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (local.state !== 'intent') throw new ProviderError('unknown');
      await this.checkProfiles(task, root, signal);
      const instruction = await this.transfer.download(task.instructions, signal, taskId);
      const bytes = await this.transfer.store.read(instruction);
      if (task.solveInput && !solveInputMatches(task.solveInput, bytes)) throw new ServiceError('INVALID_RESPONSE');
      // go-v1.8 (#46): a v5 computation solve runs only with the server's file-budget guidance in its exact input.
      verifyFileBudgetGuidance(task, bytes);
      const system = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes);
      let request = requestSchema.parse({ executionId: id, task, system, user });
      if (task.acceptedInput && usesRuntimeCapabilities(request)) {
        const accepted = await this.transfer.download(task.acceptedInput.artifact, signal);
        const input = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(
          await this.transfer.store.read(accepted)
        );
        request = restoreRuntimeUser(request, input);
      }
      prepared = await executor.prepare(request, signal);
    }
    if (
      prepared.request.executionId !== id ||
      prepared.request.task.id !== taskId ||
      prepared.directory !== path.join(root, id) ||
      canonicalTransportJson(profileBinding(task)) !== canonicalTransportJson(profileBinding(prepared.request.task))
    )
      throw new JournalError('conflict');
    if (!['intent', 'authorized'].includes(local.state)) {
      const outcome = await executor.recoverKnown(prepared);
      if (!outcome) throw new ProviderError('unknown');
      await this.retainOutcome(prepared, outcome);
      return { prepared, outcome };
    }
    if (task.profile || (await s.entry()).workflow?.plan.roleProfiles) {
      // A persisted terminal outcome can be transferred after native metadata or
      // installation changes; readiness is required only for fresh provider work.
      const known = local.dispatch ? await executor.recoverKnown(prepared) : null;
      if (known) {
        await this.retainOutcome(prepared, known);
        return { prepared, outcome: known };
      }
      await this.checkProfiles(task, root, signal);
    }
    if (local.state === 'intent') {
      const retained = await this.transfer.store.put(Buffer.from(prepared.input));
      if (
        task.acceptedInput &&
        (task.acceptedInput.artifact.sha256 !== retained.sha256 ||
          task.acceptedInput.artifact.byteLength !== retained.byteLength)
      ) {
        await s.authority(signal);
        await s.journal.update(s.accountId, s.invocationId, (entry) => {
          const current = entry.executions.find((value) => value.clientExecutionId === id)!;
          if (
            current.state !== 'intent' ||
            current.dispatch ||
            current.inputs?.some((input) => input.started || input.receipt) ||
            entry.operations?.some(
              (operation) =>
                operation.state !== 'rejected' && [`input:${id}:0`, `dispatch:${id}`].includes(operation.label)
            )
          )
            throw new ProviderError('unknown');
          // Preserve these bytes, but do not pin later resumes to a preparation
          // incompatible with the task's immutable accepted input. No call began.
          current.abandonedPreparation = true;
        });
        const error = new ProviderError('unsupported_capability');
        error.message =
          'Provider preparation differs from this task’s accepted input. Restore the original compatible provider configuration and client version, then resume. This preparation was preserved privately; no provider call was made.';
        throw error;
      }
      if (!local.inputs?.length)
        await this.update(id, (value) => {
          value.inputs = [{ sequence: 0, ...retained, receipt: null, started: false }];
        });
      const artifact =
        task.acceptedInput?.artifact ??
        (await this.transfer.upload(
          taskId,
          `input:${id}:0`,
          retained,
          'private_input',
          () => s.authority(signal),
          signal
        ));
      if (artifact.sha256 !== retained.sha256 || artifact.byteLength !== retained.byteLength)
        throw new JournalError('conflict');
      const hasInputOperation = (await s.entry()).operations?.some(
        (operation) => operation.label === `input:${id}:0` && operation.state !== 'rejected'
      );
      // A replacement after definitive rejection may reuse the task's accepted input.
      // An existing execution must first settle its own frozen acknowledgment request.
      const accepted =
        task.acceptedInput && !hasInputOperation
          ? { input: task.acceptedInput }
          : await s.mutate(
              `input:${id}:0`,
              'registerInput',
              { taskId },
              async (key) => {
                const control = await s.authority(signal);
                task = await s.currentTask(taskId, signal);
                return {
                  ...s.mutation(key),
                  workflowRevision: control.workflowRevision,
                  lease: control.lease,
                  taskRevision: task.revision,
                  ...profileBinding(task),
                  ...(prepared.runtimeCapabilities ? { runtimeCapabilities: prepared.runtimeCapabilities } : {}),
                  artifact,
                };
              },
              signal
            );
      await this.update(id, (value) => {
        value.inputs![0]!.receipt = { sequence: 0, ...accepted.input };
      });
      const issued = await s.mutate(
        `dispatch:${id}`,
        'dispatch',
        { taskId },
        async (key) => {
          const control = await s.authority(signal);
          task = await s.currentTask(taskId, signal);
          return {
            ...s.mutation(key),
            workflowRevision: control.workflowRevision,
            lease: control.lease,
            taskRevision: task.revision,
            ...profileBinding(task),
            inputId: accepted.input.inputId,
            clientExecutionId: id,
          };
        },
        signal
      );
      await this.update(id, (value) => {
        value.dispatch = issued.dispatch;
        value.state = 'authorized';
      });
    }
    await this.verifyCall(prepared, signal);
    await this.update(id, (value) => {
      value.state = 'started';
      value.inputs![0]!.started = true;
    });
    const outcome = await executor.dispatch(
      prepared,
      signal,
      async (event, eventSignal) => {
        if (event.kind === 'harness') {
          // Record, never gate: the native harness actually launched for this task.
          await this.update(id, (value) => {
            value.harness = { ...event.harness };
          });
          return;
        }
        if (event.kind === 'identity')
          await this.update(id, (value) => {
            // Anthropic continuation exposes a different request ID per submission. Keep the
            // initial identity here; exact per-submission IDs stay in private captured evidence.
            value.providerRequestId ??= event.identity.requestId;
            value.providerSessionId ??= event.identity.sessionId;
          });
        await events?.(event, eventSignal);
      },
      (submission, inputSignal) => this.acknowledge(prepared, submission, inputSignal, true)
    );
    await this.retainOutcome(prepared, outcome);
    return { prepared, outcome };
  }
  private async retainOutcome(prepared: PreparedExecution, outcome: ExecutionOutcome) {
    const retained = await this.transfer.store.put(Buffer.from(canonicalTransportJson(outcome)));
    await this.update(prepared.request.executionId, (value) => {
      value.state = outcome.state;
      value.outputFile = retained.file;
    });
  }
  private async settlePreDispatchFailure(id: string): Promise<void> {
    const entry = await this.transfer.session.entry();
    const local = entry.executions.find((value) => value.clientExecutionId === id);
    if (local?.state !== 'authorized' || local.inputs?.some((input) => input.started)) return;
    const receipt = entry.operations?.find(
      (operation) =>
        operation.operation === 'failure' && operation.label === `failure:${id}` && operation.state === 'acknowledged'
    );
    if (!receipt) return;
    const body = researchOperations.failure.body.parse(receipt.body);
    if (
      body.executionId !== local.dispatch?.executionId ||
      body.executionStatus !== 'rejected_before_execution' ||
      body.observation.adapter !== 'client-pre-dispatch'
    )
      return;
    // The server may already have cleared task.execution. Its durable acknowledgment
    // still settles this original dispatch; the journal fence excludes provider start.
    await this.update(id, (value) => {
      if (value.state === 'authorized' && !value.inputs?.some((input) => input.started))
        value.state = 'rejected_before_execution';
    });
  }
  async reconcile(signal: AbortSignal): Promise<void> {
    const s = this.transfer.session;
    const recovery = await s.refresh(signal);
    if (recovery.lease && recovery.lease.workerId !== s.workerId) throw new ServiceError('WORKFLOW_ACTIVE');
    // An issued/unknown execution prevents the server granting a replacement
    // lease. Without one we can settle only these exact observed dispatches,
    // never a new dispatch another worker adds to the shared journal afterward.
    const observed = new Set(recovery.tasks.flatMap((task) => (task.execution ? [task.execution.executionId] : [])));
    await this.abandonSupersededPreparations(signal);
    for (const saved of (await s.entry()).executions) {
      if (saved.abandonedPreparation) continue;
      // Replay only already-journaled mutations. This path cannot allocate a dispatch.
      if (!saved.dispatch)
        for (const operation of (await s.entry()).operations ?? []) {
          if (operation.state === 'rejected') continue;
          if (operation.operation === 'registerInput' && operation.label === `input:${saved.clientExecutionId}:0`) {
            try {
              const receipt = await s.mutate(
                operation.label,
                'registerInput',
                researchOperations.registerInput.params.parse(operation.params),
                () => researchOperations.registerInput.body.parse(operation.body),
                signal
              );
              await this.update(saved.clientExecutionId, (value) => {
                value.inputs![0]!.receipt = { sequence: 0, ...receipt.input };
              });
            } catch (error) {
              if (!(error instanceof ServiceError) || !['LEASE_LOST', 'REVISION_CONFLICT'].includes(error.code))
                throw error;
            }
          }
          if (operation.operation === 'dispatch' && operation.label === `dispatch:${saved.clientExecutionId}`) {
            try {
              const receipt = await s.mutate(
                operation.label,
                'dispatch',
                researchOperations.dispatch.params.parse(operation.params),
                () => researchOperations.dispatch.body.parse(operation.body),
                signal
              );
              await this.update(saved.clientExecutionId, (value) => {
                value.dispatch = receipt.dispatch;
                value.state = 'authorized';
              });
            } catch (error) {
              if (!(error instanceof ServiceError) || !['LEASE_LOST', 'REVISION_CONFLICT'].includes(error.code))
                throw error;
            }
          }
        }
      await this.settlePreDispatchFailure(saved.clientExecutionId);
      const local = await this.local(saved.clientExecutionId);
      if (
        local.state === 'authorized' &&
        observed.has(local.dispatch!.executionId) &&
        !local.inputs?.some((input) => input.started)
      ) {
        // The durable provider boundary was never crossed. An expired server grant
        // may now be unknown there; report this client evidence without inventing output.
        const operation = (await s.entry()).operations?.find(
          (value) => value.label === `dispatch:${local.clientExecutionId}` && value.state === 'acknowledged'
        );
        const original = researchOperations.dispatch.response.parse(operation?.response);
        await s.mutate(
          `failure:${local.clientExecutionId}`,
          'failure',
          { taskId: local.taskId },
          (key) => ({
            ...s.mutation(key),
            executionId: original.dispatch.executionId,
            dispatchId: original.dispatch.dispatchId,
            taskRevision: original.task.revision,
            reason: 'participant_interrupted',
            executionStatus: 'rejected_before_execution',
            partialOutput: null,
            observation: {
              observedModelId: null,
              ...(original.task.profile ? { profile: new ProfileBudget(original.task.profile).snapshot(null) } : {}),
              adapter: 'client-pre-dispatch',
              adapterVersion: '1',
              providerRequestId: null,
              providerSessionId: null,
              observedTools: [],
              usage: { inputTokens: null, outputTokens: null, cachedTokens: null, costMicrousd: null },
            },
          }),
          signal
        );
        await this.settlePreDispatchFailure(local.clientExecutionId);
      }
    }
  }
  private async abandonSupersededPreparations(signal: AbortSignal): Promise<void> {
    const session = this.transfer.session;
    const workflow = await session.refresh(signal);
    for (const local of (await session.entry()).executions) {
      if (
        local.abandonedPreparation ||
        local.dispatch ||
        local.state !== 'intent' ||
        local.inputs?.some((input) => input.started) ||
        workflow.tasks.some((task) => task.id === local.taskId)
      )
        continue;
      const task = await session.currentTask(local.taskId, signal);
      // A stopped historical task without a dispatch can no longer accept a
      // current-lease input. Preserve its exact local files; do not mislabel them
      // centrally retained or let this unavailable transfer block its replacement.
      if (task.state === 'stopped' && !task.execution)
        await this.update(local.clientExecutionId, (value) => {
          value.abandonedPreparation = true;
        });
    }
  }
  async sync(signal: AbortSignal) {
    await this.abandonSupersededPreparations(signal);
    const session = this.transfer.session;
    const failures: SyncFailure[] = [];
    for (const failure of await this.transfer.pendingUploads(signal)) {
      const entry = await session.entry();
      const upload = entry.uploads.find((value) => value.id === failure.uploadId);
      const owner = upload?.label ? /^computation(?:-private)?:([^:]+):/.exec(upload.label)?.[1] : undefined;
      // A registered computation upload whose local blob was damaged afterwards can never be retried.
      // It is that execution's evidence gap (its private record and failure receipt still settle),
      // not an invocation-wide transport issue. Every other pending-upload failure stays unscoped.
      if (
        upload &&
        owner &&
        entry.executions.some((value) => value.clientExecutionId === owner) &&
        (await this.unreadableBlob(upload))
      )
        failures.push({ executionId: owner, uploadId: failure.uploadId, error: new MissingEvidenceError() });
      else failures.push({ executionId: null, ...failure });
    }
    let delivered = 0;
    for (const recorded of (await this.transfer.session.entry()).executions) {
      let local = recorded;
      if (local.abandonedPreparation) continue;
      if (!local.dispatch) {
        // Prepared-but-unsent inputs can be retained without issuing a dispatch.
        try {
          for (const input of local.inputs ?? [])
            await this.transfer.upload(
              local.taskId,
              `input:${local.clientExecutionId}:${input.sequence}`,
              input,
              'private_input',
              () => this.transfer.session.authority(signal),
              signal
            );
        } catch (error) {
          failures.push({ executionId: local.clientExecutionId, error });
        }
        if (
          (await this.transfer.session.entry()).operations?.some(
            (operation) =>
              operation.state !== 'rejected' &&
              (operation.label === `dispatch:${local.clientExecutionId}` ||
                (operation.state === 'pending' && operation.label === `input:${local.clientExecutionId}:0`))
          )
        )
          failures.push({ executionId: local.clientExecutionId, error: new ProviderError('unknown') });
        continue;
      }
      // A durable request is sufficient for replay, even after every executor file is lost.
      // Continuation receipts still mean retention only; this path never marks an input started.
      const s = this.transfer.session;
      for (const operation of (await s.entry()).operations ?? []) {
        if (operation.state === 'rejected') continue;
        try {
          if (
            operation.operation === 'registerContinuationInput' &&
            operation.label.startsWith(`continuation:${local.clientExecutionId}:`)
          ) {
            const body = researchOperations.registerContinuationInput.body.parse(operation.body);
            if (local.inputs?.[body.sequence]?.receipt) continue;
            const receipt = await s.mutate(
              operation.label,
              'registerContinuationInput',
              researchOperations.registerContinuationInput.params.parse(operation.params),
              () => body,
              signal
            );
            if (receipt.workflowId !== (await s.entry()).workflow?.id) throw new ServiceError('INVALID_RESPONSE');
            await this.update(local.clientExecutionId, (value) => {
              const input = value.inputs?.[body.sequence];
              if (!input) throw new JournalError('conflict');
              input.receipt = receipt.input;
            });
          } else if (
            operation.state === 'pending' &&
            (operation.operation === 'complete' || operation.operation === 'failure') &&
            operation.label === `${operation.operation}:${local.clientExecutionId}`
          ) {
            const kind = operation.operation;
            await s.mutate(
              operation.label,
              kind,
              researchOperations[kind].params.parse(operation.params),
              () => researchOperations[kind].body.parse(operation.body),
              signal
            );
            delivered++;
            await s.refresh(signal);
          }
        } catch (error) {
          failures.push({ executionId: local.clientExecutionId, error });
        }
      }
      await this.settlePreDispatchFailure(local.clientExecutionId);
      local = await this.local(local.clientExecutionId);
      const acknowledged = (await this.transfer.session.entry()).operations?.some(
        (operation) =>
          operation.state === 'acknowledged' &&
          [`complete:${local.clientExecutionId}`, `failure:${local.clientExecutionId}`].includes(operation.label)
      );
      // Settled input receipts and uploads let completed work use the central inventory
      // even without an executor cache. Quarantined raw bytes remain an explicit local gap.
      if (
        acknowledged &&
        !local.missingCapture &&
        !local.missingComputation &&
        !local.inputs?.some((input) => input.sequence > 0 && !input.receipt)
      ) {
        continue;
      }
      try {
        const root = path.join(this.transfer.store.root, 'executions');
        const prepared = JSON.parse(
          await readPrivate(path.join(root, local.clientExecutionId), 'prepared.json')
        ) as PreparedExecution;
        // Damaged but parseable JSON is missing evidence too. Check the request and binding before
        // any recovery branch dereferences it or chooses files/authority from its contents.
        if (
          !prepared ||
          !requestSchema.safeParse(prepared.request).success ||
          prepared.request.executionId !== local.clientExecutionId ||
          typeof prepared.input !== 'string' ||
          typeof prepared.inputSha256 !== 'string'
        )
          throw new MissingEvidenceError();
        await checkPrepared(root, prepared);
        // Receipt validation reads retained files only. No executor, key lookup or provider
        // process is constructed by transfer-only sync, including on an unknown execution.
        for (const input of local.inputs ?? [])
          if (input.sequence > 0 && !input.receipt) {
            const bytes = await this.transfer.store.read(input);
            try {
              await this.acknowledge(
                prepared,
                { sequence: input.sequence, input: bytes.toString('utf8'), inputSha256: input.sha256 },
                signal,
                false
              );
            } catch (error) {
              failures.push({ executionId: local.clientExecutionId, error });
            }
          }
        if (acknowledged) {
          if (local.missingCapture) await this.captures(prepared, signal);
          if (local.missingComputation) {
            let { evidence, missing } = await this.computationEvidence(prepared, local.computation, signal);
            if (!local.dispatch) throw new JournalError('conflict');
            const authority = {
              kind: 'continuation_input',
              executionId: local.dispatch.executionId,
              dispatchId: local.dispatch.dispatchId,
            } as const;
            if (evidence) {
              const cacheMissing = await uploadPrivateComputation(this.transfer, prepared, evidence, authority, signal);
              missing ||= cacheMissing;
            }
            // A lost record, a failed original inventory or an unrecoverable retained file cannot be
            // reconstructed from later live files. Archive survivors privately, retaining the
            // historical gap and terminal receipt.
            if (!evidence || evidence.missing || hasCaptureGap(evidence.record))
              await archiveUnknownComputation(
                this.transfer,
                prepared,
                authority,
                signal,
                true,
                evidence ? local.computation?.recordSha256 : undefined
              );
            if (!missing && !(evidence && hasCaptureGap(evidence.record)))
              await this.update(local.clientExecutionId, (value) => {
                value.missingComputation = false;
              });
          }
          continue;
        }
        let outcome: ExecutionOutcome | null;
        try {
          outcome = await recoverReceipt(root, prepared);
        } catch (error) {
          // A corrupt terminal receipt says nothing about intact research beside it. Preserve
          // those survivors under the issued binding, without claiming completion or redispatching.
          try {
            await this.captures(prepared, signal, true);
          } catch (captureError) {
            failures.push({ executionId: local.clientExecutionId, error: executionCacheError(captureError) });
          }
          try {
            if (!local.dispatch) throw new JournalError('conflict');
            await archiveUnknownComputation(
              this.transfer,
              prepared,
              {
                kind: 'continuation_input',
                executionId: local.dispatch.executionId,
                dispatchId: local.dispatch.dispatchId,
              },
              signal,
              true
            );
          } catch (archiveError) {
            failures.push({ executionId: local.clientExecutionId, error: executionCacheError(archiveError) });
          }
          throw error;
        }
        if (outcome) {
          await this.retainOutcome(prepared, outcome);
          await this.deliver(prepared, outcome, signal);
          delivered++;
        } else {
          await this.captures(prepared, signal);
          if (!local.dispatch) throw new JournalError('conflict');
          const incomplete = await archiveUnknownComputation(
            this.transfer,
            prepared,
            {
              kind: 'continuation_input',
              executionId: local.dispatch.executionId,
              dispatchId: local.dispatch.dispatchId,
            },
            signal
          );
          if (incomplete) failures.push({ executionId: local.clientExecutionId, error: new MissingEvidenceError() });
          throw new ProviderError('unknown');
        }
      } catch (error) {
        // Cache loss is an evidence gap, not proof that an issued request never
        // ran. Resume still requires an exact unknown/abandoned server binding
        // before this scoped warning can permit independent work or abandonment.
        failures.push({ executionId: local.clientExecutionId, error: executionCacheError(error) });
      }
    }
    for (const local of (await this.transfer.session.entry()).executions) {
      for (const [present, ErrorType] of [
        [local.quarantinedCapture, QuarantinedEvidenceError],
        [local.missingCapture || local.missingComputation, MissingEvidenceError],
      ] as const)
        if (
          present &&
          !failures.some(
            (failure) => failure.executionId === local.clientExecutionId && failure.error instanceof ErrorType
          )
        )
          failures.push({ executionId: local.clientExecutionId, error: new ErrorType() });
    }
    signal.throwIfAborted();
    const localOnly = (await session.entry()).executions.filter((value) => value.abandonedPreparation).length;
    return { delivered, failures, localOnly };
  }
  private async unreadableBlob(retained: RetainedFile) {
    try {
      await this.transfer.store.read(retained);
      return false;
    } catch (error) {
      return error instanceof JournalError
        ? ['corrupt', 'unsafe', 'storage'].includes(error.reason)
        : ['ENOENT', 'EACCES', 'EPERM', 'EIO', 'ELOOP', 'ENOTDIR'].includes(
            (error as NodeJS.ErrnoException).code ?? ''
          );
    }
  }
  private async captures(prepared: PreparedExecution, signal: AbortSignal, missingInventory = false) {
    const id = prepared.request.executionId,
      taskId = prepared.request.task.id;
    const dispatch = (await this.local(id)).dispatch;
    if (!dispatch) throw new JournalError('conflict');
    const privateAuthority: Authority = {
      kind: 'continuation_input',
      executionId: dispatch.executionId,
      dispatchId: dispatch.dispatchId,
    };
    const names = (await fs.readdir(prepared.directory)).filter((name) => captureNamePattern.test(name)).sort();
    if (names.length > 64) throw new JournalError('storage');
    const expected = missingInventory ? null : await recoverCaptures(path.dirname(prepared.directory), prepared);
    const quarantined =
      names.some((name) => quarantinedNamePattern.test(name)) ||
      !!expected?.some((file) => quarantinedNamePattern.test(file.name));
    const uploads = (await this.transfer.session.entry()).uploads;
    let missing = expected === null;
    for (const file of expected ?? []) {
      if (
        uploads.some(
          (upload) =>
            upload.label === `capture:${id}:${file.name}:${file.sha256}` &&
            upload.finalized &&
            upload.artifact?.sha256 === file.sha256 &&
            upload.artifact.byteLength === file.byteLength
        )
      )
        continue;
      try {
        const bytes = await readCapture(prepared.directory, file.name);
        if (bytes.length !== file.byteLength || digest(bytes) !== file.sha256) missing = true;
      } catch {
        missing = true;
      }
    }
    // Save gaps before transfer: a later network failure must not hide local-only evidence.
    await this.update(id, (value) => {
      value.quarantinedCapture = quarantined;
      value.missingCapture = missing;
    });
    for (const name of names) {
      if (quarantinedNamePattern.test(name)) continue;
      const bytes = await readCapture(prepared.directory, name);
      const file = await this.transfer.store.put(bytes);
      // A partial native capture may grow before a later receipt arrives. Retain each exact
      // version instead of turning an earlier private archive into a filename/hash conflict.
      await this.transfer.upload(
        taskId,
        `capture:${id}:${name}:${file.sha256}`,
        file,
        'private_input',
        async () => privateAuthority,
        signal
      );
    }
    return { quarantined, missing };
  }
  private async computationEvidence(
    prepared: PreparedExecution,
    binding: ExecutionOutcome['computation'],
    signal: AbortSignal
  ) {
    const id = prepared.request.executionId;
    if (binding)
      await this.update(id, (value) => {
        value.computation = binding;
      });
    let evidence: Awaited<ReturnType<typeof readComputationEvidence>> = null;
    let missing = false;
    try {
      evidence = await readComputationEvidence(
        prepared.directory,
        binding,
        async (identity) =>
          (identity.path !== undefined && identity.byteLength !== undefined
            ? await readOriginalComputationFile(prepared, {
                path: identity.path,
                sha256: identity.sha256,
                byteLength: identity.byteLength,
              })
            : null) ?? (await recoverComputationBytes(this.transfer, identity, signal))
      );
      missing = !!evidence?.missing || !!evidence?.record.unrepresentableCommands;
    } catch (error) {
      if (!(error instanceof MissingComputationRecordError)) throw error;
      missing = true;
    }
    if (missing || (evidence && hasCaptureGap(evidence.record)))
      await this.update(id, (value) => {
        value.missingComputation = true;
      });
    return { evidence, missing };
  }
  async deliver(prepared: PreparedExecution, outcome: ExecutionOutcome, signal: AbortSignal) {
    const s = this.transfer.session,
      id = prepared.request.executionId,
      taskId = prepared.request.task.id;
    const local = await this.local(id),
      dispatch = local.dispatch;
    if (!dispatch) throw new JournalError('conflict');
    const issued: Authority = {
      kind: 'issued_dispatch',
      executionId: dispatch.executionId,
      dispatchId: dispatch.dispatchId,
    };
    const { quarantined, missing } = await this.captures(prepared, signal);
    // The exact raw response is retained privately. Public derivatives contain only returned
    // research data/files, never native protocol input echoes or assistant continuation context.
    const derivative = {
      research: outcome.research,
      identity: outcome.identity,
      failure: outcome.failure,
      usage: outcome.usage,
    };
    const privateTexts = privateInputTexts(prepared.request);
    const containsPrivate = (value: unknown): boolean =>
      typeof value === 'string'
        ? containsEncodedText(value, privateTexts)
        : Array.isArray(value)
          ? value.some(containsPrivate)
          : value !== null && typeof value === 'object'
            ? Object.entries(value).some(([key, item]) => containsPrivate(key) || containsPrivate(item))
            : false;
    // Commands, their output and produced files are published with the log, so an echo there counts too.
    let { evidence: computationEvidence, missing: computationMissing } = await this.computationEvidence(
      prepared,
      outcome.computation,
      signal
    );
    const previousOutput = (await s.entry()).uploads.find((upload) => upload.label === `output:${id}`);
    // Echo detection is deterministic for the derivative itself; a computation echo found once is
    // remembered in withheldOutput. A private registration of the derivative is not proof of an echo:
    // an evidence gap alone may have caused it (see the public successor label below).
    const echoed =
      prepared.request.task.kind !== 'solve_preparation' &&
      (local.withheldOutput ||
        containsPrivate(derivative) ||
        (computationEvidence !== null &&
          (computationEvidence.record.privateEcho ||
            containsPrivate(computationEvidence.record) ||
            computationEvidence.files.some((file) => containsPrivate(file.bytes.toString('utf8'))))));
    // Withholding an echo is monotonic, including when a later attempt can no longer read the echoing
    // file. An evidence gap alone is not: restored hash-bound evidence may still complete the result.
    if (echoed)
      await this.update(id, (value) => {
        value.withheldOutput = true;
      });
    let privateEcho = echoed || (prepared.request.task.kind !== 'solve_preparation' && computationMissing);
    // Publish computation before deciding the derivative's purpose. Cache corruption is a durable
    // gap, even when original files remain readable; it must not block the terminal failure receipt.
    type UploadedComputation = NonNullable<Awaited<ReturnType<typeof uploadComputationLog>>>;
    let computation: Pick<UploadedComputation, 'log'> | undefined;
    let computationFiles: UploadedComputation['files'] = [];
    if (computationEvidence) {
      const shown = publicComputation(computationEvidence, prepared.request.task.model.provider);
      // Host-path protection may withhold the log without making independently returned research
      // a private-input echo. Archive the exact computation privately and omit its public reference.
      if (privateEcho || computationMissing || !shown) {
        const cacheMissing = await uploadPrivateComputation(
          this.transfer,
          prepared,
          computationEvidence,
          issued,
          signal
        );
        computationMissing ||= cacheMissing;
      } else if (outcome.state !== 'rejected_before_execution') {
        // The central archive keeps the exact record (original command text, host-path list) and every
        // original file whose public form differs; identical files are archived as the log's own artifacts.
        const originals = computationEvidence.files.filter(
          (file, index) => !file.bytes.equals(shown.files[index]!.bytes)
        );
        if (
          await uploadPrivateComputation(
            this.transfer,
            prepared,
            { ...computationEvidence, files: originals },
            issued,
            signal
          )
        )
          computationMissing = true;
        else {
          const uploaded = await uploadComputationLog(this.transfer, prepared, computationEvidence, issued, signal);
          if (uploaded) {
            computation = { log: uploaded.log };
            computationFiles = uploaded.files;
          }
        }
        if (!computation) {
          computationMissing = true;
          // The private record still retains command outputs if a standalone output blob is damaged.
          await uploadPrivateComputation(this.transfer, prepared, computationEvidence, issued, signal);
        }
      }
    }
    if (computationMissing) {
      privateEcho = true;
      await this.update(id, (value) => {
        value.missingComputation = true;
      });
    }
    const wanted =
      prepared.request.task.kind === 'solve_preparation' || privateEcho ? 'private_input' : 'research_output';
    // A derivative archived privately only because of an evidence gap does not bind its public successor
    // once hash-bound evidence is restored. A published derivative stays published; a later echo only
    // withholds the partial-output reference.
    const successor = previousOutput?.purpose === 'private_input' && wanted === 'research_output';
    const purpose = successor ? wanted : (previousOutput?.purpose ?? wanted);
    const outputBytes = Buffer.from(canonicalTransportJson(derivative));
    const full = await this.transfer.upload(
      taskId,
      successor ? `output:${id}:public` : `output:${id}`,
      await this.transfer.store.put(outputBytes),
      purpose,
      async () => (privateEcho ? { ...issued, kind: 'continuation_input' } : issued),
      signal
    );
    // A known failure can be reported without publishing undecodable raw bytes, which
    // may still contain credentials. Never claim a successful result with that gap.
    if (quarantined && !outcome.failure) throw new QuarantinedEvidenceError();
    if (missing && !outcome.failure) throw new MissingEvidenceError();
    // Apply the same normalization to recovered outcomes written by older clients.
    const profile = outcome.profile
      ? {
          ...outcome.profile,
          ...(outcome.profile.control
            ? { control: publicNativeControl(outcome.profile.control, containsPrivate) }
            : {}),
          effective: {
            ...outcome.profile.effective,
            effort: publicEffort(prepared.request.task.model.provider, outcome.profile.effective.effort),
          },
        }
      : undefined;
    const observation = executionObservationSchema.parse({
      observedModelId: containsPrivate(outcome.identity.effectiveModel) ? null : outcome.identity.effectiveModel,
      adapter: prepared.request.task.model.mode === 'api_key' ? 'direct-api' : 'native-cli',
      // The harness that actually ran; legacy receipts (version-gated) used the prepared one.
      adapterVersion: outcome.harnessVersion ?? prepared.adapterVersion,
      providerRequestId: containsPrivate(outcome.identity.requestId) ? null : outcome.identity.requestId,
      providerSessionId: containsPrivate(outcome.identity.sessionId) ? null : outcome.identity.sessionId,
      observedTools: [...outcome.observedTools],
      usage: outcome.reportedUsage ?? { inputTokens: null, outputTokens: null, cachedTokens: null, costMicrousd: null },
      ...(profile ? { profile } : {}),
    });
    // V4 is still unadvertised: there are no historical pre-control V4 invocations.
    // The server requires this proof for every V4 native receipt; V1–V3 keep their old rules.
    const controlledNative =
      compactProfile(prepared.request.task.profile) && prepared.request.task.model.mode === 'subscription';
    const nativeSettled =
      !controlledNative ||
      hasSettledNativeControl(observation.profile, {
        ...outcome.identity,
        sessionId: observation.providerSessionId,
        requestId: observation.providerRequestId,
      });
    const operation = (await s.entry()).operations?.find(
      (value) => value.label === `dispatch:${id}` && value.state === 'acknowledged'
    );
    const original = researchOperations.dispatch.response.parse(operation?.response);
    if (canonicalTransportJson(original.dispatch) !== canonicalTransportJson(dispatch))
      throw new JournalError('conflict');
    const binding = {
      executionId: dispatch.executionId,
      dispatchId: dispatch.dispatchId,
      taskRevision: original.task.revision,
    };
    let completed = false;
    if (
      !privateEcho &&
      !computationMissing &&
      nativeSettled &&
      outcome.state === 'returned' &&
      !outcome.failure &&
      outcome.research
    ) {
      let output: TaskOutput | null = null;
      const result = outcome.research.result;
      if (result.kind === 'solve_preparation') {
        const prompt = await this.transfer.upload(
          taskId,
          `prepared-prompt:${id}`,
          await this.transfer.store.put(Buffer.from(result.preparedPrompt)),
          'private_input',
          async () => issued,
          signal
        );
        output = { ...result, preparedPrompt: prompt };
      } else if (result.kind === 'solve') {
        const reliable = reliableProfile(prepared.request.task.profile);
        const shown =
          computationEvidence && computation
            ? publicComputation(computationEvidence, prepared.request.task.model.provider)
            : null;
        let files: SnapshotFile[] | null;
        const capture = shown && computation ? { log: computation.log, files: shown.files } : undefined;
        try {
          files =
            'format' in outcome.research
              ? compactSnapshotFiles(outcome.research.files, prepared.request.task.model.provider, capture)
              : reliable
                ? snapshotFiles(outcome.research.files, prepared.request.task.model.provider, capture)
                : outcome.research.files.map((file) => ({ path: file.path, bytes: Buffer.from(file.text) }));
        } catch (error) {
          if (!(error instanceof ProviderError) || error.kind !== 'invalid_output') throw error;
          // The full manifest and capture are already retained. An invalid selection cannot invent a result.
          files = null;
        }
        if (files) {
          let resultPath = reliable ? snapshotResultPath(files) : 'result.json';
          while (
            !reliable &&
            files.some(
              (file) =>
                transportPathKey(file.path) === resultPath || transportPathKey(file.path).startsWith(`${resultPath}/`)
            )
          )
            resultPath = `_${resultPath}`;
          const entries: SnapshotEntry[] = [
            {
              relativePath: resultPath,
              ...(reliable
                ? { provenance: { origin: 'model_returned' as const, execution: 'unverified' as const } }
                : {}),
              artifact: await this.transfer.upload(
                taskId,
                `result:${id}`,
                await this.transfer.store.put(Buffer.from(canonicalTransportJson(result))),
                'research_output',
                async () => issued,
                signal
              ),
            },
          ];
          const existingLabels = new Set((await s.entry()).uploads.map((upload) => upload.label));
          for (const file of files) {
            const label = `${reliable ? 'snapshot-file' : 'file'}:${id}:${await transportDigest(file.path)}`;
            const retained = await this.transfer.store.put(file.bytes);
            const provenance = file.provenance;
            // Reuse only this execution's verified public capture. An older journaled upload label
            // keeps precedence, so pending manifests and acknowledgments retain their original refs.
            const captured =
              reliable &&
              !existingLabels.has(label) &&
              provenance &&
              'computationLog' in provenance &&
              provenance.computationLog.id === computation?.log.id
                ? computationFiles.find(
                    (value) =>
                      value.path === provenance.path &&
                      value.artifact.sha256 === retained.sha256 &&
                      value.artifact.byteLength === retained.byteLength
                  )
                : undefined;
            entries.push({
              relativePath: file.path,
              ...(provenance ? { provenance } : {}),
              artifact:
                captured?.artifact ??
                (await this.transfer.upload(taskId, label, retained, 'research_output', async () => issued, signal)),
            });
          }
          try {
            let selectedEntries = entries;
            const frozenSnapshot = (await s.entry()).operations?.some(
              (value) => value.label === `snapshot:${id}` && value.state !== 'rejected'
            );
            const selection = reliable && !frozenSnapshot ? selectSnapshotEntries(entries) : null;
            if (selection) {
              const artifact = await this.transfer.upload(
                taskId,
                `snapshot-selection:${id}`,
                await this.transfer.store.put(selection.bytes),
                'research_output',
                async () => issued,
                signal
              );
              selectedEntries = [...selection.selected, { ...selection.metadata, artifact }];
            }
            const snapshot = await this.transfer.snapshot(taskId, `snapshot:${id}`, selectedEntries, issued, signal);
            output = { ...result, snapshotId: snapshot.snapshotId };
          } catch (error) {
            if (!(error instanceof SnapshotLimitError)) throw error;
            // Every file and the full returned answer remain retained above.
          }
        }
      } else output = result;
      if (output) {
        taskOutputSchema.parse(output);
        const outputSha256 = await transportDigest(output);
        const body = (key: string) => ({
          ...s.mutation(key),
          ...binding,
          output,
          outputSha256,
          fullOutput: full,
          observation,
          ...(computation ? { computation } : {}),
        });
        let fits = true;
        try {
          // Check the complete wire envelope, not only the provider's larger research
          // budget. The mutation allocates a UUID key of the same encoded length.
          encodeMessage('complete', { taskId }, body(randomUUID()));
        } catch (error) {
          if (!(error instanceof ServiceError) || error.code !== 'MESSAGE_TOO_LARGE') throw error;
          fits = false;
        }
        if (fits) {
          await s.mutate(`complete:${id}`, 'complete', { taskId }, body, signal);
          completed = true;
        }
      }
      // Oversized research and its uploaded files remain retained above. Send the bounded
      // failure with their full-output reference instead of replaying an unsendable body.
    }
    if (!completed) {
      // An archive gap must not downgrade an invocation-wide model/refusal stop to a lane failure.
      const reason =
        outcome.failure === 'model_rollback' || outcome.failure === 'refusal'
          ? 'model_rollback'
          : computationMissing
            ? 'local_storage'
            : outcome.failure === 'allowance_exhausted'
              ? prepared.request.task.model.mode === 'api_key'
                ? 'billing_exhausted'
                : 'capacity_exhausted'
              : outcome.failure === 'rate_limited'
                ? 'retryable_throttle'
                : outcome.failure === 'authentication'
                  ? 'provider_auth'
                  : outcome.failure &&
                      ['unsupported_capability', 'unsupported_version', 'missing_binary'].includes(outcome.failure)
                    ? 'unsupported_capability'
                    : outcome.failure === 'storage'
                      ? 'local_storage'
                      : outcome.failure === 'cancelled'
                        ? 'participant_interrupted'
                        : 'provider_failure';
      // go-v1.10 (#54): a definite failure settles with its evidence, so a non-laned invocation is never stranded; an
      // uncertain one (no terminal, a lost receipt, a private echo without a publishable capture) still reconciles.
      const settlement =
        reason === 'provider_failure' && !privateEcho
          ? definiteSettlement(prepared.request.task.profile, outcome, observation, nativeSettled)
          : null;
      await s.mutate(
        `failure:${id}`,
        'failure',
        { taskId },
        (key) => ({
          ...s.mutation(key),
          ...binding,
          reason,
          executionStatus: settlement
            ? 'failed'
            : outcome.state === 'rejected_before_execution' &&
                !local.inputs?.some((input) => input.sequence > 0 && input.receipt)
              ? 'rejected_before_execution'
              : outcome.state === 'unknown' || !nativeSettled
                ? 'unknown'
                : 'interrupted',
          // Rejected prompt echoes are complete private evidence, never a public partial result.
          partialOutput: privateEcho ? null : full,
          observation,
          ...(computation ? { computation } : {}),
          ...(settlement ? { settlement } : {}),
        }),
        signal
      );
    }
    // A publishable partial log does not erase the original inventory gap. Sync still archives survivors.
    const captureIncomplete = !!computationEvidence && hasCaptureGap(computationEvidence.record);
    if (!computationMissing && !captureIncomplete)
      await this.update(id, (value) => {
        value.missingComputation = false;
      });
    const workflow = await s.refresh(signal);
    if (quarantined) throw new QuarantinedEvidenceError();
    if (missing || computationMissing || captureIncomplete) throw new MissingEvidenceError();
    return workflow;
  }
}
