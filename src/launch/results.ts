import { readArtifactBytes } from './artifacts.ts';
import { isOeisRecord } from './source-text.ts';
import { maxVerificationSourceBytes } from './verification-snapshot.ts';
// #67 H03: the results folder an attempt writes where its command ran (`coldharvest-<target-no>-<run>`, or the
// path `go` was given), and that `sync` rebuilds. It is made only from the service's public artifacts of the
// attempt: its target, the delivered outputs of its screens, solves and critiques, and each solve's produced files
// (from the snapshot manifest the solve published, delivered or not). Raw provider streams, usage ledgers and other
// private local files stay in the state directory: nothing here reads them.
//
// Writing is idempotent. A file is written when it is missing; replaced when it still holds what this folder last
// wrote there (a summary that moved on), and otherwise kept and reported as changed by the participant. A folder
// that holds files of something else (another attempt, or anything not written here) is never written into. No
// link is followed, and a file that appears while it is being written is never replaced.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalTransportJson,
  completionRecordSchema,
  computationLogSchema,
  failureRecordSchema,
  findingViewSchema,
  safeRelativePathSchema,
  snapshotManifestSchema,
  targetCardSchema,
  transportPathKey,
  jsonArtifactBytes,
  noveltyCheckSchema,
  refuteClaimWorkType,
  verificationCheckSchema,
  verifyManifestSchema,
  type NoveltyCheck,
  type VerificationCheck,
  type researchOperations,
} from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { acquirePathLock, PathLockBusy } from '../persistence/path-lock.ts';
import type { LaunchSession, LaunchWorkflow } from './session.ts';
import { computationLogPath } from './solve.ts';
import type { LaunchTransfer } from './transfer.ts';
import { localNoveltyMarkdown } from './novelty-local-report.ts';
import { readableVerificationStatement, resultStatementFile } from './verification-statement-text.ts';
import { verifyMarkdown } from './verify-output.ts';
import { solveOutcomeWords } from './go-output.ts';
import { LaunchServiceError } from './service.ts';

type ContentRef = { id: string; sha256: string; byteLength: number };
type Output = z.infer<typeof completionRecordSchema>['output'];
export const resultsManifest = '.ch/results.json';
const manifestFormat = 'coldharvest-results-folder-v1';
const folderRecordSchema = z.object({
  format: z.literal(manifestFormat),
  workflowId: z.string(),
  runId: z.string(),
  // The workflow revision the folder was last written from (absent in a folder written before it was kept).
  workflowRevision: z.number().int().optional(),
  // `pending`: digests a write that may have stopped (even killed) partway was about to put there.
  files: z.array(z.object({ path: z.string(), sha256: z.string(), pending: z.array(z.string()).optional() })),
});

/** `coldharvest-<target-no>-<first 8 of the run id>`, in the command's own directory. */
export function resultsFolderName(targetNo: number, runId: string): string {
  return `coldharvest-${targetNo}-${runId.slice(0, 8)}`;
}
const reasons = {
  parent_missing: 'The results folder cannot be made: its parent directory does not exist.',
  unsafe: 'The results path holds a link or a file where a folder is needed; nothing was written through it.',
  foreign:
    'The results path already holds files that are not this attempt’s results folder; nothing there was changed.',
  no_run: 'This attempt has no run yet, so it has no results folder.',
  busy: 'Another command is writing this results folder now; nothing was changed by this one.',
  reserved:
    'The results folder may be reserved by a different attempt. Nothing was written. Check the destination before retrying.',
  stale: 'The results folder already holds a newer state of this attempt; nothing was changed.',
} as const;
export class ResultsFolderError extends Error {
  readonly reason: keyof typeof reasons;
  constructor(reason: keyof typeof reasons) {
    super(reasons[reason]);
    this.reason = reason;
  }
}
export interface ResultsFolder {
  readonly path: string;
  readonly written: number;
  readonly kept: number;
  /** Files changed since this folder last wrote them: kept as they are. */
  readonly conflicts: readonly string[];
}
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const json = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
async function fileDigest(file: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const part of createReadStream(file, { signal })) hash.update(part as Buffer);
  return hash.digest('hex');
}

/** What a piece of evidence is to the folder: a record, a log or a manifest; anything else is only a file. */
type Meta =
  | { kind: 'completion'; data: z.infer<typeof completionRecordSchema> }
  | { kind: 'failure'; data: z.infer<typeof failureRecordSchema> }
  | { kind: 'log'; data: z.infer<typeof computationLogSchema> }
  | { kind: 'manifest'; data: z.infer<typeof snapshotManifestSchema> };
type Piece = { artifact: ContentRef; meta: Meta | null };

/**
 * The public evidence of the attempt's screens, solves and critiques, by task and in delivery order: each piece by
 * artifact id, with what it is when it is a record, log or manifest. Only that is kept of its content; an ordinary
 * file is a reference. A failure to read a piece is not passed over, so a folder is never written without it.
 */
