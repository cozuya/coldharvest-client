import { credentialCheck, privateCredentialCheck } from '../providers/credential-fingerprint.ts';
import { readPrivateBytes } from '../providers/storage.ts';
// The client side of the `submit` tool (#57 R6): where its server is, what it reads, and what it leaves for
// the adapter. The server itself is `submit-server.ts`, a separate process the harness starts.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { outputBindingIssues, outputContextSchema, validationIssueSchema } from '@coldharvest/contracts/go-v2';
import {
  LaunchOutputError,
  parseLaunchResearch,
  exclusionsSchema,
  priorLeadSchema,
  ProviderError,
  type LaunchBlock,
  type LaunchExecutionOutcome,
} from '../providers/types.ts';
import {
  catalogTargetsSchema,
  controlCharacterIssues,
  controlCharacterRule,
  holdsControlCharacter,
  modelRoleSchema,
  normalizeOutput,
  type ValidationIssue,
} from './output.ts';

/** The adapter validated the submission and observed this turn complete before local teardown failed.
 * The raw receipt still describes whether the supervisor could confirm process and pipe closure.
 */
export function completedSubmission(outcome: LaunchExecutionOutcome): boolean {
  const control = outcome.profile?.control;
  const terminal = control?.terminal;
  return (
    outcome.profile?.termination === null &&
    outcome.state !== 'rejected_before_execution' &&
    (outcome.failure === 'timeout' || outcome.failure === 'transport') &&
    outcome.launch?.submitted === true &&
    outcome.research !== null &&
    outcome.launch.terminalStatus === 'completed' &&
    terminal?.harness === 'codex' &&
    terminal.status === 'completed' &&
    control?.clientExecutionId === outcome.identity.executionId &&
    terminal.providerRequestId === outcome.identity.requestId &&
    terminal.providerSessionId === outcome.identity.sessionId
  );
}

/** The MCP server's name in both harnesses, and the tool as each harness names it to the model. */
export const submitServerName = 'ch';
export const claudeSubmitTool = 'mcp__ch__submit';
export const claudeStatusTool = 'mcp__ch__status';
/** Private files in the execution directory: one line per call, and the first accepted value. */
export const submissionLogFile = 'submissions.ndjson';
export const acceptedSubmissionFile = 'submitted.json';
/**
 * #179: the latest submission refused for control characters alone. It is the output only if nothing was accepted,
 * so a session that ends before the model resubmits keeps the answer delivery would have taken.
 */
export const provisionalSubmissionFile = 'submitted-provisional.json';
/** What the server reads from the execution's prepared request. */
export const submitSpecSchema = z.object({
  request: z.object({
    task: z.object({
      launch: z.object({
        outputRole: modelRoleSchema,
        statementCheck: z.literal(true).optional(),
        grammar: z.record(z.string(), z.unknown()),
        context: outputContextSchema,
        catalogTargets: catalogTargetsSchema.optional(),
        priorLeads: z.array(priorLeadSchema).min(1).max(20).optional(),
        exclusions: exclusionsSchema.optional(),
      }),
    }),
  }),
});
type SubmitSpec = Pick<LaunchBlock, 'outputRole' | 'context' | 'priorLeads' | 'catalogTargets' | 'exclusions'> &
  Partial<Pick<LaunchBlock, 'grammar'>>;

export function submissionIssues(launch: SubmitSpec, value: unknown): ValidationIssue[] {
  return submissionVerdict(launch, value).issues;
}

/** Use the adapter's normalization and transport checks, then the contract bindings. The client
 * additionally checks publication documents while the author can still resubmit. Keep any detailed
 * feedback separate from the shape-only issues written to the log. After two refusals the submit
 * server can tolerate the control character rule on research roles. Publication rules stay mandatory. */
export function submissionVerdict(
  launch: SubmitSpec,
  value: unknown,
  checkPublication?: ((output: Record<string, unknown>) => { issue: ValidationIssue; reply: string } | undefined) | null
): { issues: ValidationIssue[]; reply?: string } {
  let output: Record<string, unknown>;
  try {
    output = parseLaunchResearch(launch as LaunchBlock, value).output;
  } catch (error) {
    if (error instanceof LaunchOutputError) return { issues: [...error.issues] };
    if (error instanceof ProviderError && error.kind === 'output_limit')
      return { issues: [{ path: '(root)', rule: 'output_bytes' }] };
    throw error;
  }
  const role = launch.outputRole;
  const control = controlCharacterIssues(role, output);
  if (role === 'helper' || role === 'solve_preparation' || role === 'compact_solve' || role === 'inline_solve')
    return { issues: control };
  const issues = [...outputBindingIssues(role, output, launch.context), ...control];
  if (role === 'publish' && !issues.length && checkPublication) {
    const rejection = checkPublication(output);
    if (rejection) return { issues: [rejection.issue], reply: rejection.reply };
  }
  return { issues };
}
/**
 * The submitted value as the checks read it (R1a normalization), for naming the elements a rejection is about. The
 * raw value when normalization itself fails.
 */
