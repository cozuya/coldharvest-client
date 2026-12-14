import { hasSettledNativeControl } from './native-control.ts';
import { z } from 'zod';
import { profileBinding } from '../service/profiles.ts';
import {
  canonicalTransportJson,
  idSchema,
  profileObservationSchema,
  executionObservationSchema,
} from '@coldharvest/contracts/go-v1';
import {
  captureInventoryLimit,
  observedToolsLimit,
  checkPrepared,
  readPrivate,
  digest,
  captureNamePattern,
} from './storage.ts';
import {
  ProviderError,
  providerLimits,
  anyResearchSchema,
  harnessVersionPattern,
  launchOf,
  launchOutcomeSchema,
  checkLaunchReceipt,
  parseAnyResearch,
  type AnyRequest,
  type AnyResearch,
  type PreparedExecution,
  type ExecutionOutcome,
  type ResearchFor,
} from './types.ts';
import { compactProfile } from './profile-format.ts';
import { ensureUsageLedger } from './usage-ledger.ts';

const identitySchema = z.strictObject({
  executionId: idSchema,
  taskId: idSchema,
  requestedModel: z.string().min(1).max(200),
  requestedEffort: z.string().min(1).max(200),
  effectiveModel: z.string().min(1).max(200).nullable(),
  effectiveEffort: z.string().min(1).max(200).nullable(),
  sessionId: z.string().min(1).max(200).nullable(),
  requestId: z.string().min(1).max(200).nullable(),
});
const outcomeSchema = z.strictObject({
  inputSha256: z.string().regex(/^[a-f0-9]{64}$/),
  outcomeSha256: z.string().regex(/^[a-f0-9]{64}$/),
  capturesSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  captures: z
    .array(
      z.strictObject({
        name: z.string().max(100).regex(captureNamePattern),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        byteLength: z.number().int().min(0).max(providerLimits.streamBytes),
      })
    )
    .max(captureInventoryLimit)
    .optional(),
  outcome: z.strictObject({
    identity: identitySchema,
    state: z.enum(['returned', 'rejected_before_execution', 'unknown', 'interrupted']),
    failure: z
      .enum([
        'missing_binary',
        'unsupported_version',
        'authentication',
        'unsupported_capability',
        'input_too_large',
        'allowance_exhausted',
        'rate_limited',
        'model_rollback',
        'refusal',
        'cancelled',
        'timeout',
        'transport',
        'invalid_output',
        'tool_limit',
        'turn_limit',
        'continuation_limit',
        'output_limit',
        'output_budget',
        'reasoning_budget',
        'computation_budget',
        'storage',
        'unknown',
      ])
      .nullable(),
    research: anyResearchSchema.nullable(),
    launch: launchOutcomeSchema.optional(),
    // A go-v2 API-key execution may make more calls across its requests than one request's ceiling.
    observedTools: z.array(z.string().min(1).max(200)).max(observedToolsLimit),
    usage: z.record(z.string(), z.unknown()).nullable(),
    profile: profileObservationSchema.optional(),
    reportedUsage: executionObservationSchema.shape.usage.optional(),
    detail: z
      .string()
      .min(1)
      .max(400)
      .regex(/^[\x20-\x7e]+$/)
      .optional(),
    harnessVersion: z.string().regex(harnessVersionPattern).optional(),
    responseTerminal: z.literal(true).optional(),
    computation: z.strictObject({ recordSha256: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
    directory: z.string(),
  }),
});

// The older profile observer couples native control and ledger validation to subscription billing.
// go-v2.21 uses those same controls on API-key executions. Preserve the recorded billing mode and digest.
const nativePaidObservation = z
  .strictObject(profileObservationSchema.shape)
  .refine(
    (observation) =>
      observation.mode === 'api_key' &&
      profileObservationSchema.safeParse({ ...observation, mode: 'subscription' }).success
  );
const nativePaidReceipt = outcomeSchema.extend({
  outcome: outcomeSchema.shape.outcome.extend({ profile: nativePaidObservation.optional() }),
});

async function recoverRecord(root: string, prepared: PreparedExecution<AnyRequest>) {
  try {
    await checkPrepared(root, prepared);
    let saved: string;
    try {
      saved = await readPrivate(prepared.directory, 'outcome.json');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const shape =
      prepared.request.task.model.mode === 'api_key' && launchOf(prepared.request)?.submit
        ? nativePaidReceipt
        : outcomeSchema;
    const parsed = shape.safeParse(JSON.parse(saved));
    if (!parsed.success) throw new ProviderError('storage');
    const { outcome, inputSha256, outcomeSha256 } = parsed.data;
    const expected = prepared.request;
    if (
      inputSha256 !== prepared.inputSha256 ||
      outcomeSha256 !== digest(canonicalTransportJson(outcome)) ||
      outcome.directory !== prepared.directory ||
      outcome.identity.executionId !== expected.executionId ||
      outcome.identity.taskId !== expected.task.id ||
      outcome.identity.requestedModel !== expected.task.model.modelId ||
      outcome.identity.requestedEffort !== expected.task.model.effort ||
      (outcome.state === 'returned' && !outcome.research) ||
      !!expected.task.profile !== !!outcome.profile ||
      !!expected.task.profile !== !!outcome.reportedUsage ||
      (expected.task.profile &&
        outcome.profile &&
        (outcome.profile.profileSha256 !==
          (launchOf(expected)?.profileSha256 ?? profileBinding(expected.task).profileSha256) ||
          outcome.profile.role !== expected.task.profile.role ||
          outcome.profile.provider !== expected.task.model.provider ||
          outcome.profile.mode !== expected.task.model.mode ||
          outcome.profile.requested.modelId !== expected.task.model.modelId ||
          outcome.profile.requested.effort !== expected.task.model.effort ||
          outcome.profile.requested.thinking !== expected.task.profile.thinking))
    )
      throw new ProviderError('storage');
    // A go-v2 receipt states its launch observations; a go-v1 receipt never does.
    if (!!launchOf(expected) !== !!outcome.launch) throw new ProviderError('storage');
    const control = outcome.profile?.control;
    if (
      control &&
      (!compactProfile(expected.task.profile) ||
        control.clientExecutionId !== expected.executionId ||
        (control.terminal &&
          (control.terminal.providerSessionId !== outcome.identity.sessionId ||
            control.terminal.providerRequestId !== outcome.identity.requestId ||
            control.terminal.harness !== (expected.task.model.provider === 'openai' ? 'codex' : 'claude_code') ||
            outcome.profile?.providerSubmission !== 'submitted')))
    )
      throw new ProviderError('storage');
    // A definite end without a returned answer is evidenced by the native harness's settled control record,
    // or, on a go-v2 API-key execution, by a provider response that ran to its end (the adapter states it
    // only then; there is no local process whose exit could be in doubt).
    if (
      outcome.state === 'interrupted' &&
      (!outcome.failure ||
        !(
          (launchOf(expected)?.request && expected.task.model.mode === 'api_key' && !control) ||
          hasSettledNativeControl(outcome.profile, outcome.identity)
        ))
    )
      throw new ProviderError('storage');
    if (
      control &&
      outcome.state === 'returned' &&
      (!hasSettledNativeControl(outcome.profile, outcome.identity) ||
        !['completed', 'success'].includes(control.terminal!.status))
    )
      throw new ProviderError('storage');
    const { captures, capturesSha256 } = parsed.data;
    if (
      (captures === undefined) !== (capturesSha256 === undefined) ||
      (captures &&
        (capturesSha256 !== digest(canonicalTransportJson(captures)) ||
          new Set(captures.map((value) => value.name)).size !== captures.length))
    )
      throw new ProviderError('storage');
    const launch = launchOf(expected);
    if (outcome.research && launch) checkLaunchReceipt(launch, outcome.research);
    else if (outcome.research) parseAnyResearch(expected, outcome.research);
    return parsed.data;
  } catch (error) {
    throw error instanceof ProviderError ? error : new ProviderError('storage');
  }
}
export async function recoverReceipt<R extends AnyRequest>(
  root: string,
  prepared: PreparedExecution<R>
): Promise<ExecutionOutcome<ResearchFor<R>> | null> {
  const record = await recoverRecord(root, prepared);
  const outcome = (record?.outcome ?? null) as ExecutionOutcome<AnyResearch> | null;
  const stdout = record?.captures?.find(({ name }) => name === 'stdout.ndjson');
  // Client #32: every receipt recovery (resume, sync, re-entry) rebuilds a missing private usage ledger from the
  // retained capture. Only a known outcome proves the native process can no longer append to that capture, and, as
  // at dispatch, only a receipt stating a submitted (or uncertain) provider turn gets a ledger. Observations that do
  // not state submission (profiles without a computation field) qualify when a provider request identity was
  // observed or the capture itself shows provider work. Never provider work.
  const profile = prepared.request.task.profile;
  const submission = outcome?.profile?.providerSubmission;
  if (
    outcome &&
    profile &&
    (profile.model.mode === 'subscription' || outcome.profile?.control) &&
    submission !== 'not_submitted' &&
    (record?.captures === undefined || stdout !== undefined)
  )
    await ensureUsageLedger(prepared.directory, profile.model.provider === 'openai' ? 'codex' : 'claude_code', {
      ...(launchOf(prepared.request)?.outputRole === 'helper' ? { role: 'helper' as const } : {}),
      model: outcome.identity.effectiveModel,
      apiKey: prepared.request.task.model.mode === 'api_key',
      requestedModel: prepared.request.task.model.modelId,
      requireEvidence: submission === undefined && outcome.identity.requestId == null,
      ...(stdout && { expectedCapture: stdout }),
    });
  return outcome as ExecutionOutcome<ResearchFor<R>> | null;
}
// undefined means no terminal receipt; null means a legacy receipt without an inventory.
export async function recoverCaptures(root: string, prepared: PreparedExecution<AnyRequest>) {
  const record = await recoverRecord(root, prepared);
  return record ? (record.captures ?? null) : undefined;
}