async function taskEvidence(
  session: LaunchSession,
  transfer: LaunchTransfer,
  workflow: LaunchWorkflow,
  tasks: ReadonlySet<string>,
  mediaTypes: ReadonlyMap<string, string>,
  signal: AbortSignal
) {
  const pieces = new Map<string, Map<string, Piece>>();
  let after: number | null = 0;
  for (let page = 0; after !== null && page < 100_000; page++) {
    const evidence: z.infer<(typeof researchOperations)['getEvidence']['response']> = await session.service.call(
      'getEvidence',
      { workflowId: workflow.id },
      undefined,
      session.receipt,
      signal,
      after ? { after: String(after) } : {}
    );
    for (const entry of evidence.entries) {
      if (!entry.taskId || !tasks.has(entry.taskId)) continue;
      let meta: Meta | null = null;
      const mediaType = mediaTypes.get(entry.artifact.id);
      if (
        (mediaType === undefined || mediaType === 'application/json') &&
        entry.artifact.byteLength <= jsonArtifactBytes
      ) {
        let value: unknown = null;
        try {
          value = JSON.parse((await transfer.download(entry.artifact, signal)).toString('utf8'));
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
        for (const [kind, schema] of [
          ['completion', completionRecordSchema],
          ['failure', failureRecordSchema],
          ['log', computationLogSchema],
          ['manifest', snapshotManifestSchema],
        ] as const) {
          const parsed = schema.safeParse(value);
          if (parsed.success) {
            // An older or foreign journal may not identify the upload. The CLI registers
            // produced bytes as octet streams and its own structured records as JSON.
            const confirmed =
              mediaType ??
              (
                await session.service.call(
                  'getArtifact',
                  { artifactId: entry.artifact.id },
                  undefined,
                  session.receipt,
                  signal
                )
              ).artifact.mediaType;
            if (confirmed === 'application/json') meta = { kind, data: parsed.data } as Meta;
            break;
          }
        }
      }
      const own = pieces.get(entry.taskId) ?? new Map<string, Piece>();
      own.set(entry.artifact.id, { artifact: entry.artifact, meta });
      pieces.set(entry.taskId, own);
    }
    after = evidence.nextSequence;
  }
  // A produced file is never taken for a record, log or manifest, whatever its content: what a log names as a
  // file, or a manifest names at any path but the log's own, is a file.
  for (const own of pieces.values()) {
    const files = new Set<string>();
    for (const piece of own.values()) {
      if (piece.meta?.kind === 'log') for (const file of piece.meta.data.files) files.add(file.artifact.id);
      if (piece.meta?.kind === 'manifest')
        for (const entry of piece.meta.data.entries)
          if (entry.relativePath !== computationLogPath) files.add(entry.artifact.id);
    }
    for (const [id, piece] of own) if (piece.meta && files.has(id)) own.set(id, { ...piece, meta: null });
  }
  return pieces;
}
/** Each output a task delivered, by execution, in delivery order. */
function deliveredOutputs(pieces: ReadonlyMap<string, Piece>) {
  return [...pieces.values()].flatMap((piece) =>
    piece.meta?.kind === 'completion'
      ? [{ executionId: piece.meta.data.executionId, output: piece.meta.data.output }]
      : []
  );
}

/**
 * What one execution of a solve produced: the files its snapshot names, by path, and every other file it kept, by
 * artifact id. Its record (completion or failure) lists its evidence: first its execution record, then its
 * computation log, or, when part of the capture was lost, the files that survived. The snapshot is the one its
 * accepted output names; otherwise the manifest built from its own log. A file no snapshot names (left out of a
 * snapshot, or a survivor) is kept by artifact id, so no path can ever collide.
 */
async function executionFiles(
  session: LaunchSession,
  transfer: LaunchTransfer,
  pieces: ReadonlyMap<string, Piece>,
  profileSha256: string,
  control: ReadonlySet<string>,
  signal: AbortSignal
) {
  const retrievable = (artifact: ContentRef) => pieces.get(artifact.id)?.artifact.sha256 === artifact.sha256;
  const manifests = [...pieces.values()].filter(
    (piece): piece is Piece & { meta: { kind: 'manifest' } } =>
      piece.meta?.kind === 'manifest' &&
      piece.meta.data.entries.length > 0 &&
      piece.meta.data.entries.every((entry) => retrievable(entry.artifact))
  );
  const used = new Set<string>();
  const executions: {
    executionId: string | null;
    key: string;
    named: Map<string, ContentRef>;
    retained: ContentRef[];
  }[] = [];
  // The manifests the service holds as snapshots of this task's executions, by digest.
  const snapshotted = new Set<string>();
  // The computation logs a delivered record lists.
  const recordedLogs = new Set<string>();
  for (const piece of pieces.values()) {
    if (piece.meta?.kind !== 'completion' && piece.meta?.kind !== 'failure') continue;
    const record = piece.meta.data;
    if (executions.some((value) => value.executionId === record.executionId)) continue;
    const listed = record.evidenceArtifactIds.slice(1).flatMap((id) => (pieces.has(id) ? [pieces.get(id)!] : []));
    const logs = listed.flatMap((value) => (value.meta?.kind === 'log' ? [value.meta.data] : []));
    const logIds = new Set(listed.filter((value) => value.meta?.kind === 'log').map((value) => value.artifact.id));
    for (const id of logIds) recordedLogs.add(id);
    const logged = new Map(logs.flatMap((log) => log.files.map((file) => [file.artifact.id, file.artifact] as const)));
    let entries: z.infer<typeof snapshotManifestSchema>['entries'] | null = null;
    const snapshotId =
      piece.meta.kind === 'completion' && piece.meta.data.output.kind === 'solve'
        ? piece.meta.data.output.snapshotId
        : null;
    if (snapshotId) {
      const { manifest } = await session.service.call(
        'getSnapshot',
        { snapshotId },
        undefined,
        session.receipt,
        signal
      );
      snapshotted.add(manifest.sha256);
      entries = (await transfer.json(manifest, snapshotManifestSchema, signal)).entries;
    } else {
      const own = manifests.find(
        (value) =>
          !used.has(value.artifact.id) &&
          (value.meta.data.entries.some((entry) => logIds.has(entry.artifact.id)) ||
            value.meta.data.entries.every((entry) => logged.has(entry.artifact.id)))
      );
      if (own) used.add(own.artifact.id);
      entries = own?.meta.data.entries ?? null;
    }
    const named = new Map((entries ?? []).map((entry) => [entry.relativePath, entry.artifact] as const));
    const placed = new Set([...named.values()].map((artifact) => artifact.id));
    const retained = new Map<string, ContentRef>();
    for (const artifact of [...listed.map((value) => value.artifact), ...logged.values()])
      if (!placed.has(artifact.id) && retrievable(artifact)) retained.set(artifact.id, artifact);
    executions.push({
      executionId: record.executionId,
      key: record.executionId,
      named,
      retained: [...retained.values()],
    });
  }
  // A snapshot published with no record delivered for it (the command stopped between them) is still kept.
  // Metadata a group below is built from (and so is not itself a file of it).
  const consumed = new Set<string>();
  for (const manifest of manifests)
    if (
      !used.has(manifest.artifact.id) &&
      !snapshotted.has(manifest.artifact.sha256) &&
      consumed.add(manifest.artifact.id)
    )
      executions.push({
        executionId: null,
        key: `unrecorded-${manifest.artifact.id}`,
        named: new Map(manifest.meta.data.entries.map((entry) => [entry.relativePath, entry.artifact] as const)),
        retained: [],
      });
  // A computation log no record lists (the command stopped after uploading it): the files it names that no snapshot
  // above placed are kept by artifact id, with the log itself.
  const placed = () =>
    new Set(executions.flatMap((value) => [...value.named.values(), ...value.retained].map((artifact) => artifact.id)));
  for (const piece of pieces.values()) {
    if (piece.meta?.kind !== 'log' || recordedLogs.has(piece.artifact.id)) continue;
    const already = placed();
    const retained = [piece.artifact, ...piece.meta.data.files.map((file) => file.artifact)].filter(
      (artifact, at, all) =>
        retrievable(artifact) && !already.has(artifact.id) && all.findIndex((value) => value.id === artifact.id) === at
    );
    if (retained.length)
      executions.push({ executionId: null, key: `unrecorded-log-${piece.artifact.id}`, named: new Map(), retained });
  }
  // Evidence nothing accounts for is kept apart, by artifact id, as evidence not assigned to a file: files finalized
  // before the command stopped, or that a record could not list (its capture was lost). Not among it: what a group
  // above holds or is built from, the task's execution profile, and each record and what a record refers to (by id or
  // digest). With no record delivered, a file that merely looks like a record, log or manifest is not known to be one.
  const accounted = placed();
  const recorded = executions.some((value) => value.executionId !== null);
  const referenced = new Set<string>();
  if (recorded)
    for (const piece of pieces.values())
      if (piece.meta) {
        referenced.add(piece.artifact.id);
        strings(piece.meta.data, referenced);
      }
  const orphans = [...pieces.values()]
    .filter(
      (piece) =>
        !accounted.has(piece.artifact.id) &&
        !consumed.has(piece.artifact.id) &&
        piece.artifact.sha256 !== profileSha256 &&
        // This machine's journal says what each of its own uploads was: a request, input or execution record is not.
        !control.has(piece.artifact.id) &&
        !referenced.has(piece.artifact.id) &&
        !referenced.has(piece.artifact.sha256) &&
        !(recorded && piece.meta)
    )
    .map((piece) => piece.artifact);
  return { executions, orphans };
}

/** Pages of the target's history read for a run's findings: they may be anywhere among other runs' findings. */
const findingPages = 1000;
/** Every finding of `runId` on the target, and whether its whole history was read. */
async function runFindings(
  session: LaunchSession,
  transfer: LaunchTransfer,
  targetId: string,
  runId: string,
  signal: AbortSignal
): Promise<{ findings: z.infer<typeof findingViewSchema>[]; complete: boolean }> {
  const findings: z.infer<typeof findingViewSchema>[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < findingPages; page++) {
    const history: z.infer<(typeof researchOperations)['getTargetHistory']['response']> = await session.service.call(
      'getTargetHistory',
      { targetRef: targetId },
      undefined,
      session.receipt,
      signal,
      cursor === null ? {} : { cursor }
    );
    for (const entry of history.findings) {
      const finding = await transfer.json(entry.record, findingViewSchema, signal);
      if (finding.runId === runId) findings.push(finding);
    }
    cursor = history.nextCursor;
    if (cursor === null) return { findings, complete: true };
  }
  return { findings, complete: false };
}

type ResultsOptions = {
  session: LaunchSession;
  transfer: LaunchTransfer;
  workflow: LaunchWorkflow;
  destination: string;
  /** Where the client keeps its per-folder write locks (its own state, never the folder). */
  lockRoot: string;
  /** Sync must confirm an unclaimed folder is still available while holding the writer lock. */
  canClaim?: (destination: string) => Promise<boolean>;
  noveltyRoot?: string;
  /**
   * go-v2.52: false when the session was signed in before the service could hand it every stored check (it leaves out
   * those with a catalog-claim assessment): the Lean exports written before are kept, not rebuilt from a partial list.
   */
  verificationHistory?: boolean;
  signal: AbortSignal;
};
/** Writes, or rebuilds, the attempt's results folder at `destination`. */
export async function writeResultsFolder(options: ResultsOptions): Promise<ResultsFolder> {
  const { session, destination, lockRoot, signal } = options;
  if (!options.workflow.runId) throw new ResultsFolderError('no_run');
  // The parent may be reached through a link (the participant chose it); only what is written below it is guarded.
  const parent = await fs.stat(path.dirname(destination)).catch(() => null);
  if (!parent) throw new ResultsFolderError('parent_missing');
  if (!parent.isDirectory()) throw new ResultsFolderError('unsafe');
  const release = await acquirePathLock(lockRoot, destination).catch((error) => {
    if (error instanceof PathLockBusy) throw new ResultsFolderError('busy');
    throw error;
  });
  try {
    // Evidence can grow without a workflow revision change. Read both under the same
    // lock as publication so two rebuilds cannot publish those reads out of order.
    const { workflow } = await session.service.call(
      'getWorkflow',
      { workflowId: options.workflow.id },
      undefined,
      session.receipt,
      signal
    );
    return await writeLockedResultsFolder({ ...options, workflow });
  } finally {
    await release();
  }
}

async function writeLockedResultsFolder(options: ResultsOptions): Promise<ResultsFolder> {
  const { session, transfer, workflow, destination, signal } = options;
  if (!workflow.runId || !workflow.targetCard) throw new ResultsFolderError('no_run');
  const card = await transfer.json(workflow.targetCard, targetCardSchema, signal);
  // A promoted record keeps its independent screen's original versionless task identity.
  const selection = workflow.selection;
  const prepromotion = new Set(
    selection?.targetVersionId === card.versionId && selection.prepromotionScreen ? selection.taskIds : []
  );
  const of = (role: string) =>
    workflow.tasks.filter(
      (task) =>
        task.role === role &&
        (role === 'novelty'
          ? task.targetVersionId === card.versionId || (task.targetVersionId === null && prepromotion.has(task.id))
          : task.runId === workflow.runId)
    );
  const screens = of('novelty'),
    solves = of('solve'),
    critiques = of('critique');
  // The artifacts this machine uploaded as the attempt's inputs and execution records, by its journal.
  const uploads = (await session.entry()).uploads;
  const control = new Set(
    uploads.flatMap((upload) =>
      upload.artifact && (upload.purpose === 'input' || upload.purpose === 'provider_evidence')
        ? [upload.artifact.id]
        : []
    )
  );
  const mediaTypes = new Map(
    uploads.flatMap((upload) => (upload.artifact ? [[upload.artifact.id, upload.mediaType] as const] : []))
  );
  const pieces = await taskEvidence(
    session,
    transfer,
    workflow,
    new Set([...screens, ...solves, ...critiques].map((task) => task.id)),
    mediaTypes,
    signal
  );

  // Every file the folder holds, by its path inside the folder: either bytes, or a public artifact to fetch.
  const files = new Map<string, { bytes: Buffer } | { artifact: ContentRef }>();
  files.set('target.json', { bytes: json(card) });
  // #92 B2: the target as a person reads it; `go` points here instead of printing the whole statement.
  files.set('target.md', { bytes: Buffer.from(targetMarkdown(card)) });
  // #92 B4: the attempt's stored novelty checks, readable, with the reports' own words. They are supplementary: a
  // failure to read them never withholds the rest of the folder, and keeps the novelty.md written before.
  const checks = await attemptNoveltyChecks(session, transfer, workflow.id, signal)
    .then(async (records) => {
      if (records.length)
        files.set('novelty.md', {
          bytes: Buffer.from((await localNoveltyMarkdown(records, options.noveltyRoot)).text),
        });
      return records;
    })
    .catch((error: unknown) => {
      if (signal.aborted) throw error;
      return null;
    });
  // #92 B5: the attempt's stored Lean checks: verify.md, the latest statement's source, and the files of the latest
  // passing check. Like novelty.md, a failure to read them keeps what was written before.
  let verifications =
    options.verificationHistory === false
      ? null
      : await attemptVerificationChecks(session, transfer, workflow.id, signal).catch((error: unknown) => {
          if (signal.aborted) throw error;
          return null;
        });
  const listed = verifications;
  if (listed?.length)
    try {
      const readable = new Map<string, string>();
      for (const check of listed) {
        if (!check.statement) continue;
        const statement = check.statement;
        files.set(resultStatementFile(check.id), { bytes: Buffer.from(statement.elaboratedType) });
        // An older source can be unavailable independently of the exact type in the stored check.
        const download =
          statement.source.byteLength <= jsonArtifactBytes
            ? transfer.download(statement.source, signal)
            : readArtifactBytes(session.service, session.receipt, statement.source, maxVerificationSourceBytes, signal);
        const bytes = await download.catch((error: unknown) => {
          if (signal.aborted) throw error;
          return null;
        });
        if (bytes)
          readable.set(check.id, readableVerificationStatement(bytes, statement.declaration, statement.elaboratedType));
      }
      files.set('verify.md', { bytes: Buffer.from(verifyMarkdown(listed, readable)) });
      const newest = (wanted: (check: VerificationCheck) => boolean) =>
        [...listed]
          .filter(wanted)
          .sort((a, b) => b.checkedAt.localeCompare(a.checkedAt) || b.id.localeCompare(a.id))[0];
      // The files are fetched here, inside this fallback, so an unavailable one keeps the earlier export instead of
      // failing the rebuild after it began replacing files. Each lands in the content store, where the writer reads
      // it back one file at a time, so no more than one is held in memory. (A file above the bounded read size,
      // which a Lean source does not reach, is fetched by the writer.)
      const fetched = async (artifact: ContentRef) => {
        if (artifact.byteLength <= jsonArtifactBytes) await transfer.download(artifact, signal);
        return { artifact };
      };
      const stated = newest((check) => check.statement !== null);
      if (stated?.statement) files.set('verify/statement.lean', await fetched(stated.statement.source));
      const passed = newest((check) => check.status === 'passed' && check.manifest !== null);
      if (passed?.manifest) {
        const manifest = await transfer.json(passed.manifest, verifyManifestSchema, signal);
        // The Lean project only: its evidence (logs, phase records, archived rounds) stays under lean/evidence/.
        for (const file of manifest.files)
          if (!file.relativePath.startsWith('evidence/'))
            files.set('verify/project/' + file.relativePath, await fetched(file.artifact));
      }
    } catch (error) {
      if (signal.aborted) throw error;
      // As when the checks cannot be read: what was written before stays.
      for (const relative of [...files.keys()])
        if (relative === 'verify.md' || relative.startsWith('verify/')) files.delete(relative);
      verifications = null;
    }
  const lines = {
    screens: [] as string[],
    solves: [] as string[],
    critiques: [] as string[],
    findings: [] as string[],
  };
  type Task = (typeof workflow.tasks)[number];
  // A task's result is the output of the execution the service adopted (the task returned with it). Any other
  // output it delivered (refused at completion, superseded, or late after the attempt closed) is kept apart, by
  // execution, and says so.
  const settled = async (task: Task, name: string) => {
    const delivered = deliveredOutputs(pieces.get(task.id) ?? new Map());
    const adopted =
      task.state === 'returned' && delivered.length
        ? ((await session.task(task.id, signal)).execution?.executionId ?? null)
        : null;
    const kept: string[] = [];
    let output: Output | null = null;
    for (const record of delivered)
      if (record.executionId === adopted && !output) output = record.output;
      else {
        const file = `unaccepted/${name}-${record.executionId}.json`;
        files.set(file, { bytes: json(record.output) });
        kept.push(file);
      }
    const note = kept.length
      ? ` (task ${task.state}); retained output not accepted: ${kept.join(', ')}`
      : output
        ? ''
        : ` (task ${task.state})`;
    return { output, note, adopted };
  };
  for (const [at, task] of screens.entries()) {
    const { output, note } = await settled(task, `screen-${at + 1}`);
    if (output?.kind !== 'novelty') {
      lines.screens.push(`- Screen ${at + 1}: no accepted output${note}.`);
      continue;
    }
    files.set(`screen/screen-${at + 1}.json`, {
      bytes: json({
        verdict: output.verdict,
        explanation: output.explanation,
        retrieval: output.retrieval,
        ...(output.standingRecordScreen ? { standingRecordScreen: output.standingRecordScreen } : {}),
      }),
    });
    lines.screens.push(`- Screen ${at + 1}: ${output.verdict}${note}`);
  }
  for (const [at, task] of solves.entries()) {
    const { output, note, adopted } = await settled(task, `solve-${at + 1}`);
    if (output?.kind === 'solve') {
      files.set(`results/solve-${at + 1}.json`, { bytes: json(output) });
      lines.solves.push(
        `- Solve ${at + 1}: ${solveOutcomeWords(
          output.outcome,
          workflow.results.find((result) => result.taskId === task.id),
          card.workType === refuteClaimWorkType
        )}${output.claim ? ` — ${output.claim.replace(/\s+/g, ' ').slice(0, 300)}` : ''}${note}`
      );
    } else lines.solves.push(`- Solve ${at + 1}: no accepted answer${note}. Its produced files are listed below.`);
    // The files of the execution whose answer was accepted (or, with none accepted, of the latest one) are the
    // solve's; any other execution's are kept apart, by execution, like its output.
    const { executions, orphans } = await executionFiles(
      session,
      transfer,
      pieces.get(task.id) ?? new Map(),
      task.profileSha256,
      control,
      signal
    );
    const primary =
      executions.find((value) => adopted !== null && value.executionId === adopted) ??
      executions.findLast((value) => value.executionId !== null) ??
      executions[0] ??
      null;
    let retainedCount = 0;
    for (const execution of executions) {
      const own = execution === primary;
      const named = own ? `files/solve-${at + 1}` : `unaccepted/files/solve-${at + 1}-${execution.key}`;
      const kept = own ? `retained/solve-${at + 1}` : `unaccepted/retained/solve-${at + 1}-${execution.key}`;
      for (const [relative, artifact] of execution.named) files.set(`${named}/${relative}`, { artifact });
      for (const artifact of execution.retained) files.set(`${kept}/${artifact.id}`, { artifact });
      if (own) retainedCount = execution.retained.length;
    }
    for (const artifact of orphans) files.set(`unassigned/solve-${at + 1}/${artifact.id}`, { artifact });
    if (orphans.length)
      lines.solves.push(
        `  ${orphans.length} pieces of its evidence that nothing accounts for (files it may have produced, or its execution's own records) are in unassigned/solve-${at + 1}/, by artifact id.`
      );
    if (retainedCount)
      lines.solves.push(
        `  ${retainedCount} files it kept that its snapshot does not name are in retained/solve-${at + 1}/, by artifact id.`
      );
  }
  for (const [at, task] of critiques.entries()) {
    const { output, note } = await settled(task, `critique-${at + 1}`);
    if (output?.kind !== 'critique') {
      lines.critiques.push(`- Critique ${at + 1}: no accepted output${note}.`);
      continue;
    }
    files.set(`critiques/critique-${at + 1}.json`, { bytes: json(output) });
    lines.critiques.push(`- Critique ${at + 1}: ${output.verdict}; target match: ${output.targetMatch}${note}`);
  }
  // Each finding of this run as the service holds it, under the identity its critiques review it by.
  const found = await runFindings(session, transfer, card.targetId, workflow.runId, signal);
  for (const finding of found.findings.sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  )) {
    files.set(`findings/${finding.id}.json`, { bytes: json(finding) });
    lines.findings.push(
      `- ${finding.id} (${finding.kind}, ${finding.status}): ${finding.statement.replace(/\s+/g, ' ').slice(0, 300)}`
    );
  }
  if (!found.complete)
    lines.findings.push(
      '- The target’s history was too long to read in full: findings of this run may be missing here.'
    );
  files.set('README.md', { bytes: Buffer.from(readme(card, workflow, lines, [...files.keys()])) });

  // Check ownership just before writing, in case the participant changed the directory during the read.
  if (options.canClaim && !(await resultsFolderWorkflow(destination)) && !(await options.canClaim(destination)))
    throw new ResultsFolderError('reserved');
  const previous = await ownedFolder(destination, workflow);
  await ensureDirectory(destination, '.');
  // The folder's own record: which attempt it belongs to and what it holds, so it can be rebuilt. It is written
  // before anything else, so a write that stops partway leaves a folder this attempt still owns and can finish.
  const writeRecord = async (held: ReadonlyMap<string, readonly string[]>) => {
    const record = Buffer.from(
      canonicalTransportJson({
        format: manifestFormat,
        workflowId: workflow.id,
        invocationId: workflow.invocationId,
        runId: workflow.runId,
        workflowRevision: workflow.revision,
        targetId: card.targetId,
        targetNo: card.targetNo,
        files: [...held.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([relative, [digest, ...pending]]) => ({
            path: relative,
            sha256: digest!,
            ...(pending.length ? { pending } : {}),
          })),
      })
    );
    const directory = await ensureDirectory(destination, '.ch');
    const staged = path.join(directory, `.results.${randomUUID()}.tmp`);
    try {
      await fs.writeFile(staged, record, { flag: 'wx', mode: 0o644 });
      await fs.rename(staged, path.join(directory, 'results.json'));
    } finally {
      await fs.unlink(staged).catch(() => {});
    }
  };
  // Before anything is published, the record claims what this write may put at each path, beside what was there:
  // a write killed partway still leaves every file it published recognized as this folder's own.
  const digestOf = (source: { bytes: Buffer } | { artifact: ContentRef }) =>
    'bytes' in source ? sha256(source.bytes) : source.artifact.sha256;
  const claim = new Map(previous);
  for (const [relative, source] of files)
    claim.set(relative, [...new Set([...(previous.get(relative) ?? []), digestOf(source)])]);
  await writeRecord(claim);
  // What the folder holds as this write goes: what it held before, with each file written or found in place.
  const held = new Map<string, readonly string[]>(previous);
  let written = 0,
    kept = 0;
  const conflicts: string[] = [];
  const recorded = new Map<string, readonly string[]>();
  // A file kept as the participant changed it stays recorded as this folder last wrote it (or not at all).
  const keepRecorded = (relative: string) => {
    const before = previous.get(relative);
    if (before === undefined) recorded.delete(relative);
    else recorded.set(relative, before);
  };
  let complete = false;
  try {
    // First, a file this folder wrote that it no longer holds (an output later accepted, a renumbered task) is
    // removed while it still holds what was written, so the new set's paths are free; a changed one is the
    // participant's and is left as it is.
    for (const [relative, digests] of previous) {
      if (files.has(relative)) continue;
      // A finding file this read did not reach (the history was cut short), or a novelty.md whose checks could
      // not be read now, stays as it is, and stays recorded.
      if (
        (!found.complete && relative.startsWith('findings/')) ||
        (checks === null && relative === 'novelty.md') ||
        (verifications === null && (relative === 'verify.md' || relative.startsWith('verify/')))
      ) {
        recorded.set(relative, digests);
        continue;
      }
      signal.throwIfAborted();
      const segments = relative.split('/');
      if (!segments.every((segment) => safeRelativePathSchema.safeParse(segment).success)) continue;
      const directory = await existingDirectory(destination, segments.slice(0, -1));
      if (!directory) continue;
      const target = path.join(directory, segments.at(-1)!);
      const present = await fs.lstat(target).catch(() => null);
      if (!present?.isFile()) continue;
      const outcome = await remove(target, digests, signal);
      // It could not be moved (a lock, permissions): it stays recorded, to be removed by a later write.
      if (outcome === 'kept') recorded.set(relative, digests);
      else held.delete(relative);
      // Directories it leaves empty go too, so a file or folder of the new set can take their place.
      if (outcome === 'removed')
        for (let dir = directory; dir !== destination && dir.startsWith(destination); dir = path.dirname(dir))
          if (
            !(await fs.rmdir(dir).then(
              () => true,
              () => false
            ))
          )
            break;
    }
    for (const [relative, source] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      signal.throwIfAborted();
      const segments = relative.split('/');
      // A produced file's own path is checked by the contract; the folder's prefix is only a containment.
      if (!segments.every((segment) => safeRelativePathSchema.safeParse(segment).success))
        throw new ResultsFolderError('unsafe');
      const directory = await ensureDirectory(destination, segments.slice(0, -1).join('/'));
      const target = path.join(directory, segments.at(-1)!);
      const expected = digestOf(source);
      recorded.set(relative, [expected]);
      const present = await fs.lstat(target).catch(() => null);
      if (present) {
        if (!present.isFile()) throw new ResultsFolderError('unsafe');
        const actual = await fileDigest(target, signal);
        if (actual === expected) {
          held.set(relative, [expected]);
          kept++;
          continue;
        }
        // Still what this folder wrote there last: it moved on (a summary, a later delivery) and is brought up to date.
        if (!(previous.get(relative) ?? []).includes(actual)) {
          conflicts.push(relative);
          keepRecorded(relative);
          continue;
        }
      }
      // A short staging name: a produced file's own name may already be near the filesystem's limit.
      const staged = path.join(directory, `.ch-${randomUUID()}.tmp`);
      try {
        if ('bytes' in source) await fs.writeFile(staged, source.bytes, { flag: 'wx', mode: 0o644 });
        else {
          await transfer.downloadFile(source.artifact, staged, signal);
          await fs.chmod(staged, 0o644);
        }
        if (
          present ? !(await replace(staged, target, previous.get(relative)!, signal)) : !(await publish(staged, target))
        ) {
          // It was changed, or appeared, while being written: whoever made it keeps it.
          conflicts.push(relative);
          keepRecorded(relative);
          continue;
        }
        held.set(relative, [expected]);
        written++;
      } finally {
        await fs.unlink(staged).catch(() => {});
      }
    }
    complete = true;
  } finally {
    // Complete, the record lists exactly what this attempt's folder holds; stopped partway, what is there so far.
    await writeRecord(complete ? recorded : held).catch((error) => {
      if (complete) throw error;
    });
  }
  return { path: destination, written, kept, conflicts };
}