export function explainedValue(role: LaunchBlock['outputRole'], value: unknown): unknown {
  try {
    return normalizeOutput(role, value).value;
  } catch {
    return value;
  }
}
/**
 * Scout latency (L2): the menu notes of a scout's value that break the notes rule, by index: a later note on a part
 * an earlier note already names, a note on a picked part, a duplicate_of mismatch or self-reference, and an undated
 * heavily_attempted note. Read from the value as the checks read it; empty when the value has no notes list.
 */
export function invalidMenuNotes(value: unknown): number[] {
  const read = explainedValue('scout', value) as { outcome?: { kind?: unknown; picks?: unknown; menuNotes?: unknown } };
  const notes = read?.outcome?.menuNotes;
  if (!Array.isArray(notes)) return [];
  const picks = read.outcome?.kind === 'inventory_picks' && Array.isArray(read.outcome.picks) ? read.outcome.picks : [];
  const picked = new Set(picks.map((pick) => (pick as { partId?: unknown })?.partId));
  const seen = new Set<unknown>();
  const bad: number[] = [];
  notes.forEach((raw, index) => {
    const note = (raw ?? {}) as {
      partId?: unknown;
      disposition?: unknown;
      duplicateOfPartId?: unknown;
      sources?: unknown;
    };
    const sources = Array.isArray(note.sources) ? note.sources : [];
    if (
      seen.has(note.partId) ||
      picked.has(note.partId) ||
      (note.duplicateOfPartId != null) !== (note.disposition === 'duplicate_of') ||
      (note.duplicateOfPartId != null && note.duplicateOfPartId === note.partId) ||
      (note.disposition === 'heavily_attempted' && !sources.some((source) => (source as { date?: unknown })?.date))
    )
      bad.push(index);
    seen.add(note.partId);
  });
  return bad;
}
/** The value without the menu notes at these indices; everything else exactly as sent. */
export function withoutMenuNotes(value: unknown, indices: readonly number[]): unknown {
  const copy = structuredClone(value) as { outcome?: { menuNotes?: unknown[] } };
  const drop = new Set(indices);
  if (Array.isArray(copy?.outcome?.menuNotes))
    copy.outcome.menuNotes = copy.outcome.menuNotes.filter((_, index) => !drop.has(index));
  return copy;
}
/**
 * The command a harness runs for one execution. The server is this package's own file, started with the Node
 * that runs the client, and given nothing but the execution directory.
 */
export function submitServerCommand(directory: string): { command: string; args: string[] } {
  const here = fileURLToPath(import.meta.url);
  return {
    command: process.execPath,
    args: [path.join(path.dirname(here), `submit-server${path.extname(here)}`), directory],
  };
}
/**
 * The same command as the registered request records it: the request is uploaded, so it names no local path.
 */
export const submitServerRecord = { command: '<node>', args: ['<coldharvest>/submit-server', '<execution>'] };
const logLineSchema = z.strictObject({
  call: z.number().int().min(1),
  accepted: z.boolean(),
  output: z.boolean(),
  byteLength: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  issues: z.array(validationIssueSchema),
  /** Scout latency (L2): menu notes dropped from an otherwise valid scout output, which was then accepted. */
  droppedNotes: z.number().int().min(1).optional(),
  acceptedWithControlCharacters: z.literal(true).optional(),
  /** Refused for control characters alone; its value is the provisional file while it is the latest such call. */
  provisional: z.literal(true).optional(),
});
/**
 * The log's complete lines, in order. An append that was cut short (the process was stopped, the disk
 * filled) leaves a damaged last line: the lines before it still stand, so an earlier acceptance is never
 * lost to a later, unfinished call.
 */
export function submissionLog(text: string): z.infer<typeof logLineSchema>[] {
  const lines: z.infer<typeof logLineSchema>[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      break;
    }
    const parsed = logLineSchema.safeParse(value);
    if (!parsed.success || parsed.data.call !== lines.length + 1) break;
    lines.push(parsed.data);
  }
  return lines;
}
/**
 * The server's two files brought into agreement, whatever instant its process was stopped at. The server
 * writes the accepted value (atomically) before the log line that names it, so three states can be found:
 * both written; a log whose last line was cut short; and an accepted value whose line never arrived. The
 * cut line is dropped, and the missing line is restored from the value itself: the server writes that file
 * only for a submission it accepted, as its first.
 */
