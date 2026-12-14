import { randomUUID } from 'node:crypto';
import { researchProtocolVersion, canonicalTransportJson } from '@coldharvest/contracts/go-v1';
import { Journal, JournalError, type Invocation } from '../persistence/journal.ts';
import { DevelopmentService } from '../development/service.ts';
import {
  encodeMessage,
  ServiceError,
  type JsonOperation,
  type ServiceBody,
  type ServiceParams,
  type ServiceResponse,
} from '../service/messages.ts';

export type Mutation = Exclude<
  JsonOperation,
  | 'devLogin'
  | 'startGo'
  | 'startCollection'
  | 'latestWorkflow'
  | 'getWorkflow'
  | 'getEvidence'
  | 'getTask'
  | 'getArtifact'
  | 'getSnapshot'
  | 'getExecutionInputs'
>;
export class ResearchSession {
  private queue: Promise<unknown> = Promise.resolve();
  private readQueue: Promise<unknown> = Promise.resolve();
  readonly journal: Journal;
  readonly service: DevelopmentService;
  readonly accountId: string;
  readonly receipt: string;
  readonly invocationId: string;
  readonly workerId: string | undefined;
  constructor(
    journal: Journal,
    service: DevelopmentService,
    accountId: string,
    receipt: string,
    invocationId: string,
    workerId?: string
  ) {
    this.journal = journal;
    this.service = service;
    this.accountId = accountId;
    this.receipt = receipt;
    this.invocationId = invocationId;
    this.workerId = workerId;
  }
  async entry(): Promise<Invocation> {
    const entry = (await this.journal.load(this.accountId)).invocations.find(
      (value) => value.invocationId === this.invocationId
    );
    if (!entry) throw new JournalError('conflict');
    return entry;
  }
  async refresh(signal: AbortSignal) {
    // Separate from the mutation queue: authority acquisition already runs inside mutations.
    const work = this.readQueue.then(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const previous = (await this.entry()).workflow;
        if (!previous) throw new JournalError('conflict');
        const { workflow } = await this.service.call(
          'getWorkflow',
          { workflowId: previous.id },
          undefined,
          this.receipt,
          signal,
          { includeNoveltyStanding: '1' }
        );
        let retry = false;
        await this.journal.update(this.accountId, this.invocationId, (entry) => {
          // Reassessment can advance without changing the workflow revision. Another process's
          // newer read must not be overwritten by this in-flight response; reread instead.
          if (entry.workflow && entry.workflow.revision > workflow.revision) return;
          const currentHead = entry.workflow?.noveltyStanding?.assessmentId;
          if (
            currentHead !== previous.noveltyStanding?.assessmentId &&
            currentHead !== workflow.noveltyStanding?.assessmentId
          ) {
            retry = true;
            return;
          }
          entry.workflow = workflow;
        });
        if (!retry) return (await this.entry()).workflow!;
      }
      throw new ServiceError('REVISION_CONFLICT');
    });
    this.readQueue = work.catch(() => {});
    return work;
  }
  async authority(signal: AbortSignal) {
    const workflow = await this.refresh(signal);
    const entry = await this.entry();
    if (
      !workflow.lease ||
      workflow.lease.workerId !== (this.workerId ?? entry.workerId) ||
      Date.parse(workflow.lease.expiresAt) <= Date.now()
    )
      throw new ServiceError('LEASE_LOST');
    return {
      kind: 'current_lease' as const,
      workflowRevision: workflow.revision,
      lease: { workerId: workflow.lease.workerId, generation: workflow.lease.generation },
    };
  }
  async currentTask(taskId: string, signal: AbortSignal) {
    const { task } = await this.service.call('getTask', { taskId }, undefined, this.receipt, signal);
    const workflow = (await this.entry()).workflow;
    if (task.workflowId !== workflow?.id) throw new ServiceError('INVALID_RESPONSE');
    return task;
  }
  // Lease revisions cover binary uploads as well as JSON mutations. Keep authority
  // acquisition and the complete request in the same queue as lease renewal.
  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(work);
    this.queue = pending.catch(() => {});
    return pending;
  }
  async mutate<K extends Mutation>(
    label: string,
    operation: K,
    params: ServiceParams<K>,
    build: (key: string) => Promise<ServiceBody<K>> | ServiceBody<K>,
    signal: AbortSignal
  ): Promise<ServiceResponse<K>> {
    return this.exclusive(async () => {
      const entry = await this.entry();
      let pending = entry.operations?.findLast((value) => value.label === label && value.state !== 'rejected');
      if (
        pending &&
        (pending.operation !== operation || canonicalTransportJson(pending.params) !== canonicalTransportJson(params))
      )
        throw new JournalError('conflict');
      if (!pending) {
        const key = randomUUID();
        const body = await build(key);
        encodeMessage(operation, params, body);
        pending = {
          key,
          label,
          operation,
          params: params as Record<string, unknown>,
          body,
          state: 'pending',
          response: null,
        };
        const saved = pending;
        await this.journal.update(this.accountId, this.invocationId, (value) => {
          // Another recovery process may have allocated this logical operation while we
          // built its body. Select the durable key under the account journal's write lock.
          const existing = value.operations?.findLast((item) => item.label === label && item.state !== 'rejected');
          if (existing) pending = structuredClone(existing);
          else (value.operations ??= []).push(saved);
        });
      }
      if (pending.operation !== operation || canonicalTransportJson(pending.params) !== canonicalTransportJson(params))
        throw new JournalError('conflict');
      if (pending.state === 'acknowledged') return pending.response as ServiceResponse<K>;
      // The exact request, including stale lease/revisions, survives an uncertain response.
      // A frozen replay only acknowledges that operation; callers must refresh before new work.
      let response: ServiceResponse<K>;
      try {
        response = await this.service.call(operation, params, pending.body as ServiceBody<K>, this.receipt, signal);
      } catch (error) {
        if (
          error instanceof ServiceError &&
          [
            'REVISION_CONFLICT',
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
          ].includes(error.code)
        ) {
          const key = pending.key;
          await this.journal.update(this.accountId, this.invocationId, (value) => {
            value.operations!.find((item) => item.key === key)!.state = 'rejected';
          });
        }
        throw error;
      }
      const key = pending.key;
      await this.journal.update(this.accountId, this.invocationId, (value) => {
        const item = value.operations!.find((item) => item.key === key)!;
        if (item.state === 'acknowledged') {
          // Two callers may receive the original receipt and its replay before either
          // journals it. Preserve the first acknowledgment; only the replay flag differs.
          const saved = item.response as ServiceResponse<K>;
          if (
            canonicalTransportJson({ ...saved, replayed: false }) !==
            canonicalTransportJson({ ...response, replayed: false })
          )
            throw new JournalError('conflict');
          response = saved;
          return;
        }
        if (item.state !== 'pending') throw new JournalError('conflict');
        item.response = response;
        item.state = 'acknowledged';
      });
      return response;
    });
  }
  mutation(key: string) {
    return { protocol: researchProtocolVersion, idempotencyKey: key };
  }
}
