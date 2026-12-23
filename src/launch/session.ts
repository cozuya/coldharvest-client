// One command's view of one go-v2 invocation: the journaled workflow, the lease authority this worker
// holds, and exactly-once server mutations. A mutation's complete request is journaled before it is sent,
// so an uncertain reply is answered by replaying the same bytes under the same idempotency key.
import { randomUUID } from 'node:crypto';
import {
  canonicalTransportJson,
  researchContractRevision,
  type researchOperations,
} from '@coldharvest/contracts/go-v2';
import type { z } from 'zod';
import { compactReceipt, LaunchJournal, LaunchJournalError, restoreReceipt, type LaunchInvocation } from './journal.ts';
import {
  encodeLaunchMessage,
  launchMutation,
  LaunchService,
  LaunchServiceError,
  type LaunchBody,
  type LaunchOperation,
  type LaunchParams,
  type LaunchResponse,
} from './service.ts';

export type LaunchWorkflow = z.infer<(typeof researchOperations)['getWorkflow']['response']>['workflow'];
export type LaunchTask = z.infer<(typeof researchOperations)['getTask']['response']>['task'];
/** Journaled mutations: every POST except login and the starts (the invocation's first request) and `wait`. */
export type LaunchMutation = Exclude<
  LaunchOperation,
  | 'devLogin'
  | 'guestLogin'
  | 'accountAuthorization'
  | 'accountLogin'
  | 'session'
  | 'registries'
  | 'startGo'
  | 'startRun'
  | 'startTarget'
  | 'startCollection'
  | 'latestWorkflow'
  | 'getWorkflow'
  | 'getEvidence'
  | 'getTask'
  | 'getArtifact'
  | 'getSnapshot'
  | 'getTarget'
  | 'getTargetHistory'
  | 'wait'
  | 'heartbeat'
>;
/** Whether a journaled request body names a client revision other than this one's. */
const olderRevision = (body: unknown): boolean => {
  const revision = (body as { client?: { contractRevision?: unknown } } | null)?.client?.contractRevision;
  return typeof revision === 'string' && revision !== researchContractRevision;
};
/** A refusal that settles the journaled request: replaying the same bytes can never succeed. */
export const settlingRefusals: readonly LaunchServiceError['code'][] = [
  'REVISION_CONFLICT',
  'SETTINGS_CONFLICT',
  'LEASE_LOST',
  'INVALID_TRANSITION',
  'CONTENT_CONFLICT',
  'IDEMPOTENCY_CONFLICT',
  'INPUT_REQUIRED',
  'DISPATCH_UNKNOWN',
  'FORBIDDEN',
  'CAPABILITY_UNAVAILABLE',
  'NOT_LATEST',
  'WORKFLOW_ACTIVE',
  'OUTPUT_INVALID',
  'UPLOAD_INCOMPLETE',
  'BAD_REQUEST',
  'NOT_FOUND',
];
/** Another request already on record does what this one would: the caller reads the journal again. */
export class MutationClaimed extends Error {}
/**
 * The reasons a GO is closed for the run that replaces it (`switchTo`): the participant chose another candidate (#157),
 * or (#193) Opus 5.6 declined the one put next for this account here earlier, so it runs on the ordinary route instead.
 */
