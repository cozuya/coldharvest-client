// What a go-v2 solve leaves behind, and what a critic is given of it.
//
// Every file the solve produced is uploaded as a research output and entered in an immutable snapshot, with
// the computation log beside it when the snapshot has room; the log is always retained as evidence.
// The public form is the same one go-v1 published: exact host-path spellings are replaced by tokens, and a capture that still names the host in another encoding is not published at
// all. The private capture beside the receipt is never changed.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalTransportJson,
  computationLogSchema,
  snapshotManifestSchema,
  transportDigest,
  transportBytesDigest,
  transportLimits,
  pathsCollide,
} from '@coldharvest/contracts/go-v2';
import type { z } from 'zod';
import { ScratchAdmissionError } from '../providers/scratch-space.ts';
import {
  codexTurnInputChars,
  turnSlackChars,
  type LaunchExecutor,
  type LaunchExecutionOutcome,
  type LaunchPrepared,
} from '../providers/types.ts';
import {
  MissingComputationRecordError,
  planPublicComputation,
  readComputationRecord,
  readRecordedFile,
  recordHasGap,
  withholdsPublicComputation,
  transientLocalError,
} from '../workflow/computation-evidence.ts';
import type { ContentRef, DispatchProof, LaunchTransfer } from './transfer.ts';
import { isScratchRunFile } from './scratch-files.ts';

export type SnapshotManifest = z.infer<typeof snapshotManifestSchema>;
export class SolveCaptureError extends Error {
  readonly reason: /** The private capture is missing, changed or incomplete since the receipt. */
    | 'capture_missing'
    /** The capture names the host in a form that cannot be tokenized, so nothing of it is published. */
    | 'capture_withheld'
    /** More produced files than one snapshot holds. */
    | 'snapshot_limit';
  /** Evidence that was already uploaded before the capture failed (the computation log). */
  readonly evidenceArtifactIds: readonly string[];
  constructor(reason: SolveCaptureError['reason'], evidenceArtifactIds: readonly string[] = []) {
    super(`The solve's files cannot be delivered: ${reason}.`);
    this.reason = reason;
    this.evidenceArtifactIds = evidenceArtifactIds;
  }
}
/** A research file's snapshot path: Claude Code captures the scratch tree under `scratch/`. */
function researchPath(file: { path: string; root?: string | undefined }, provider: string): string | null {
  if (file.root !== undefined && file.root !== 'research') return null;
  if (provider === 'anthropic') return file.path.startsWith('scratch/') ? file.path.slice(8) : null;
  return file.path;
}
const inMemoryBytes = 16 * 1024 * 1024;
/** Produced files are read and uploaded in groups of at most this many files and about this many bytes. */
const captureGroupFiles = 256;
const captureGroupBytes = 8 * 1024 * 1024;
/** Where a snapshot holds its solve's computation log. */
export const computationLogPath = '.coldharvest/computation-log.json';
/** The log is already retained evidence; its convenience snapshot entry must fit the frozen manifest. */
export function computationLogFits(entries: SnapshotManifest['entries'], log: ContentRef): boolean {
  return snapshotManifestSchema.safeParse({
    entries: [...entries, { relativePath: computationLogPath, artifact: log }],
  }).success;
}
export interface SolveCapture {
  snapshotId: string;
  producedPaths: string[];
  /** The computation log and everything else that is evidence of this execution, by artifact id. */
  evidenceArtifactIds: string[];
}
/**
 * The paths a solve's output cites as evidence or, in a compact solve, hands off in `files`: inline, or a compact
 * solve's `result`.
 */
export function citedEvidencePaths(output: unknown): Set<string> {
  const paths = new Set<string>();
  const strings = (value: unknown) => {
    if (Array.isArray(value)) for (const item of value) if (typeof item === 'string') paths.add(item);
  };
  const record = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const outer = record(output);
  if (Array.isArray(outer.files)) for (const file of outer.files) strings([record(file).path]);
  for (const answer of [outer, record(outer.result)]) {
    strings(record(answer.standingRecordResult).evidencePaths);
    if (Array.isArray(answer.findings)) for (const finding of answer.findings) strings(record(finding).evidencePaths);
  }
  return paths;
}

