import { samePrivateDirectory, removeVerificationScratch } from './verification-macos.ts';
import type { MacSolveBinding } from '../providers/process.ts';
import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  canonicalTransportJson,
  jsonArtifactBytes,
  submissionReply,
  verifyStatementOutputSchema,
} from '@coldharvest/contracts/go-v2';
import { acquirePathLock, PathLockBusy } from '../persistence/path-lock.ts';
import { readPrivate } from '../providers/storage.ts';
import { publishImmutable, settlePublishedFile, syncDirectory } from '../persistence/atomic-file.ts';
import { normalizeOutput } from './output.ts';
import {
  VerificationDisplayLimitError,
  VerificationDraftError,
  VerificationWarningsError,
  withVerificationDraft,
} from './verification-checker.ts';
import { generatedStatementProposal, stageVerificationStatement } from './verification-inputs.ts';
import { moduleConversion, moduleSourcePosition } from './verification-main-file.ts';
import { stagedBackTranslationDefinitions, backTranslationFailure } from './verification-backtranslation.ts';
import { type VerificationSource, verificationModuleName, verificationSha256 } from './verification-snapshot.ts';
import { verificationBuildTimeoutMs } from './verification-runner.ts';
import { terminalShowsVerbatim } from '../text.ts';
import { z } from 'zod';
import type { VerificationToolchain } from './verification-toolchain.ts';

export const statementCheckInstructions =
  'Once your complete statement draft is ready with sorry for its proof, call check_statement before submitting. It runs the pinned local Lean build. Fix any diagnostics and check the corrected draft. Lean warnings are diagnostics too, except that the main theorem uses sorry: the final proof build refuses every warning, and no definition can change after approval. You have at most four calls in this execution, including failed calls. Do not use them to explore. Submit the exact final draft through submit. If submit reports that Lean elaborated the draft but its full type cannot be displayed, follow the diagnostic and submit one repaired draft in this execution.';
type Context = {
  toolchain: VerificationToolchain;
  deadlineMs: number;
  displayRepair?: true;
  sources: { relativePath: string; base64: string }[];
};
type Diagnostic = { file: string | null; line: number | null; column: number | null; message: string };
const notice = (message: string): Diagnostic => ({ file: null, line: null, column: null, message });
const contextFile = 'statement-check-context.json';
const repairFile = 'statement-display-repair.json';
const pendingFile = 'statement-submission-pending.json';
export const statementDisplayIssue = { path: 'source', rule: 'statement_display_limit' };
const busy = { path: 'source', rule: 'statement_check_busy' };
export const statementCheckBusy = 'A statement build is already running. Wait for its diagnostics, then submit again.';

const displayRepairSchema = z.strictObject({
  draft: verifyStatementOutputSchema,
  cause: z.string().max(300),
  feedback: z.string().max(2048),
});
const verdictSchema = z.strictObject({ cause: z.string().min(1).max(300).nullable() });
const unshownCharacters = 'The complete Lean type contains characters a terminal cannot show verbatim.';