/**
 * Replaces `target` with `staged` only while it still holds `digest`, what this folder last wrote there: the file
 * is first moved aside, so an edit saved meanwhile is either moved and found changed (and put back) or made anew
 * after the move (and kept). False when it was changed.
 */
async function replace(
  staged: string,
  target: string,
  digests: readonly string[],
  signal: AbortSignal
): Promise<boolean> {
  const aside = path.join(path.dirname(target), `.ch-${randomUUID()}.old`);
  try {
    await fs.rename(target, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return publish(staged, target);
    throw error;
  }
  // The moved file is removed only once it is no longer needed: replaced by what this folder wrote (it held that
  // folder's own earlier bytes), or back in place. Otherwise it is put back, or left beside the file to recover.
  let done = false;
  try {
    if (digests.includes(await fileDigest(aside, signal))) {
      const replaced = await publish(staged, target);
      done = true;
      return replaced;
    }
    // Changed by the participant: theirs goes back, unless a newer file of theirs is already there.
    done = await publish(aside, target);
    return false;
  } catch (error) {
    done = await publish(aside, target).catch(() => false);
    throw error;
  } finally {
    if (done) await fs.unlink(aside).catch(() => {});
  }
}
/**
 * Removes `target` only while it still holds one of `digests`: moved aside first and checked there, so an edit saved
 * meanwhile is put back (or, made after the move, never touched). True when it was removed.
 */
async function remove(
  target: string,
  digests: readonly string[],
  signal: AbortSignal
): Promise<'removed' | 'changed' | 'kept'> {
  const aside = path.join(path.dirname(target), `.ch-${randomUUID()}.old`);
  try {
    await fs.rename(target, aside);
  } catch (error) {
    // Gone already: nothing to remove. Otherwise it is still there, and still this folder's.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'changed' : 'kept';
  }
  let restore = true;
  try {
    restore = !digests.includes(await fileDigest(aside, signal));
  } finally {
    // Changed (or not known to be unchanged): it goes back; left beside the file only if that fails.
    if (!restore || (await publish(aside, target).catch(() => false))) await fs.unlink(aside).catch(() => {});
  }
  return restore ? 'changed' : 'removed';
}
/** The existing directory `segments` below `root`, or null: nothing is made, and no link or file is passed. */
async function existingDirectory(root: string, segments: readonly string[]): Promise<string | null> {
  let current = root;
  for (const segment of ['', ...segments]) {
    current = segment ? path.join(current, segment) : current;
    const info = await fs.lstat(current).catch(() => null);
    if (!info?.isDirectory() || info.isSymbolicLink()) return null;
  }
  return current;
}
async function readFolderRecord(folder: string) {
  for (const part of [folder, path.join(folder, '.ch')]) {
    const info = await fs.lstat(part).catch(() => null);
    if (!info?.isDirectory() || info.isSymbolicLink()) return null;
  }
  const recordPath = path.join(folder, resultsManifest);
  try {
    const file = await fs.open(recordPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) return null;
      const record = folderRecordSchema.safeParse(JSON.parse(await file.readFile('utf8')));
      return record.success ? record.data : null;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}
// Only parents may be links. A leaf's identity, when present, is the directory entry itself.
async function folderIdentity(location: string, parent = false) {
  const inspect = parent ? fs.stat : fs.lstat;
  const info = await inspect(location, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  return info && `${info.dev}:${info.ino}`;
}

/** Compare two absolute results paths, even after their folder and manifest have disappeared. */
export async function sameResultsFolder(given: string, recorded: string): Promise<boolean> {
  if (given === recorded) return true;
  const leaf = path.basename(given);
  const other = path.basename(recorded);
  // The transport key is only a filter. A case-sensitive volume can have both spellings.
  if (transportPathKey(leaf) !== transportPathKey(other)) return false;
  const parent = path.dirname(given);
  const original = path.dirname(recorded);
  if (parent !== original) {
    const current = await folderIdentity(parent, true);
    if (!current || current !== (await folderIdentity(original, true))) return false;
  }
  if (leaf === other) return true;
  const a = await folderIdentity(given);
  const b = await folderIdentity(recorded);
  if (a || b) return a === b;

  // Ask this filesystem about the exact pair of missing names. The private probe never creates
  // either destination, follows a leaf link or removes any contents supplied by another writer.
  const probe = await fs.mkdtemp(path.join(parent, '.ch-names-'));
  const sample = path.join(probe, leaf);
  try {
    await fs.mkdir(sample, { mode: 0o700 });
    try {
      return (await folderIdentity(path.join(probe, other))) === (await folderIdentity(sample));
    } finally {
      await fs.rmdir(sample);
    }
  } finally {
    await fs.rmdir(probe);
  }
}

/** The attempt (workflow id) a results folder at `folder` was written for, from its record; null if none. */
export async function resultsFolderWorkflow(folder: string): Promise<string | null> {
  return (await readFolderRecord(folder))?.workflowId ?? null;
}
/** Moves `staged` to `target` only if `target` does not exist yet; false when it appeared meanwhile. */
async function publish(staged: string, target: string): Promise<boolean> {
  try {
    await fs.link(staged, target);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return false;
    // A filesystem without hard links: an exclusive copy still never replaces a file that is there.
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'ENOSYS') throw error;
  }
  try {
    await fs.copyFile(staged, target, constants.COPYFILE_EXCL);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}
const inLeanWorkspace = (relativePath: string) => transportPathKey(relativePath.split('/')[0] ?? '') === 'lean';

/** Ignore Finder metadata and, during results restoration, an existing Lean subdirectory. */
export async function resultsDirectoryEntries(destination: string, preserveLean = false): Promise<string[]> {
  const entries = await fs.readdir(destination, { withFileTypes: true });
  return entries
    .filter(
      (entry) =>
        !(entry.name === '.DS_Store' && entry.isFile()) &&
        !(preserveLean && inLeanWorkspace(entry.name) && entry.isDirectory())
    )
    .map((entry) => entry.name);
}

/**
 * #106: whether `destination` may become this attempt's relocated folder: missing, empty (Finder metadata aside), a
 * first write stopped before its record, or already this attempt's own. Unlike a rebuild, a Lean tree counts as content.
 */
export async function relocationDestination(
  destination: string,
  workflowId: string
): Promise<'ready' | 'occupied' | 'unusable'> {
  try {
    const info = await fs.lstat(destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!info) return 'ready';
    if (!info.isDirectory() || info.isSymbolicLink()) return 'unusable';
    const entries = await resultsDirectoryEntries(destination);
    if (!entries.length) return 'ready';
    if (entries.length === 1 && entries[0] === '.ch') {
      const own = await fs.lstat(path.join(destination, '.ch'));
      if (
        own.isDirectory() &&
        !own.isSymbolicLink() &&
        (await fs.readdir(path.join(destination, '.ch'))).every((name) => /^\.results\.[0-9a-f-]+\.tmp$/.test(name))
      )
        return 'ready';
    }
    return (await readFolderRecord(destination))?.workflowId === workflowId ? 'ready' : 'occupied';
  } catch {
    return 'unusable';
  }
}

/**
 * What this folder last wrote, by path: empty for a folder that does not exist yet or is empty. A folder with
 * participant files and no record for this attempt is refused.
 */
async function ownedFolder(destination: string, workflow: LaunchWorkflow): Promise<Map<string, string[]>> {
  const info = await fs.lstat(destination).catch(() => null);
  if (!info) return new Map();
  if (!info.isDirectory() || info.isSymbolicLink()) throw new ResultsFolderError('unsafe');
  const entries = await resultsDirectoryEntries(destination, true);
  if (!entries.length) return new Map();
  // Only the record's own directory, its record never written (the first write stopped before it): still new.
  if (entries.length === 1 && entries[0] === '.ch') {
    const own = await fs.lstat(path.join(destination, '.ch'));
    if (
      own.isDirectory() &&
      !own.isSymbolicLink() &&
      (await fs.readdir(path.join(destination, '.ch'))).every((name) => /^\.results\.[0-9a-f-]+\.tmp$/.test(name))
    )
      return new Map();
  }
  const record = await readFolderRecord(destination);
  if (!record || record.workflowId !== workflow.id || record.runId !== workflow.runId)
    throw new ResultsFolderError('foreign');
  // Written from a newer state of the attempt than this write read (a sync that read before the attempt's own final
  // write): nothing is rolled back.
  if ((record.workflowRevision ?? 0) > workflow.revision) throw new ResultsFolderError('stale');
  return new Map(
    record.files
      .filter((file) => !inLeanWorkspace(file.path))
      .map((file) => [file.path, [file.sha256, ...(file.pending ?? [])]])
  );
}
/**
 * The directory `relative` below `root`, made where missing. Every component is checked as it is reached and none
 * may be a link or a file, so nothing is ever written outside `root`.
 */
async function ensureDirectory(root: string, relative: string): Promise<string> {
  let current = root;
  for (const segment of relative === '.' || relative === '' ? [''] : ['', ...relative.split('/')]) {
    current = segment ? path.join(current, segment) : current;
    const info = await fs.lstat(current).catch(() => null);
    if (info) {
      if (!info.isDirectory() || info.isSymbolicLink()) throw new ResultsFolderError('unsafe');
      continue;
    }
    await fs.mkdir(current, { mode: 0o755 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const made = await fs.lstat(current);
    if (!made.isDirectory() || made.isSymbolicLink()) throw new ResultsFolderError('unsafe');
  }
  return current;
}

/** Every Lean verification check the service stores for an attempt; none for an attempt it does not offer. */
export async function attemptVerificationChecks(
  session: Pick<LaunchSession, 'service' | 'receipt'>,
  transfer: Pick<LaunchTransfer, 'json'>,
  attemptId: string,
  signal: AbortSignal
): Promise<VerificationCheck[]> {
  const checks = new Map<string, VerificationCheck>();
  let after: string | null = null;
  // The service pages these by check time, so a cursor is not ordered by its ID; a repeated one is the fault.
  const cursors = new Set<string>();
  try {
    do {
      const page: Awaited<ReturnType<typeof session.service.call<'listAttemptVerificationChecks'>>> =
        await session.service.call(
          'listAttemptVerificationChecks',
          { attemptId },
          undefined,
          session.receipt,
          signal,
          after ? { after } : {}
        );
      if (page.next !== null && cursors.has(page.next))
        throw new LaunchServiceError('INVALID_RESPONSE', null, 'listAttemptVerificationChecks');
      if (page.next !== null) cursors.add(page.next);
      after = page.next;
      for (const summary of page.checks) {
        const { check: ref } = await session.service.call(
          'readVerificationCheck',
          { checkId: summary.id },
          undefined,
          session.receipt,
          signal
        );
        // A check with a statement carries an asynchronous type-digest refinement, so it is parsed asynchronously.
        const parsed = await verificationCheckSchema.safeParseAsync(await transfer.json(ref, z.unknown(), signal));
        if (!parsed.success) throw new LaunchServiceError('INVALID_RESPONSE', null, 'readVerificationCheck');
        const check = parsed.data;
        if (check.id !== summary.id || check.attemptId !== attemptId)
          throw new LaunchServiceError('INVALID_RESPONSE', null, 'readVerificationCheck');
        checks.set(check.id, check);
      }
    } while (after !== null);
  } catch (error) {
    if (
      error instanceof LaunchServiceError &&
      error.code === 'NOT_FOUND' &&
      error.operation === 'listAttemptVerificationChecks'
    )
      return [];
    throw error;
  }
  return [...checks.values()];
}

/**
 * Every novelty check the service stores for an attempt. An attempt the service does not offer for novelty
 * checks (not completed, or no eligible solve) has none.
 */
async function attemptNoveltyChecks(
  session: LaunchSession,
  transfer: LaunchTransfer,
  attemptId: string,
  signal: AbortSignal
): Promise<NoveltyCheck[]> {
  const checks = new Map<string, NoveltyCheck>();
  let after: string | null = null;
  try {
    do {
      const page: Awaited<ReturnType<typeof session.service.call<'listAttemptNoveltyChecks'>>> =
        await session.service.call(
          'listAttemptNoveltyChecks',
          { attemptId },
          undefined,
          session.receipt,
          signal,
          after ? { after } : {}
        );
      if (after && page.next && page.next <= after)
        throw new LaunchServiceError('INVALID_RESPONSE', null, 'listAttemptNoveltyChecks');
      after = page.next;
      for (const summary of page.checks) {
        const { check: ref } = await session.service.call(
          'readNoveltyCheck',
          { checkId: summary.id },
          undefined,
          session.receipt,
          signal
        );
        const check = await transfer.json(ref, noveltyCheckSchema, signal);
        if (check.id !== summary.id || check.attemptId !== attemptId)
          throw new LaunchServiceError('INVALID_RESPONSE', null, 'readNoveltyCheck');
        checks.set(check.id, check);
      }
    } while (after !== null);
  } catch (error) {
    // The attempt itself is not offered for novelty checks (not completed, no eligible solve): it has none. A check
    // that is listed but cannot be read is a failure to read, not an absence.
    if (
      error instanceof LaunchServiceError &&
      error.code === 'NOT_FOUND' &&
      error.operation === 'listAttemptNoveltyChecks'
    )
      return [];
    throw error;
  }
  return [...checks.values()];
}

/** The target card as Markdown: its exact texts verbatim under headings, then status and sources. */
export function targetMarkdown(card: z.infer<typeof targetCardSchema>): string {
  const section = (heading: string, value: unknown) =>
    typeof value === 'string' && value ? [`## ${heading}`, '', value, ''] : [];
  const date = card.documentedStatus.asOf.value ? ` (as of ${card.documentedStatus.asOf.value})` : '';
  return [
    `# CH-${card.targetNo}: ${card.title}`,
    '',
    `Version ${card.versionNo}. Work type: ${card.workType}.${card.questionLocator ? ` Where it appears: ${card.questionLocator}.` : ''}`,
    '',
    // K2 (CH-144): a seed's copied OEIS record is the source's context, not a plain-language explanation. Kept exact.
    ...section(
      card.layExplanation && isOeisRecord(card.layExplanation) ? 'Source record' : 'In plain words',
      card.layExplanation
    ),
    ...section('Exact statement', card.typeDetails.statementMarkdown),
    ...section('Assumptions', card.typeDetails.assumptionsMarkdown),
    ...section('Resolution criteria', card.typeDetails.resolutionCriteriaMarkdown),
    ...section('Success standard', card.successStandard),
    ...section('Scope', card.scope),
    `## Documented status: ${card.documentedStatus.status}${date}`,
    '',
    card.documentedStatus.statement,
    '',
    ...(card.documentedStatus.sources.length
      ? [
          '## Sources',
          '',
          ...card.documentedStatus.sources.map(
            (source) =>
              `- ${source.title ?? source.url} (${source.role})${source.locator ? `, ${source.locator}` : ''}: ${source.url}`
          ),
          '',
        ]
      : []),
  ].join('\n');
}
function readme(
  card: z.infer<typeof targetCardSchema>,
  workflow: LaunchWorkflow,
  lines: {
    screens: readonly string[];
    solves: readonly string[];
    critiques: readonly string[];
    findings: readonly string[];
  },
  paths: readonly string[]
): string {
  const or = (values: readonly string[]) => (values.length ? values : ['- None.']);
  return [
    `# CH-${card.targetNo}: ${card.title}`,
    '',
    `Attempt ${workflow.id} (${workflow.command}), run ${workflow.runId}. Status: ${workflow.status}${workflow.closeReason ? ` (${workflow.closeReason})` : ''}.`,
    '',
    '## Prior-resolution screens',
    ...or(lines.screens),
    '',
    '## Results',
    ...or(lines.solves),
    '',
    '## Findings',
    ...or(lines.findings),
    '',
    '## Critiques',
    ...or(lines.critiques),
    '',
    '## Files',
    ...paths.map((value) => `- ${value}`),
    '',
    'Everything here is public research from the service. Run `coldharvest sync --path <this folder>` to rebuild',
    'missing files and bring the summary up to date; a file you changed is kept as it is.',
    '',
  ].join('\n');
}
/** Every string in `value`, deep: the artifact ids and digests a record refers to are among them. */
function strings(value: unknown, into: Set<string>): Set<string> {
  if (typeof value === 'string') into.add(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, into);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) strings(item, into);
  return into;
}