/**
 * Uploads the solve's produced files and command record and finalizes its snapshot. Every label is derived
 * from the execution and the file's path, so a resumed delivery uploads nothing twice and ends in the same
 * snapshot (the capture id is the client execution id).
 */
export async function captureSolve(
  transfer: LaunchTransfer,
  prepared: LaunchPrepared,
  outcome: Pick<LaunchExecutionOutcome, 'computation'>,
  proof: DispatchProof,
  runId: string,
  signal: AbortSignal,
  reserveCaptureSpace?: LaunchExecutor['reserveSolveUpload'],
  /** Paths the solve's output cites as evidence: research by citation, whatever their name or size. */
  cited: ReadonlySet<string> = new Set()
): Promise<SolveCapture> {
  // A computation-free solve has no captured scratch to stage and retains its normal delivery path.
  const reserveUpload = outcome.computation ? reserveCaptureSpace : undefined;
  const id = proof.clientExecutionId,
    taskId = prepared.request.task.id,
    provider = prepared.request.task.model.provider;
  // A restarted delivery has no live provider grant. Claim the actual public bytes where each
  // batch will be stored, including the intermediate file for a large artifact.
  async function withWriteSpace<T>(
    files: readonly Buffer[],
    stagingBytes: number,
    write: () => Promise<T>
  ): Promise<T> {
    const total = files.reduce((sum, bytes) => sum + bytes.length, 0);
    if (!reserveUpload || !total) return write();
    const blobs = await transfer.store.blobDirectory();
    const staging = stagingBytes ? { directory: prepared.directory, bytes: stagingBytes } : undefined;
    const reserve = (bytes: number) => reserveUpload(blobs, bytes, staging);
    let grant;
    try {
      try {
        grant = await reserve(total);
      } catch (error) {
        if (!(error instanceof ScratchAdmissionError) || staging) throw error;
        // A retry on a full disk can still use blobs whose bytes are already durable.
        let missing = 0;
        for (const bytes of files) {
          if (!(await transfer.store.find(await transportBytesDigest(bytes), bytes.length))) missing += bytes.length;
        }
        if (!missing) return write();
        if (missing === total) throw error;
        grant = await reserve(missing);
      }
    } catch (error) {
      if (error instanceof ScratchAdmissionError)
        throw new Error(
          'Local space for solve evidence is unavailable. Free disk space or let another solve finish, then resume.',
          { cause: error }
        );
      throw error;
    }
    try {
      return await write();
    } finally {
      await grant.release();
    }
  }
  const upload = async (
    label: string,
    bytes: Buffer,
    relativePath: string | null,
    purpose: 'research_output' | 'computation_log' = 'research_output',
    mediaType = 'application/octet-stream'
  ) => {
    if (bytes.byteLength <= inMemoryBytes)
      return withWriteSpace([bytes], 0, () =>
        transfer.upload({ label, taskId, purpose, scope: proof, mediaType, relativePath, source: { bytes } }, signal)
      );
    // Larger content is handed over as a file, so the transfer never holds it whole a second time.
    const staged = path.join(prepared.directory, `.launch-upload-${await transportDigest(label)}`);
    const fromFile = () =>
      transfer.upload(
        { label, taskId, purpose, scope: proof, mediaType, relativePath, source: { file: staged } },
        signal
      );
    // A journaled file upload uses its checked retained blob without opening the source again.
    if (reserveUpload && (await transfer.session.entry()).uploads.some((item) => item.label === label))
      return fromFile();
    return withWriteSpace([bytes], bytes.length, async () => {
      try {
        await fs.writeFile(staged, bytes, { mode: 0o600 });
        return await fromFile();
      } finally {
        await fs.unlink(staged).catch(() => {});
      }
    });
  };
  /**
   * Many outputs at once. What fits in memory goes as one batch (the journal is written per batch, not per
   * file); anything larger is handed over as a file, one at a time. The artifacts come back in order.
   */
  const uploadAll = async (items: readonly { label: string; bytes: Buffer; relativePath: string | null }[]) => {
    const small = items.filter((item) => item.bytes.byteLength <= inMemoryBytes);
    const batched = await withWriteSpace(
      small.map((item) => item.bytes),
      0,
      () =>
        transfer.uploadMany(
          small.map((item) => ({
            label: item.label,
            taskId,
            purpose: 'research_output' as const,
            scope: proof,
            mediaType: 'application/octet-stream',
            relativePath: item.relativePath,
            source: { bytes: item.bytes },
          })),
          signal
        )
    );
    const byLabel = new Map(small.map((item, index) => [item.label, batched[index]!]));
    const artifacts: ContentRef[] = [];
    for (const item of items)
      artifacts.push(byLabel.get(item.label) ?? (await upload(item.label, item.bytes, item.relativePath)));
    return artifacts;
  };
  const entries: SnapshotManifest['entries'] = [];
  const evidenceArtifactIds: string[] = [];
  // A captured file that has since left the private capture is read back from the transfer's own retained
  // copy when its exact bytes were already staged for upload.
  const recover = async (identity: { sha256: string; byteLength?: number }) => {
    if (identity.byteLength === undefined) return null;
    try {
      const held = await transfer.store.find(identity.sha256, identity.byteLength);
      return held ? await transfer.store.read(held) : null;
    } catch (error) {
      // A damaged or unsafe retained copy is simply not a source; only a transient error is retried.
      if (transientLocalError(error)) throw error;
      return null;
    }
  };
  let record;
  try {
    record = await readComputationRecord(prepared.directory, outcome.computation, recover);
  } catch (error) {
    // Only a confirmed gap settles the task. A transient local error (a full descriptor table, an I/O
    // error) passes through, and the whole delivery is tried again.
    if (!(error instanceof MissingComputationRecordError)) throw error;
    throw new SolveCaptureError('capture_missing');
  }
  if (record) {
    // The capture is never held whole (#49: it may be 2 GiB). A first pass reads each file alone and keeps
    // only what decides the outcome: which files are present, and whether any of them withholds the log.
    // Nothing is published before every present file has been asked. A second pass reads the files again
    // in bounded groups, and each group is uploaded before the next is read.
    const present: number[] = [];
    let missing = recordHasGap(record),
      withheld = false;
    for (const [index, file] of record.files.entries()) {
      const bytes = await readRecordedFile(prepared.directory, file, recover);
      if (!bytes) missing = true;
      else {
        present.push(index);
        withheld ||= withholdsPublicComputation(record, bytes);
      }
    }
    const plan = planPublicComputation(
      record,
      present.map((index) => record.files[index]!.path),
      provider
    );
    withheld ||= !plan;
    /** The present files in their public form, a bounded group at a time, each group uploaded on its way. */
    const publish = async () => {
      const published: {
        file: NonNullable<ReturnType<NonNullable<typeof plan>['file']>> extends infer F
          ? Omit<F & object, 'bytes'>
          : never;
        relative: string | null;
        artifact: ContentRef;
      }[] = [];
      let group: { label: string; bytes: Buffer; relativePath: string | null }[] = [],
        shownGroup: (typeof published)[number]['file'][] = [],
        held = 0,
        gap = false;
      const flush = async () => {
        const artifacts = await uploadAll(group);
        artifacts.forEach((artifact, at) =>
          published.push({ file: shownGroup[at]!, relative: group[at]!.relativePath, artifact })
        );
        (group = []), (shownGroup = []), (held = 0);
      };
      for (const [position, index] of present.entries()) {
        const bytes = await readRecordedFile(prepared.directory, record.files[index]!, recover);
        // The first pass asked these bytes (the record's digest names them) whether they withhold the log.
        const shown = bytes ? plan!.file(position, bytes, true) : null;
        // Gone or changed between the passes: a gap. Every other file that still verifies is delivered, as
        // it would have been had the gap been there at first.
        if (!shown) {
          gap = true;
          continue;
        }
        const { bytes: body, ...rest } = shown;
        group.push({
          label: `file:${id}:${await transportDigest(shown.path)}`,
          bytes: body,
          relativePath: researchPath({ path: shown.shownPath, root: shown.provenance?.root }, provider),
        });
        shownGroup.push(rest);
        held += body.byteLength;
        if (group.length >= captureGroupFiles || held >= captureGroupBytes) await flush();
      }
      await flush();
      return { published, gap };
    };
    if (missing) {
      // Part of the capture is gone. What survives and verifies is still delivered, as evidence of this
      // execution; no snapshot or log is built from an incomplete capture, and the task settles with the gap.
      const survivors = withheld || record.unrepresentableCommands ? [] : (await publish()).published;
      throw new SolveCaptureError('capture_missing', [...new Set(survivors.map((entry) => entry.artifact.id))]);
    }
    // go-v2 publishes prompts and inputs (#50, "Everything is public"): the task's full input is itself a
    // public artifact. So a command or file that repeats the prompt is published like any other; only host
    // paths are protected here. (go-v1 withheld such echoes because its prompts were private.)
    if (withheld || !plan || record.unrepresentableCommands) throw new SolveCaptureError('capture_withheld');
    // The files first: a file that left the capture since the first pass makes this a gap like any other
    // (the surviving files as evidence, no command output, log or snapshot).
    const delivered = await publish();
    if (delivered.gap)
      throw new SolveCaptureError('capture_missing', [
        ...new Set(delivered.published.map((entry) => entry.artifact.id)),
      ]);
    const outputs = await uploadAll(
      plan.commands.map((command) => ({
        label: `computation:${id}:command:${command.sequence}`,
        bytes: command.output,
        relativePath: null,
      }))
    );
    const commands = plan.commands.map(({ output: _output, ...command }, index) => ({
      ...command,
      output: { combined: outputs[index]! },
    }));
    const files = [];
    const seen = new Set<string>();
    for (const { file, relative, artifact } of delivered.published) {
      files.push({ path: file.shownPath, artifact, ...(file.provenance ? { provenance: file.provenance } : {}) });
      // Research files enter the snapshot under the path the model wrote them at; runtime spool stays in the log.
      // A snapshot cannot hold two paths that alias, or a file where another entry needs a directory (`Data`
      // beside `data/x`): the later one stays in the log only, as an exact duplicate does.
      // Native capture includes undeclared dotfiles too. Reserve the trusted log's path (including
      // case/ancestor aliases); a colliding research file stays in the log and evidence, never as metadata.
      // Compact output cannot cite such a dot-leading path as a model-selected research file. Only unreleased
      // pre-merge builds could journal a manifest with a file here; resuming one conflicts closed, never rewritten.
      // #148 P1: sandbox and tool scratch (Codex's bubblewrap mount targets, interpreter caches, empty files) is
      // never research, so it stays in the log only. The log accounts for every enumerated file; the snapshot holds
      // the files the server lists. Scratch is told by the file's own path (an alias for a host-bearing name would
      // hide it). A file the output cites as evidence stays: the solve's evidence is bound to the snapshot.
      const original = researchPath({ path: file.path, root: file.provenance?.root }, provider);
      if (
        relative === null ||
        (!cited.has(relative) && isScratchRunFile(original ?? relative, artifact.byteLength)) ||
        pathsCollide([relative, computationLogPath]) ||
        pathsCollide([...seen, relative])
      )
        continue;
      seen.add(relative);
      entries.push({ relativePath: relative, artifact });
    }
    const log = computationLogSchema.parse({
      format:
        record.format === 'coldharvest-computation-record-v4'
          ? 'computation-log-v4'
          : record.format === 'coldharvest-computation-record-v3'
            ? 'computation-log-v3'
            : record.format === 'coldharvest-computation-record-v2'
              ? 'computation-log-v2'
              : 'computation-log-v1',
      ...(record.fileAccounting ? { fileAccounting: record.fileAccounting } : {}),
      mode: 'native_sandbox',
      commands,
      omittedCommands: record.omittedCommands,
      files,
      omittedFiles: record.omittedFiles,
    });
    const uploaded = await upload(
      `computation:${id}:log`,
      Buffer.from(canonicalTransportJson(log)),
      null,
      'computation_log',
      'application/json'
    );
    evidenceArtifactIds.push(uploaded.id);
    // Usually the log is also in the snapshot, under its reserved metadata path. At a frozen
    // transport boundary, keep every research file: this convenience entry must not void a valid solve.
    // The complete log remains in the execution's evidence even when it cannot share the snapshot.
    const logEntry = { relativePath: computationLogPath, artifact: uploaded };
    if (computationLogFits(entries, uploaded)) entries.push(logEntry);
  }
  // A manifest an earlier delivery of this execution journaled is sent again as it is: an earlier build may have
  // chosen its entries by other rules (before #148 P1 it kept scratch), and a delivery never rewrites what it began.
  const journaled = (await transfer.session.entry()).uploads.find((item) => item.label === `manifest:${id}`);
  let parsed;
  // Its retained copy may be gone; the manifest is then built again, and the upload accepts it only if its bytes
  // are the ones journaled.
  const kept = journaled
    ? await transfer.store.read(journaled).catch((error: unknown) => {
        if (transientLocalError(error)) throw error;
        return null;
      })
    : null;
  if (kept) {
    parsed = snapshotManifestSchema.safeParse(JSON.parse(kept.toString('utf8')));
    if (!parsed.success) throw new SolveCaptureError('capture_missing', evidenceArtifactIds);
  } else {
    if (entries.length > transportLimits.snapshotEntries)
      throw new SolveCaptureError('snapshot_limit', evidenceArtifactIds);
    parsed = snapshotManifestSchema.safeParse({ entries });
    if (!parsed.success) throw new SolveCaptureError('snapshot_limit', evidenceArtifactIds);
  }
  const manifest = await upload(
    `manifest:${id}`,
    Buffer.from(canonicalTransportJson(parsed.data)),
    null,
    'research_output',
    'application/json'
  );
  const snapshot = await transfer.snapshot({ proof, runId, captureId: id, manifest }, signal);
  return {
    snapshotId: snapshot.snapshotId,
    producedPaths: parsed.data.entries.map((entry) => entry.relativePath),
    evidenceArtifactIds,
  };
}