export const switchReasons: readonly string[] = ['participant_chose_another_candidate', 'solve_model_declined'];
export class LaunchSession {
  private queue: Promise<unknown> = Promise.resolve();
  private readQueue: Promise<unknown> = Promise.resolve();
  readonly journal: LaunchJournal;
  readonly service: LaunchService;
  /** Local journal/evidence namespace; a confirmed guest claim retains the original location. */
  readonly accountId: string;
  readonly participantId: string;
  readonly claimedGuests: readonly string[];
  readonly claimedIndexPending: boolean;
  /** The current session receipt. `ch login` replaces it; work already dispatched stays deliverable. */
  receipt: string;
  readonly invocationId: string;
  /**
   * The worker this command acts as, fixed for the session's life. A later `resume` records its own worker in
   * the shared journal; this session must then lose its authority, never inherit the successor's lease.
   */
  readonly workerId: string;
  constructor(
    journal: LaunchJournal,
    service: LaunchService,
    accountId: string,
    receipt: string,
    invocationId: string,
    workerId: string,
    ownership?: { participantId: string; claimedGuests?: readonly string[]; claimedIndexPending?: boolean }
  ) {
    this.journal = journal;
    this.service = service;
    this.accountId = accountId;
    this.participantId = ownership?.participantId ?? accountId;
    this.claimedGuests = ownership?.claimedGuests ?? [];
    this.claimedIndexPending = ownership?.claimedIndexPending ?? false;
    this.receipt = receipt;
    this.invocationId = invocationId;
    this.workerId = workerId;
  }
  async entry(): Promise<LaunchInvocation> {
    // A compacted attempt is read back whole from its archive (#179 compaction): an archive that fails its checks
    // refuses this attempt alone.
    const entry = await this.journal.entry(this.accountId, this.invocationId);
    if (!entry) throw new LaunchJournalError('conflict');
    return entry;
  }
  /** #156 (B4): records what a GO's participant chose about its next candidate (the journal's `switchTo`, `asksNext`). */
  async note(fields: Pick<LaunchInvocation, 'switchTo' | 'asksNext'>): Promise<void> {
    await this.journal.update(this.accountId, this.invocationId, (entry) => {
      Object.assign(entry, fields);
    });
  }
  /**
   * #156 (B4): saves the candidate a GO is to be closed for, unless a close for an earlier choice is already
   * journaled: that choice stands, and is the one returned. In one journal transaction, so every command closing this
   * GO reads back the same candidate once the close is journaled.
   */
  async claimSwitch(targetNo: number): Promise<number> {
    let chosen = targetNo;
    await this.journal.update(this.accountId, this.invocationId, (entry) => {
      const closing = entry.operations.some(
        (operation) =>
          operation.operation === 'closeAttempt' &&
          operation.state !== 'rejected' &&
          switchReasons.includes((operation.body as { reason?: string }).reason ?? '')
      );
      if (closing && entry.switchTo !== undefined) chosen = entry.switchTo;
      else entry.switchTo = targetNo;
    });
    return chosen;
  }
  /** Journals a workflow projection the server returned, unless a newer one is already held. */
  async adopt(workflow: LaunchWorkflow): Promise<LaunchWorkflow> {
    // An unchanged projection is not written again: heartbeats and authority reads happen constantly.
    const held = (await this.entry()).workflow;
    if (
      held &&
      (held.revision > workflow.revision || canonicalTransportJson(held) === canonicalTransportJson(workflow))
    )
      return held;
    await this.journal.update(this.accountId, this.invocationId, (entry) => {
      if (entry.workflow && entry.workflow.revision > workflow.revision) return;
      entry.workflow = workflow;
    });
    return (await this.entry()).workflow!;
  }
  async refresh(signal: AbortSignal): Promise<LaunchWorkflow> {
    // Separate from the mutation queue: authority acquisition already runs inside mutations.
    const work = this.readQueue.then(async () => {
      const previous = (await this.entry()).workflow;
      if (!previous) throw new LaunchJournalError('conflict');
      const { workflow } = await this.service.call(
        'getWorkflow',
        { workflowId: previous.id },
        undefined,
        this.receipt,
        signal
      );
      return this.adopt(workflow);
    });
    this.readQueue = work.catch(() => {});
    return work;
  }
  /** The lease this worker holds on the current revision, or LEASE_LOST. */
  async authority(signal: AbortSignal) {
    const workflow = await this.refresh(signal);
    if (
      !workflow.lease ||
      workflow.lease.workerId !== this.workerId ||
      Date.parse(workflow.lease.expiresAt) <= Date.now()
    )
      throw new LaunchServiceError('LEASE_LOST');
    return {
      workflowId: workflow.id,
      workflowRevision: workflow.revision,
      lease: { workerId: workflow.lease.workerId, generation: workflow.lease.generation },
    };
  }
  async task(taskId: string, signal: AbortSignal): Promise<LaunchTask> {
    const { task } = await this.service.call('getTask', { taskId }, undefined, this.receipt, signal);
    if (task.id !== taskId || task.workflowId !== (await this.entry()).workflow?.id)
      throw new LaunchServiceError('INVALID_RESPONSE');
    return task;
  }
  /**
   * Lease revisions cover binary uploads as well as JSON mutations, and every mutation advances the
   * revision. Authority acquisition and the complete request share one queue with lease renewal.
   */
  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(work);
    this.queue = pending.catch(() => {});
    return pending;
  }
  /**
   * One logical server mutation, exactly once. `label` names it within the invocation: a second call with
   * the label returns the journaled acknowledgment, or replays the journaled request if its reply was lost.
   * A refusal that can never succeed on replay settles the record, so a later call builds a new request.
   */
  async mutate<K extends LaunchMutation>(
    label: string,
    operation: K,
    params: LaunchParams<K>,
    build: (key: string) => Promise<LaunchBody<K>> | LaunchBody<K>,
    signal: AbortSignal,
    /**
     * Asked under the journal's write lock, when this call would record a new request: false leaves the
     * journal as it is and ends the call with `MutationClaimed`. Two requests under different labels that
     * must never both be made (two ways of registering one file) each name the other here.
     */
    claim?: (entry: LaunchInvocation) => boolean
  ): Promise<LaunchResponse<K>> {
    return this.exclusive(async () => {
      const entry = await this.entry();
      const matches = (value: { operation: string; params: unknown }) =>
        value.operation === operation && canonicalTransportJson(value.params) === canonicalTransportJson(params);
      let pending = entry.operations.findLast((value) => value.label === label && value.state !== 'rejected');
      // go-v2.2 (#67 H05): a request an older client journaled, its reply never seen, cannot be sent again: this
      // client and the service speak only the current revision. It is settled as a refusal settles it (its bytes
      // stay as they were sent), and the call is made afresh under a new key.
      if (pending?.state === 'pending' && olderRevision(pending.body)) {
        const stale = pending.key;
        await this.journal.update(this.accountId, this.invocationId, (value) => {
          const item = value.operations.find((item) => item.key === stale)!;
          if (item.state === 'pending') item.state = 'rejected';
        });
        pending = undefined;
      }
      if (pending && !matches(pending)) throw new LaunchJournalError('conflict');
      if (!pending) {
        const key = randomUUID();
        const body = await build(key);
        encodeLaunchMessage(operation, params, body);
        const saved = {
          key,
          label,
          operation,
          params: params as Record<string, unknown>,
          body,
          state: 'pending' as const,
          response: null,
        };
        pending = saved;
        await this.journal.update(this.accountId, this.invocationId, (value) => {
          // Another recovery process may have allocated this logical operation while its body was built.
          // The durable key is chosen under the journal's write lock.
          const existing = value.operations.findLast((item) => item.label === label && item.state !== 'rejected');
          if (existing) pending = structuredClone(existing);
          else if (claim && !claim(value)) pending = undefined;
          else value.operations.push(saved);
        });
        if (!pending) throw new MutationClaimed();
        if (!matches(pending)) throw new LaunchJournalError('conflict');
      }
      if (pending.state === 'acknowledged')
        return restoreReceipt(pending.response as LaunchResponse<K>, (await this.entry()).workflow);
      const key = pending.key;
      let response: LaunchResponse<K>;
      try {
        // The exact request, stale lease and revision included, survives an uncertain response.
        response = await this.service.call(operation, params, pending.body as LaunchBody<K>, this.receipt, signal);
      } catch (error) {
        if (error instanceof LaunchServiceError && settlingRefusals.includes(error.code))
          await this.journal.update(this.accountId, this.invocationId, (value) => {
            value.operations.find((item) => item.key === key)!.state = 'rejected';
          });
        throw error;
      }
      await this.journal.update(this.accountId, this.invocationId, (value) => {
        const item = value.operations.find((item) => item.key === key)!;
        if (item.state === 'acknowledged') {
          // Two callers may receive the original receipt and its replay before either journals it.
          // The first acknowledgment is kept; only the replay flag may differ.
          if (
            canonicalTransportJson({ ...(item.response as object), replayed: false }) !==
            canonicalTransportJson({ ...compactReceipt(response), replayed: false })
          )
            throw new LaunchJournalError('conflict');
          return;
        }
        if (item.state !== 'pending') throw new LaunchJournalError('conflict');
        // The invocation keeps the one latest projection; the receipt keeps a reference to it.
        const workflow = (response as { workflow?: LaunchWorkflow | null }).workflow;
        if (workflow && entry.workflow?.id === workflow.id && (value.workflow?.revision ?? 0) <= workflow.revision)
          value.workflow = workflow;
        item.response = compactReceipt(response);
        item.state = 'acknowledged';
      });
      return response;
    });
  }
  /** A workflow mutation under this worker's current lease and revision. */
  async control<K extends 'pause' | 'continueSearch'>(
    label: string,
    operation: K,
    extra: Omit<LaunchBody<K>, 'protocol' | 'idempotencyKey' | 'workflowRevision' | 'lease'>,
    signal: AbortSignal
  ): Promise<LaunchResponse<K>> {
    const workflowId = (await this.entry()).workflow!.id;
    return this.mutate(
      label,
      operation,
      { workflowId } as LaunchParams<K>,
      async (key) => {
        const authority = await this.authority(signal);
        return {
          ...launchMutation(key),
          workflowRevision: authority.workflowRevision,
          lease: authority.lease,
          ...extra,
        } as unknown as LaunchBody<K>;
      },
      signal
    );
  }
}
