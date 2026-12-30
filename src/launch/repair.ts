// The CH repair turn (#57 R1c). When a session ends with an output the contract refuses, and the execution
// still has corrections left, the model gets one more request under the same dispatch: a new session with no
// tools, given the task as before, what it returned, and what was wrong with it (the schema paths and rule
// names, which are also what the harness's own validation reported). A harness's own structured-output retry
// and a repair turn spend one shared allowance, `turns.repairs`.
import { rankingCorrections } from './rejections.ts';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { leadSourceMatches, materialLeadSchema, sourceSchema } from '@coldharvest/contracts/go-v2';
import {
  codexTurnInputChars,
  ProviderError,
  turnSlackChars,
  type LaunchRequest,
  type RequestAllowance,
} from '../providers/types.ts';
import { issueText, normalizeOutput, type ValidationIssue } from './output.ts';

/** Kept back from a repair session's grant for preparing, uploading and registering its request. */
export const repairSetupReserveMs = 30_000;
/** A repair session with less than this left of the execution's deadline is not worth starting. */
export const repairMinimumMs = 30_000;

/** The refused value of a session, kept privately beside its receipt. */
export const refusedOutputFile = 'refused.json';
/**
 * A refused output is shown to the model up to this many bytes, and never more than leaves the whole repair
 * turn inside the Codex turn limit (`codexTurnInputChars`); the rest is named as omitted.
 */
export const refusedOutputBytes = 256 * 1024;
/** A Codex repair that could show less of a longer refused output than this is not attempted. */
export const repairMinimumShownBytes = 16 * 1024;
const leadEvidence = z.object({
  retrieval: z.object({
    sources: z.array(z.unknown()),
    materialLeads: z.array(
      z.object({
        // go-v2.64 (run 50): a known result, with the sources its bridging facts cite.
        disposition: z.union([materialLeadSchema.shape.disposition, z.literal('known_result')]),
        source: z.unknown(),
        reformulation: z.object({ bridges: z.array(z.object({ source: z.unknown() })) }).nullish(),
      })
    ),
  }),
});
const sourceIdentity = z.object({ url: sourceSchema.shape.url, sourceId: sourceSchema.shape.sourceId });

/** A registered repair has no retrieval allowance. A missing reading cannot be supplied by that turn. */
export function leadRepairNeedsRetrieval(refused: string | null): boolean {
  if (refused === null) return true;
  let value: unknown;
  try {
    value = JSON.parse(refused);
  } catch {
    return true;
  }
  // The retained output is the raw value; validation reported issues after normalization.
  const parsed = leadEvidence.safeParse(normalizeOutput('novelty', value).value);
  if (!parsed.success) return true;
  const { sources, materialLeads } = parsed.data.retrieval;
  // The refused output can have correctable defects beyond source identity.
  // They do not invalidate a retained reading of the same work.
  const readings = sources.flatMap((source) => {
    const identity = sourceIdentity.safeParse(source);
    return identity.success ? [identity.data] : [];
  });
  return materialLeads.some((lead) => {
    if (lead.disposition === 'unresolved' || lead.disposition === 'blocked_everywhere') return false;
    const cited = [
      lead.source,
      ...(lead.reformulation?.bridges ?? []).flatMap((bridge) => (bridge.source == null ? [] : [bridge.source])),
    ];
    return cited.some((source) => {
      const identity = sourceIdentity.safeParse(source);
      return !identity.success || !readings.some((reading) => leadSourceMatches(reading, identity.data));
    });
  });
}
/**
 * The execution id of a repair session. It is derived from the client execution id and the request index, so
 * a restarted client finds the same directory and the same receipt without anything new in the journal.
 */