/**
 * What a critic reads of a snapshot: text files in full within a bound, and every omission counted and, up
 * to a bound, named. The bound is on the whole value as the request carries it: it is JSON-encoded into the
 * task input and that input is encoded again in the adapter request, so quotes, backslashes and control
 * characters grow, and paths and omission records take room too. Counting the encoded size of everything
 * admitted keeps the value inside the 8 MiB request limit with the rest of the input. Codex refuses a turn
 * whose text exceeds `codexTurnInputChars`, so a Codex critic's files get only what `critiqueFileAllowance`
 * says the rest of the turn leaves. The encoded size is never below the text's character count.
 */
export const critiqueBounds = Object.freeze({
  fileBytes: 512 * 1024,
  encodedBytes: 4 * 1024 * 1024,
  files: 256,
  namedOmissions: 256,
});
/** Part of a refused critique a Codex repair turn can show beside the same files (repair.ts shortens it to fit). */
const critiqueRepairChars = 64 * 1024;
/**
 * K4: bytes per token this client assumes for text it has not tokenized. Dense numeric tables tokenize near 1.4
 * bytes a token (CH-153's critique: about 1.99 MB was about 1.34M tokens), prose near 4; the lower bound holds
 * for both.
 */
export const bytesPerToken = 1.3;
/** K4: a conservative token count of a text of this many bytes. */
export const estimatedTokens = (bytes: number) => Math.ceil(bytes / bytesPerToken);
/**
 * K4: the context window, in tokens, assumed for a provider's critic: the smallest its launch models have (Claude
 * Code reported 1,000,000 for claude-mythos-5-2; Codex 0.173.0 reports `modelContextWindow: 258400` for the
 * gpt-6.2 routes it records). An unknown provider gets the smallest common window.
 */