async function readStatementRecord<T>(directory: string, file: string, schema: z.ZodType<T>) {
  try {
    await settlePublishedFile(directory, file);
    return schema.parse(JSON.parse(await readPrivate(directory, file, jsonArtifactBytes)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export const readStatementDisplayRepair = (directory: string) =>
  readStatementRecord(directory, repairFile, displayRepairSchema);
export const readPendingStatementSubmission = (directory: string) =>
  readStatementRecord(directory, pendingFile, verifyStatementOutputSchema);

const statementDisplayRepairGuidance =
  'Repair the draft once. Preserve the mathematical claim and its scope. Factor problem objects such as algorithm iterates, residuals, polynomials and norms into named project defs, then refer to them by name in the main theorem. Keep the full main type and each definition body within 65,536 UTF-16 code units. Give each binder its own explicit type, without grouped binders. Submit the complete repaired draft with sorry as its only proof placeholder.';

// #65: the check and the submit refusal give the same cause-specific repair. Separate parentheses do not
// help: Lean groups similar elaborated binder domains however they are written.
const statementDisplayHint = (cause: string) =>
  cause.includes('(grouped binder types)')
    ? ' Lean groups similar elaborated binder domains even if written separately. Give the affected domains distinct named project defs that preserve their meaning.'
    : '';

// Only the controller supplies these paths and sources, after toolchain installation and before dispatch.
export async function prepareStatementCheck(
  directory: string,
  toolchain: VerificationToolchain,
  sources: readonly VerificationSource[],
  deadlineMs: number
) {
  // A saved preparation uses the source snapshot taken for its original draft request.
  const retained = await readPrivate(directory, contextFile, 32 * 1024 * 1024).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (retained !== null) return;
  const context: Context = {
    toolchain,
    deadlineMs,
    displayRepair: true,
    sources: sources.map(({ relativePath, bytes }) => ({ relativePath, base64: bytes.toString('base64') })),
  };
  await publishImmutable(directory, contextFile, Buffer.from(JSON.stringify(context)));
}

async function reserveCall(directory: string) {
  for (let i = 1; i <= 4; i++) {
    try {
      await fs.writeFile(path.join(directory, 'statement-check-' + i + '.used'), '', { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  return false;
}

export function statementCheckDiagnostics(
  error: VerificationDraftError,
  files: Set<string>,
  // #179 (B2 panel): the drafter's file is checked in module form; its positions are given in the file it wrote.
  position: (file: string, line: number, column: number | null) => { line: number; column: number | null },
  // CH-125753: staging may give the drafter's module another name; diagnostics name the file it wrote.
  named: (file: string) => string = (file) => file
): Diagnostic[] {
  // CH-125753: each refused warning at its position, at most six, as an error would be.
  if (error instanceof VerificationWarningsError)
    return error.warnings.slice(0, 6).map(({ file, line, column, message }) => ({
      file: named(file),
      ...(files.has(file) ? position(file, line, column) : { line, column }),
      message:
        ('warning: ' + message).slice(0, 440) + ' The final proof build refuses every warning: fix it in the draft.',
    }));
  const found: Diagnostic[] = [];
  for (const run of error.commands) {
    // Lake interleaves compiler diagnostics and build progress. Lean type errors include
    // unindented continuations (e.g. "but is expected to have type") within the same block.
    const blocks = (run.stdout + '\n' + run.stderr).split(
      /\r?\n(?=(?:error|warning|trace|info):|[✖✔⚠]|Some required targets|Build completed)/u
    );
    for (const block of blocks) {
      const match = /^error: (?:\.\/)?([^:\r\n]+):(\d+):(\d+): ([\s\S]*)$/u.exec(block);
      if (!match) continue;
      if (!files.has(match[1]!)) continue;
      found.push({
        file: named(match[1]!),
        ...position(match[1]!, Number(match[2]), Number(match[3])),
        message: match[4]!.slice(0, 512).replace(/\p{Cc}/gu, ' '),
      });
      if (found.length === 6) return found;
    }
  }
  if (found.length) return found;
  const hit = /^(.+):(\d+): (Forbidden Lean source mechanism: [\s\S]*)$/u.exec(error.message);
  if (hit && files.has(hit[1]!))
    return [{ file: hit[1]!, ...position(hit[1]!, Number(hit[2]), null), message: hit[3]!.slice(0, 512) }];
  return [notice(error.message.slice(0, 512))];
}

type Draft = z.infer<typeof verifyStatementOutputSchema>;
const parseDraft = (input: unknown) =>
  verifyStatementOutputSchema.safeParse(normalizeOutput('verify_statement', input).value);

async function statementSubmissionContext(directory: string): Promise<Context | { displayRepair?: undefined }> {
  return readPrivate(directory, contextFile, 32 * 1024 * 1024).then(JSON.parse, (error) => {
    if (error.code === 'ENOENT') return {};
    throw error;
  });
}

async function displayVerdictFile(context: string, draft: Draft) {
  // A verdict is advisory only. Bind the entire prepared context, exact canonical
  // draft (including source and scope), and audit implementation before reusing it.
  const driver = await fs.readFile(new URL('./verification-audit.lean', import.meta.url));
  const key = verificationSha256(
    canonicalTransportJson({
      // CH-125753: version 3 passes refuse warnings too.
      version: 3,
      converter: moduleConversion,
      context: verificationSha256(context),
      driver: verificationSha256(driver),
      draft,
    })
  );
  return 'statement-display-verdict-' + key + '.json';
}

export async function statementDisplayRepairEnabled(directory: string): Promise<boolean> {
  return (await statementSubmissionContext(directory)).displayRepair === true;
}

export async function checkStatement(directory: string, input: unknown, closed: AbortSignal): Promise<Diagnostic[]> {
  if (!(await reserveCall(directory))) return [notice('The four statement checks for this execution have been used.')];
  const draft = parseDraft(input);
  if (!draft.success) return [notice('Provide the complete statement in the verify_statement output format.')];
  const contextBytes = await readPrivate(directory, contextFile, 32 * 1024 * 1024);
  const context: Context = JSON.parse(contextBytes);
  const verdictFile = context.displayRepair ? await displayVerdictFile(contextBytes, draft.data) : undefined;
  try {
    return await buildStatement(directory, draft.data, context, closed, true, verdictFile);
  } catch (error) {
    if (error instanceof VerificationDisplayLimitError)
      return [notice(error.message + statementDisplayHint(error.message))];
    throw error;
  }
}

// Only the validated native submit path can create these records.
export async function checkStatementSubmission(
  directory: string,
  input: unknown,
  closed: AbortSignal,
  repairIssued: boolean
) {
  const contextBytes = await readPrivate(directory, contextFile, 32 * 1024 * 1024).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (contextBytes === null) return null;
  const context: Context = JSON.parse(contextBytes);
  if (context.displayRepair !== true) return null;
  const draft = parseDraft(input);
  if (!draft.success) return null;
  const bytes = canonicalTransportJson(draft.data);
  const prior = await readStatementDisplayRepair(directory);
  // A complete log line is written before replying. Without it, a restart can replay
  // the refusal. Once it exists, the next valid submission is the last attempt, even
  // if the model sends the same draft. The independent local check will pause it.
  if (prior && !repairIssued && canonicalTransportJson(prior.draft) === bytes)
    return { issue: statementDisplayIssue, reply: prior.feedback };

  // Update the pending snapshot before inspecting or acknowledging this draft. The
  // original refusal stays separately immutable when a replacement arrives.
  const staged = path.join(directory, '.statement-pending-' + randomUUID() + '.tmp');
  const file = await fs.open(staged, 'wx', 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
  await fs.rename(staged, path.join(directory, pendingFile));
  await syncDirectory(directory);
  if (prior) return null;

  let cause: string;
  try {
    await buildStatement(
      directory,
      draft.data,
      context,
      closed,
      false,
      await displayVerdictFile(contextBytes, draft.data)
    );
    return null;
  } catch (error) {
    if (error instanceof PathLockBusy) return { issue: busy, reply: statementCheckBusy };
    if (!(error instanceof VerificationDisplayLimitError)) return null;
    cause = error.message;
  }
  const feedback =
    submissionReply({ accepted: false, issues: [statementDisplayIssue] }) +
    '\n' +
    cause +
    ' ' +
    statementDisplayRepairGuidance +
    statementDisplayHint(cause);
  await publishImmutable(
    directory,
    repairFile,
    Buffer.from(canonicalTransportJson({ draft: draft.data, cause, feedback }))
  );
  return { issue: statementDisplayIssue, reply: feedback };
}

async function buildStatement(
  directory: string,
  draft: Draft,
  context: Context,
  closed: AbortSignal,
  advisory: boolean,
  verdictFile?: string
): Promise<Diagnostic[]> {
  const inspectDisplay = verdictFile !== undefined;
  if (verdictFile && !closed.aborted) {
    const retained = await readStatementRecord(directory, verdictFile, verdictSchema).catch(() => null);
    if (retained) {
      if (retained.cause !== null) throw new VerificationDisplayLimitError(retained.cause);
      return [];
    }
  }
  const dispatch = JSON.parse(await fs.readFile(path.join(directory, 'dispatch.json'), 'utf8'));
  const remaining = Date.parse(dispatch.startedAt) + context.deadlineMs - Date.now() - 60_000;
  if (!Number.isSafeInteger(remaining) || remaining <= 0)
    return [notice('Too little time remains for a build. Submit the completed draft now.')];
  const deadline = AbortSignal.timeout(Math.min(remaining, verificationBuildTimeoutMs));
  const signal = AbortSignal.any([closed, deadline]);
  let release: () => Promise<void>;
  try {
    release = await acquirePathLock(
      path.join(directory, 'statement-check-lock'),
      path.join(directory, 'statement-check-build')
    );
  } catch (error) {
    if (error instanceof PathLockBusy && advisory) return [notice(statementCheckBusy)];
    throw error;
  }
  let root: string | undefined;
  let identity: { dev: number; ino: number } | undefined;
  const macBinding: MacSolveBinding = { unconfirmed: false };
  try {
    root = await fs.realpath(await fs.mkdtemp(path.join(directory, 'statement-check-')));
    identity = await fs.lstat(root);
    signal.throwIfAborted();
    const sources = context.sources.map(({ relativePath, base64 }) => {
      const bytes = Buffer.from(base64, 'base64');
      return { relativePath, bytes, module: verificationModuleName(relativePath), sha256: verificationSha256(bytes) };
    });
    const staged = await stageVerificationStatement(root, sources, generatedStatementProposal(draft));
    try {
      await withVerificationDraft(
        {
          leanPath: staged.staging,
          scratchRoot: root,
          toolchain: context.toolchain,
          signal,
          statementCheckDeadline: { deadline, closed },
          macBinding,
          macRecoveryRoot: directory,
          checkDraftRestatement: advisory && inspectDisplay,
          // CH-125753: the formalizer's own checks report warnings; the submission's acceptance stays as it was, and
          // the controller's independent check refuses them before anything is paid for.
          ...(advisory && { statementWarnings: 'draft' as const }),
          ...(inspectDisplay && { citedBinders: draft.scope?.hypotheses.map((item) => item.binders) }),
        },
        draft.declaration,
        staged.relativePath,
        undefined,
        async (freeze) => {
          if (!inspectDisplay) return;
          const { frozen, typeRepresentation, restatementIssue } = await freeze('preferred');
          if (!terminalShowsVerbatim(frozen.elaboratedType)) throw new VerificationDisplayLimitError(unshownCharacters);
          // Let the drafter repair ambiguous section binders within the existing four advisory checks. No
          // additional dispatch or post-freeze rewrite. The controller checks extraction independently.
          if (advisory) {
            if (restatementIssue) throw new VerificationDraftError(restatementIssue);
            const resolved = stagedBackTranslationDefinitions(staged.sources, typeRepresentation, frozen);
            if (!resolved.complete) throw new VerificationDraftError(backTranslationFailure(resolved));
          }
        }
      );
      if (advisory && verdictFile && !signal.aborted && !macBinding.unconfirmed)
        await publishImmutable(directory, verdictFile, Buffer.from(canonicalTransportJson({ cause: null }))).catch(
          () => {} // An optional cache failure must not discard this fresh verdict.
        );
      return [];
    } catch (error) {
      if (
        inspectDisplay &&
        error instanceof VerificationDisplayLimitError &&
        !closed.aborted &&
        !macBinding.unconfirmed
      ) {
        if (advisory && verdictFile)
          await publishImmutable(
            directory,
            verdictFile,
            Buffer.from(canonicalTransportJson({ cause: error.message }))
          ).catch(
            () => {} // Preserve the observed refusal even if the cache is unusable.
          );
        throw error;
      }
      if (signal.aborted) return [notice('The statement check was interrupted or timed out.')];
      if (error instanceof VerificationDraftError)
        return statementCheckDiagnostics(
          error,
          new Set(staged.sources.map((s) => s.relativePath)),
          (file, line, column) =>
            file === staged.relativePath ? moduleSourcePosition(draft.source, line, column) : { line, column },
          (file) => (file === staged.relativePath ? draft.relativePath : file)
        );
      throw error;
    }
  } finally {
    try {
      if (root && identity && !macBinding.unconfirmed && (await samePrivateDirectory(root, identity)))
        await removeVerificationScratch(root);
    } finally {
      await release();
    }
  }
}