export function reconcileSubmissions(
  log: string,
  output: Uint8Array | null,
  provisional: Uint8Array | null = null
): { lines: z.infer<typeof logLineSchema>[]; text: string } {
  const lines = submissionLog(log);
  const read = (bytes: Uint8Array): { value: unknown } | null => {
    try {
      return { value: JSON.parse(Buffer.from(bytes).toString('utf8')) };
    } catch {
      return null;
    }
  };
  const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  // #179: a provisional value written before its line is restored the same way, as a refusal for control characters.
  if (
    provisional !== null &&
    read(provisional) &&
    !lines.some((line) => line.provisional && line.sha256 === digest(provisional))
  )
    lines.push({
      call: lines.length + 1,
      accepted: false,
      output: false,
      byteLength: provisional.byteLength,
      sha256: digest(provisional),
      issues: [{ path: '(root)', rule: controlCharacterRule }],
      provisional: true,
    });
  const parsed = output === null ? null : read(output);
  if (output !== null && parsed && !lines.some((line) => line.output)) {
    // An acceptance after two refusals for control characters keeps its mark when its line is restored.
    const tolerated = lines.filter((line) => line.provisional).length >= 2 && holdsControlCharacter(parsed.value);
    lines.push({
      call: lines.length + 1,
      accepted: true,
      output: true,
      byteLength: output.byteLength,
      sha256: digest(output),
      issues: [],
      ...(tolerated ? { acceptedWithControlCharacters: true as const } : {}),
    });
  }
  return { lines, text: lines.map((line) => `${JSON.stringify(line)}\n`).join('') };
}
export interface Submissions {
  calls: number;
  accepted: number;
  rejected: number;
  /** The first accepted value, exactly as submitted; absent when none was accepted. */
  output?: unknown;
  /**
   * An output was accepted, and its value cannot be read back as the bytes its line names. Nothing else may
   * take its place: the first accepted submission is the output, and it is gone.
   */
  lost?: true;
  /** #179: the output is the latest submission refused for control characters alone; nothing was accepted. */
  provisional?: true;
}
/**
 * What the server recorded for an execution, reconciled as the server itself reconciles it at a restart. The
 * log is the count; the accepted value is read back and must be the bytes its line names, or it is not used.
 * With neither file there were no submissions: the final envelope is then the output. A file that exists
 * and cannot be read rejects.
 */
export async function readSubmissions(
  directory: string,
  paid = false,
  options: { privateFiles?: true } = {}
): Promise<Submissions> {
  // Only a file that does not exist is absent. Any other read failure is thrown: the caller must not
  // take an unreadable record for an execution in which nothing was submitted.
  const read = (name: string) =>
    (options.privateFiles ? readPrivateBytes(directory, name) : fs.readFile(path.join(directory, name))).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    );
  const output = await read(acceptedSubmissionFile);
  const provisional = await read(provisionalSubmissionFile);
  const credential =
    paid && (output || provisional)
      ? options.privateFiles
        ? await privateCredentialCheck(directory)
        : credentialCheck(directory)
      : null;
  if (credential && [output, provisional].some((bytes) => bytes && credential(bytes.toString('utf8'))))
    throw new Error('Private account data in submitted output.');
  const { lines } = reconcileSubmissions((await read(submissionLogFile))?.toString('utf8') ?? '', output, provisional);
  const accepted = lines.filter((line) => line.accepted).length;
  const result: Submissions = { calls: lines.length, accepted, rejected: lines.length - accepted };
  const first = lines.find((line) => line.output);
  if (!first) {
    // #179: nothing was accepted, and the latest refusal for control characters alone is still on file: it is the
    // answer delivery would have taken before that rule, so a session that ended before resubmitting keeps it.
    const latest = lines.findLast((line) => line.provisional);
    if (
      latest &&
      provisional &&
      provisional.byteLength === latest.byteLength &&
      createHash('sha256').update(provisional).digest('hex') === latest.sha256
    )
      try {
        result.output = JSON.parse(provisional.toString('utf8'));
        result.provisional = true;
      } catch {
        // Not used.
      }
    return result;
  }
  try {
    if (
      output &&
      output.byteLength === first.byteLength &&
      createHash('sha256').update(output).digest('hex') === first.sha256
    )
      result.output = JSON.parse(output.toString('utf8'));
  } catch {
    // Reported below.
  }
  if (!('output' in result)) result.lost = true;
  return result;
}