export const providerContextTokens: Readonly<Record<string, number>> = Object.freeze({
  anthropic: 1_000_000,
  openai: 258_400,
});
const defaultContextTokens = 200_000;
/**
 * K4: the share of the window the first turn may take. The rest is the critic's own work in that session: its
 * reasoning, its retrieval results and its answer, which a turn that filled the window would leave no room for.
 */
export const critiqueInputShare = 0.5;
/** K4: what the system prompt, tool definitions and headings around the turn's parts may take, in tokens. */
const critiqueOverheadTokens = 32_000;
/**
 * The encoded bytes a critique's files may take in its first turn, for the critic's provider. The turn also
 * carries each of `parts` (the task input, the output references and any earlier research) as JSON, headings, a
 * runtime note and, on a repair, part of the refused output. K4: every provider is bounded by tokens, at
 * `bytesPerToken`, inside `critiqueInputShare` of its context window; a Codex turn is also bounded by the
 * app-server's character limit.
 */
export function critiqueFileAllowance(provider: string, codexTurn: boolean, ...parts: unknown[]): number {
  const serialized = parts.map((part) => JSON.stringify(part ?? null));
  // Characters for the Codex turn limit; UTF-8 bytes for the token estimate (notation and other scripts take more).
  const partChars = serialized.reduce((sum, part) => sum + part.length, 0);
  const partBytes = serialized.reduce((sum, part) => sum + Buffer.byteLength(part), 0);
  const tokens =
    (providerContextTokens[provider] ?? defaultContextTokens) * critiqueInputShare -
    critiqueOverheadTokens -
    estimatedTokens(partBytes);
  const room = Math.floor(tokens * bytesPerToken);
  const codexRoom = codexTurn ? codexTurnInputChars - turnSlackChars - critiqueRepairChars - partChars : Infinity;
  return Math.max(0, Math.min(critiqueBounds.encodedBytes, room, codexRoom));
}
/**
 * K4: the order a critic is given a snapshot's files in, most useful first, so that what a budget leaves out is
 * the least needed: the report at the snapshot's root, then files a finding cites as its evidence, then proofs,
 * claims and programs, and last bulk data (tables, logs, `out/` and other large files). Smaller files first within
 * a rank, then path order, so the same snapshot always gives the same input bytes.
 */