export function repairExecutionId(clientExecutionId: string, requestIndex: number): string {
  const hex = createHash('sha256').update(`coldharvest-repair\0${clientExecutionId}\0${requestIndex}`).digest('hex');
  // The layout of a random (version 4) UUID, with the fixed version and variant digits.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
/** The refused output as the submission check read it: its JSON, normalized for its role; null when unreadable. */
function refusedValue(role: LaunchRequest['task']['launch']['outputRole'], refused: string | null): unknown {
  if (refused === null) return null;
  try {
    return normalizeOutput(role, JSON.parse(refused)).value;
  } catch {
    return null;
  }
}
/**
 * The request of a repair session. The role, grammar, bindings and `submit` tool are the first request's;
 * retrieval and computation are not offered. `remaining` is how many corrections are left after this one,
 * which the harness may still spend on its own retries inside the session.
 */
export function repairRequest(
  first: LaunchRequest,
  requestIndex: number,
  refused: string | null,
  issues: readonly ValidationIssue[],
  remaining: number,
  /** What is left of the execution's wall clock: the repair session gets no more than that. */
  deadlineMs: number,
  /** API-key routes: this one request's limits (no tools), as the contract gave them. */
  allowance?: RequestAllowance
): LaunchRequest {
  const notes = [
    first.task.launch.submit
      ? 'Correction requested. Your previous output for this task was refused. This session has no retrieval and no computation; only the submit tool is available. Correct the output from what you already established, and deliver the complete corrected output.'
      : 'Correction requested. Your previous output for this task was refused. This request has no retrieval and no computation. Correct the output from what you already established, and deliver the complete corrected output.',
    `Failed checks (schema path: rule):\n${issueText(issues).split('; ').join('\n')}`,
    // go-v2.27 (S1): where a ranked scout's estimates or picks break the significance-first rule, said in full.
    ...(() => {
      const corrections = rankingCorrections(
        refusedValue(first.task.launch.outputRole, refused),
        first.task.launch.context
      );
      return corrections.length ? [`Corrections:\n${corrections.join('\n')}`] : [];
    })(),
    ...(issues.some((issue) => issue.rule === 'material_lead_source')
      ? [
          'Match each resolved material lead to the already retrieved reading of that work in retrieval.sources. Use the matching role and the same source identity. Keep the ID, role, and source identity of every lead supplied by the earlier screen. Claim full-text access only for material you already read.',
        ]
      : []),
  ];
  const heading = 'Your refused output:\n';
  // On a Codex route a byte is never fewer characters, so showing at most `room` bytes keeps the turn within
  // its limit; 64 characters are kept for the line naming what is not shown. A repair whose other text alone
  // passes the limit is refused when it is prepared, before it is registered.
  const codex =
    first.task.model.provider === 'openai' && (first.task.model.mode === 'subscription' || !!first.task.launch.submit);
  const fixed = [first.user, ...notes, heading].join('\n\n').length + 64;
  const room = codex
    ? Math.max(0, Math.min(refusedOutputBytes, codexTurnInputChars - turnSlackChars - fixed))
    : refusedOutputBytes;
  const bytes = refused === null ? null : Buffer.from(refused);
  // A new session without tools that sees little of what it must correct would be a paid fresh attempt, not a
  // correction; the caller skips it and delivers the refusal as it stands.
  if (bytes !== null && bytes.byteLength > room && room < repairMinimumShownBytes)
    throw new ProviderError('unsupported_capability', 'Codex turn limit leaves no room to show the refused output');
  const shown =
    bytes === null
      ? 'The output could not be kept for display.'
      : bytes.byteLength <= room
        ? refused!
        : (() => {
            // Cut at a character boundary, and say how much of the whole output is not shown.
            let cut = room;
            while (cut > 0 && (bytes[cut]! & 0xc0) === 0x80) cut--;
            return `${bytes.subarray(0, cut).toString('utf8')}\n[${bytes.byteLength - cut} more bytes not shown]`;
          })();
  const { notices: _notices, ...launch } = first.task.launch;
  return {
    executionId: repairExecutionId(first.executionId, requestIndex),
    task: {
      ...first.task,
      model: {
        ...first.task.model,
        capabilities: first.task.model.capabilities.filter((capability) => capability !== 'retrieval'),
      },
      profile: { ...first.task.profile, limits: { ...first.task.profile.limits, deadlineMs } },
      launch: {
        ...launch,
        repairs: remaining,
        repair: requestIndex,
        ...(allowance ? { request: allowance } : {}),
      },
    },
    system: first.system,
    user: [first.user, ...notes, `${heading}${shown}`].join('\n\n'),
  };
}