export function critiqueFileRank(path: string, byteLength: number, cited: boolean): number {
  if (!path.includes('/') && /\.(md|markdown)$/i.test(path)) return 0;
  if (cited) return 1;
  const segments = path.toLowerCase().split('/');
  const bulk =
    segments.slice(0, -1).some((segment) => ['out', 'output', 'outputs', 'tables', 'data', 'logs'].includes(segment)) ||
    /\.(log|csv|tsv|dat|out)$/i.test(path) ||
    byteLength > bulkFileBytes;
  return bulk ? 3 : 2;
}
/** K4: a file above this size is bulk data for ordering, whatever its name. */
const bulkFileBytes = 64 * 1024;
/** The bytes a value occupies once it is JSON inside a JSON string. */
export const encodedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(JSON.stringify(value)));
type Omission = { path: string; byteLength: number; reason: 'file_bytes' | 'total_bytes' | 'file_count' | 'not_text' };
export interface CritiqueFiles {
  files: { path: string; text: string }[];
  /** The first omissions in the order files are offered (`critiqueFileRank`), by name. */
  omitted: Omission[];
  /** Every omission, named above or not. */
  omittedFiles: number;
  /** The solve's sandbox commands in order, each with its output, after the files (the contract's order). */
  commands: { sequence: number; command: string; exitCode: number | null; outputTruncated: boolean; output: string }[];
  /** Commands not supplied; unknown when the snapshot carries no computation log. */
  omittedCommands: number | null;
  /** Absence of the log is not evidence that the solve ran no commands. */
  commandEvidenceUnavailable?: true;
}
export async function critiqueFiles(
  transfer: LaunchTransfer,
  manifest: SnapshotManifest,
  signal: AbortSignal,
  /** Encoded bytes the whole value may take: `critiqueFileAllowance` of the rest of the turn. */
  limit: number,
  /** K4: the artifact ids the findings under review cite as their evidence. */
  cited: ReadonlySet<string> = new Set()
): Promise<CritiqueFiles> {
  const result: CritiqueFiles = { files: [], omitted: [], omittedFiles: 0, commands: [], omittedCommands: 0 };
  let total = 0;
  // K4: most useful first (`critiqueFileRank`), so the same snapshot always gives the same input bytes.
  const rank = (entry: (typeof manifest.entries)[number]) =>
    critiqueFileRank(entry.relativePath, entry.artifact.byteLength, cited.has(entry.artifact.id));
  const entries = [...manifest.entries].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      a.artifact.byteLength - b.artifact.byteLength ||
      (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0)
  );
  const logEntry = entries.find((entry) => entry.relativePath === computationLogPath);
  const offer = async (entry: (typeof manifest.entries)[number]) => {
    const { byteLength } = entry.artifact;
    const omit = (reason: Omission['reason']) => {
      result.omittedFiles++;
      const record = { path: entry.relativePath, byteLength, reason };
      // An omission record is input too: it is named only while it fits beside the files.
      if (result.omitted.length < critiqueBounds.namedOmissions && total + encodedBytes(record) <= limit) {
        total += encodedBytes(record);
        result.omitted.push(record);
      }
    };
    if (byteLength > critiqueBounds.fileBytes) omit('file_bytes');
    else if (result.files.length >= critiqueBounds.files) omit('file_count');
    // Encoding never shrinks text, so a file that cannot fit raw is not fetched.
    else if (total + byteLength > limit) omit('total_bytes');
    else {
      const bytes = await transfer.download(entry.artifact, signal);
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        omit('not_text');
        return;
      }
      if (!text.isWellFormed() || text.includes('\0')) {
        omit('not_text');
        return;
      }
      const encoded = encodedBytes({ path: entry.relativePath, text });
      if (total + encoded > limit) {
        omit('total_bytes');
        return;
      }
      total += encoded;
      result.files.push({ path: entry.relativePath, text });
    }
  };
  const files = entries.filter((entry) => entry !== logEntry);
  if (!logEntry) {
    for (const entry of files) await offer(entry);
    return { ...result, omittedCommands: null, commandEvidenceUnavailable: true };
  }
  // #156 K4-4: the commands are offered before bulk data (rank 3), so dense tables cannot leave no room for what
  // the solve's commands printed. They are still given after the files, the contract's order.
  for (const entry of files) if (rank(entry) < 3) await offer(entry);
  // Experiments whose evidence is only a command's output are reviewable too: each command and what it
  // printed, in sequence, inside the same budget.
  const log = await transfer.json(logEntry.artifact, computationLogSchema, signal);
  result.omittedCommands = log.omittedCommands;
  for (const command of [...log.commands].sort((a, b) => a.sequence - b.sequence)) {
    const ref = 'combined' in command.output ? command.output.combined : null;
    let output: string | null = null;
    if (ref && ref.byteLength <= critiqueBounds.fileBytes && total + ref.byteLength <= limit)
      try {
        output = new TextDecoder('utf-8', { fatal: true }).decode(await transfer.download(ref, signal));
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
      }
    const record =
      output !== null && output.isWellFormed() && !output.includes('\0')
        ? {
            sequence: command.sequence,
            command: command.command,
            exitCode: command.exitCode,
            outputTruncated: command.truncated,
            output,
          }
        : null;
    if (!record || total + encodedBytes(record) > limit) {
      result.omittedCommands++;
      continue;
    }
    total += encodedBytes(record);
    result.commands.push(record);
  }
  for (const entry of files) if (rank(entry) >= 3) await offer(entry);
  return result;
}
