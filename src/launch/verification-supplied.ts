import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { verifyClaimScopeSchema } from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { terminalShowsVerbatim } from '../text.ts';
import { publishImmutable, settlePublishedFile } from '../persistence/atomic-file.ts';
import { privateDirectory, readPrivateBytes } from '../providers/storage.ts';
import {
  checkVerificationProject,
  missingWitness,
  restatementRefusal,
  VerificationDraftError,
  withVerificationDraft,
  type FrozenVerificationType,
  type VerificationLocalResult,
} from './verification-checker.ts';
import { stageVerificationStatement, writeVerificationSource } from './verification-inputs.ts';
import { codeOf, proofMainSource } from './verification-main-file.ts';
import type { VerificationCommandRun } from './verification-runner.ts';
import { readVerificationJson, retainVerificationJson } from './verification-phase.ts';
import {
  auditVerificationSource,
  forbiddenSourceCause,
  maxVerificationSourceBytes,
  verificationModuleName,
  verificationSha256,
} from './verification-snapshot.ts';
import {
  citationsForm,
  parseSuppliedCitations,
  suppliedScope,
  SuppliedCitationsError,
  type ClaimScope,
  type SuppliedCitations,
} from './verification-supplied-citations.ts';
import type { VerificationToolchain } from './verification-toolchain.ts';

/**
 * #192 W8b (go-v2.61): `ch verify --proof MAIN.lean --proof Verification.lean` checks a formalization the person
 * supplies. No ColdHarvest model drafts or proves it: it is checked locally first (before anything is started, recorded
 * or spent), then its statement is reviewed, Lean checks it again, and it is delivered with no formalizer.
 */
export type SuppliedProof = {
  /** The supplied files as given, resolved from the working directory. */
  readonly main: string;
  readonly verification: string;
  /** `--declaration`: the main theorem, when not the main file's last top-level theorem. */
  readonly declaration?: string;
  /** `--citations`: a JSON file naming the published theorem each cited premise comes from. */
  readonly citations?: string;
};

export type SuppliedSources = {
  /** The main module at its own file name (its Verification.lean imports it by that name). */
  readonly main: { readonly relativePath: string; readonly bytes: Buffer };
  readonly verification: { readonly relativePath: 'Verification.lean'; readonly bytes: Buffer };
  readonly declaration: string;
  /** The digest of the exact supplied main source: the statement origin's `sourceSha256`. */
  readonly sourceSha256: string;
  /** `--citations`, as read. */
  readonly citations?: SuppliedCitations;
  /** Those citations bound to the frozen type's premises: known once the local check has read it. */
  readonly scope?: ClaimScope;
};

/** A supplied proof that cannot be checked as it is: what to fix, said before anything is started or spent. */
export class SuppliedProofStop extends Error {
  readonly lines: readonly string[];
  constructor(lines: readonly string[]) {
    super(lines.join('\n'));
    this.lines = lines;
  }
}

const nothing = 'Nothing was started or recorded, and nothing was spent.';

/** A value typed into a shell as one word. */
export function shellWord(value: string): string {
  return /^[A-Za-z0-9_./+-]+$/u.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

/** A file's bytes, or null past the source limit: at most one byte past it is read, however the file changes. */
async function boundedRead(handle: fs.FileHandle): Promise<Buffer | null> {
  const buffer = Buffer.alloc(maxVerificationSourceBytes + 1);
  let length = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
    if (!bytesRead || (length += bytesRead) === buffer.length) break;
  }
  return length > maxVerificationSourceBytes ? null : Buffer.from(buffer.subarray(0, length));
}

/** An earlier converted copy, when it is this account's own private regular file (never followed through a link). */
async function existingCopy(copy: string): Promise<Buffer | null> {
  const handle = await fs
    .open(copy, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    .catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) return null;
    return await boundedRead(handle);
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

async function readSupplied(file: string): Promise<Buffer> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    if (!(await handle.stat()).isFile()) throw new SuppliedProofStop([`${file} is not a file. ${nothing}`]);
    const bytes = await boundedRead(handle);
    if (!bytes) throw new SuppliedProofStop([`${file} is larger than a Lean source ColdHarvest checks. ${nothing}`]);
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new SuppliedProofStop([`${file} is not UTF-8 text. ${nothing}`]);
    }
    return bytes;
  } catch (error) {
    if (error instanceof SuppliedProofStop) throw error;
    throw new SuppliedProofStop([`${file} could not be read (${(error as NodeJS.ErrnoException).code}). ${nothing}`]);
  } finally {
    await handle?.close();
  }
}

/**
 * The main declaration a supplied main file names last: its last top-level `theorem` (or `lemma`) that is not private,
 * with the namespaces open around it. Null when there is none, or the source cannot be read safely.
 */
export function lastTopLevelTheorem(source: string): string | null {
  const code = codeOf(source);
  if (code === null) return null;
  const scopes: (string | null)[] = [];
  let last: string | null = null;
  // Commands are found in the code (comments and literals blanked, offsets kept) at the start of a line, after any
  // indentation; a name is read from the source after any whitespace and comments (blanked in the code), a line break
  // included, since a «quoted» name is blanked in the code too.
  const nameAt = (at: number) => {
    let start = at;
    const limit = Math.min(source.length, at + 4096);
    while (start < limit && source[start] !== '«' && (/\s/u.test(source[start]!) || code[start] !== source[start]))
      start++;
    return (
      /^((?:«[^»\n]+»|[^\s:({[«]+)+)/u
        .exec(source.slice(start, start + 4096))?.[1]
        // A universe suffix (`t.{u}`) is not part of the name.
        ?.replace(/\.$/u, '')
        .replace(/«|»/gu, '') ?? null
    );
  };
  // A command may follow `open … in` or `set_option … in` prefixes on its line. Each prefix ends at its first ` in `,
  // so a line of many prefixes is read once, never in every way of splitting it.
  const command =
    /^[ \t]*(?:(?:open|set_option)[ \t](?:(?![ \t]in[ \t])[^\n])*[ \t]in[ \t]+)*(?:@\[[^\]]*\]\s*)*((?:(?:public|private|protected|noncomputable|nonrec|partial|unsafe)\s+)*)(namespace|section|mutual|end|theorem|lemma)(?=\s|$)/gmu;
  // #179: commands are matched where a quoted name's text is filled in, so an ` in ` or a keyword within one starts
  // nothing. A quoted name's text is kept in the code (its «» blanked); a comment's or a literal's is not, so a span
  // whose text is not all kept is left as it is. One forward pass: a « with no » on its line ends nothing on it.
  const units = code.split('');
  for (let at = source.indexOf('«'); at !== -1; ) {
    let end = at + 1;
    while (end < source.length && source[end] !== '»' && source[end] !== '\n') end++;
    if (
      source[end] === '»' &&
      source.slice(at + 1, end).trim() &&
      code.slice(at + 1, end) === source.slice(at + 1, end)
    )
      for (let i = at + 1; i < end; i++) units[i] = '_';
    at = end < source.length ? source.indexOf('«', end + 1) : -1;
  }
  const scan = units.join('');
  for (const match of scan.matchAll(command)) {
    const at = match.index + match[0].length;
    const keyword = match[2];
    if (keyword === 'namespace') scopes.push(nameAt(at));
    else if (keyword === 'section' || keyword === 'mutual') scopes.push(null);
    else if (keyword === 'end') scopes.pop();
    else {
      const named = nameAt(at);
      // A private theorem is found by another name than the one written, and is never the main theorem.
      if (!named || /\bprivate\b/u.test(match[1]!)) continue;
      const prefix = scopes.filter((scope): scope is string => scope !== null).join('.');
      last = named.startsWith('_root_.') ? named.slice('_root_.'.length) : prefix ? prefix + '.' + named : named;
    }
  }
  return last;
}

/**
 * Reads the two supplied files and names the main declaration. A file in the legacy header form (no `module`) is not
 * checked: a converted copy is written beside the inputs, in `module-form/`, for the person to review and supply
 * instead; nothing is converted silently.
 */
export async function readSuppliedProof(
  proof: SuppliedProof,
  /** The privacy check every verification input passes: run before anything is written, a converted copy included. */
  checkPublic: (text: string) => void = () => {}
): Promise<SuppliedSources> {
  const mainBytes = await readSupplied(proof.main);
  const verificationBytes = await readSupplied(proof.verification);
  const citationsText = proof.citations ? (await readSupplied(proof.citations)).toString('utf8') : null;
  for (const bytes of [mainBytes, verificationBytes]) checkPublic(bytes.toString('utf8'));
  let citations: SuppliedCitations | null = null;
  if (citationsText !== null) {
    checkPublic(citationsText);
    try {
      citations = parseSuppliedCitations(citationsText);
    } catch (error) {
      if (!(error instanceof SuppliedCitationsError)) throw error;
      throw citationsStop(path.basename(proof.citations!) + ' ' + error.message, true);
    }
  }
  const relativePath = path.basename(proof.main);
  checkPublic(relativePath);
  try {
    verificationModuleName(relativePath);
  } catch {
    throw new SuppliedProofStop([
      `The main file's name must be a Lean module name (letters, digits and underscores, then .lean): ${relativePath} is not. Rename it, and its import in Verification.lean. ${nothing}`,
    ]);
  }
  // #179 (CH-55329): the final check's source audit, on both files as given, before anything is prepared: the check
  // itself still audits the exact files it freezes.
  const refused = [
    { name: relativePath, bytes: mainBytes },
    { name: path.basename(proof.verification), bytes: verificationBytes },
  ].flatMap(({ name, bytes }) => {
    try {
      const audit = auditVerificationSource(bytes, false);
      return audit.forbidden ? ['  ' + forbiddenSourceCause(name, audit)] : [];
    } catch {
      return ['  ' + name + ': Lean source syntax could not be safely audited.'];
    }
  });
  if (refused.length)
    throw new SuppliedProofStop([
      `The supplied ${refused.length > 1 ? 'files use' : 'proof uses'} Lean source the check refuses. Change it and run this again. ${nothing}`,
      ...refused,
    ]);
  const converted = [
    { file: proof.main, bytes: mainBytes },
    { file: proof.verification, bytes: verificationBytes },
  ].map(({ file, bytes }) => {
    const text = bytes.toString('utf8');
    const moduleForm = proofMainSource(text, true);
    return { file, moduleForm: moduleForm === text ? null : moduleForm };
  });
  if (converted.some(({ moduleForm }) => moduleForm !== null)) {
    const folder = path.join(path.dirname(proof.main), 'module-form');
    try {
      await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new SuppliedProofStop([
        `A converted copy of the legacy header could not be written to ${folder} (${(error as NodeJS.ErrnoException).code}). Copy the files to a folder you can write to and run this again. ${nothing}`,
      ]);
    }
    // Never written through a link, nor into another account's folder.
    const info = await fs.lstat(folder);
    if (!info.isDirectory() || info.uid !== process.getuid?.())
      throw new SuppliedProofStop([`${folder} is not a folder of yours. Move it away and run this again. ${nothing}`]);
    const supplied: string[] = [];
    for (const { file, moduleForm } of converted) {
      if (moduleForm === null) {
        supplied.push(file);
        continue;
      }
      const copy = path.join(folder, path.basename(file));
      try {
        await fs.writeFile(copy, moduleForm, { flag: 'wx', mode: 0o600 });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST')
          throw new SuppliedProofStop([
            `A converted copy of the legacy header could not be written to ${copy} (${code}). Copy the files to a folder you can write to and run this again. ${nothing}`,
          ]);
        if ((await existingCopy(copy))?.toString('utf8') !== moduleForm)
          throw new SuppliedProofStop([
            `${path.basename(file)} has a legacy Lean header (no \`module\`), and ${copy} already holds something else (or is not a private file of yours). Move it away and run this again. ${nothing}`,
          ]);
      }
      supplied.push(copy);
    }
    throw new SuppliedProofStop([
      `The pinned Mathlib is built as Lean modules, so a supplied file must start with \`module\` and \`public import\` lines. ${converted
        .filter(({ moduleForm }) => moduleForm !== null)
        .map(({ file }) => path.basename(file))
        .join(
          ' and '
        )} ${converted.filter(({ moduleForm }) => moduleForm !== null).length > 1 ? 'have' : 'has'} the legacy header, so a converted copy was written to ${folder} (its definitions are kept public with \`@[expose] public section\`). ${nothing}`,
      'Review the converted copy, then supply it:',
      `  --proof ${shellWord(supplied[0]!)} --proof ${shellWord(supplied[1]!)}${proof.declaration ? ' --declaration ' + shellWord(proof.declaration) : ''}${proof.citations ? ' --citations ' + shellWord(proof.citations) : ''}`,
    ]);
  }
  const declaration = proof.declaration ?? lastTopLevelTheorem(mainBytes.toString('utf8'));
  if (!declaration)
    throw new SuppliedProofStop([
      `${relativePath} has no top-level theorem to check. Put the main theorem last, or name it with --declaration. ${nothing}`,
    ]);
  return {
    main: { relativePath, bytes: mainBytes },
    verification: { relativePath: 'Verification.lean', bytes: verificationBytes },
    declaration,
    sourceSha256: verificationSha256(mainBytes),
    ...(citations && { citations }),
  };
}

/** Why the citations given with a supplied proof cannot be used, and (`form`) what the file must look like. */
const citationsStop = (cause: string, form = false) =>
  new SuppliedProofStop([
    `The citations cannot be used: ${cause}. ${nothing}`,
    ...(form ? ['  ' + citationsForm] : []),
  ]);

/** #192 W8c: a supplied statement whose type a terminal cannot show verbatim cannot be shown for review. */
export function suppliedDisplayStop(declaration: string, elaboratedType: string): SuppliedProofStop | null {
  return terminalShowsVerbatim(elaboratedType)
    ? null
    : new SuppliedProofStop([
        `The type of ${declaration} contains characters a terminal cannot show verbatim, so it cannot be shown for review. Restate it without them (or name another theorem with --declaration). ${nothing}`,
      ]);
}

/** A Lean message at a source position, as Lean (`F.lean:1:2: error: …`) or Lake (`error: F.lean:1:2: …`) prints it. */
const positioned = (kind: 'error' | 'warning') =>
  new RegExp(`^(?:${kind}:\\s+\\S+?\\.lean:\\d+:\\d+:|\\S+?\\.lean:\\d+:\\d+:\\s+${kind}\\b)`, 'u');
/** A line that starts another entry of a build's output: a message, or one of Lake's progress and summary lines. */
const entry =
  /^(?:(?:error|warning|info|trace|note):|\S+?\.lean:\d+:\d+:|[✖⚠✔ℹ] \[|Build completed|Some required|- \S+$)/u;
const maxContinuation = 24;

/**
 * The Lean diagnostics of a failed command, for the person to fix (#179, CH-55329): the first error at a source position
 * (or, when there is none, the first warning, which a `--wfail` build fails on) with the lines that continue it (a goal,
 * an expected type), then the other `error:` lines; at most a dozen entries besides the continuation.
 */
export function leanErrors(runs: readonly (VerificationCommandRun | null | undefined)[]): string[] {
  const lines = runs
    .flatMap((run) => (run ? (run.stdout + '\n' + run.stderr).split('\n') : []))
    .map((line) => line.replace(/\p{Cc}/gu, ' ').trimEnd());
  const shown = (line: string) => '  ' + line.slice(0, 300);
  // A build without --wfail can warn before the error that failed it.
  const at = (kind: 'error' | 'warning') => lines.findIndex((line) => positioned(kind).test(line.trim()));
  const firstError = at('error');
  const first = firstError >= 0 ? firstError : at('warning');
  const kept: string[] = [];
  // The first message and every line read as its continuation.
  let consumed = first;
  if (first >= 0) {
    kept.push(shown(lines[first]!.trim()));
    const continuation: string[] = [];
    for (const line of lines.slice(first + 1)) {
      if (entry.test(line.trim()) || continuation.length === maxContinuation) break;
      continuation.push('  ' + shown(line));
    }
    consumed = first + continuation.length;
    while (continuation.length && !continuation.at(-1)!.trim()) continuation.pop();
    kept.push(...continuation);
  }
  const others = lines
    .filter((line, index) => (first < 0 || index < first || index > consumed) && /\berror\b/iu.test(line))
    .map((line) => shown(line.trim()));
  const unique = [...new Set(others)].filter((line) => line !== kept[0]);
  return [...kept, ...unique.slice(0, 12 - (first >= 0 ? 1 : 0))];
}

/** The pinned versions a supplied file must build with. */
function pins(toolchain: VerificationToolchain) {
  return `It must build with the pinned Lean ${toolchain.evidence.lean} and Mathlib ${toolchain.evidence.mathlib}.`;
}

/**
 * The local check of a supplied proof, before anything is started, recorded or spent: the main file alone is frozen
 * (its declaration must be a theorem Lean can read), then both files are checked as the final check does (a clean
 * `--wfail` build, the allowed axioms and no `sorry`, the restatement, the witness when the theorem has hypotheses,
 * Verification.lean importing the main module, kernel replay). Any failure stops with what to fix.
 */
export async function suppliedPreflight(
  sources: SuppliedSources,
  options: { root: string; toolchain: VerificationToolchain; signal: AbortSignal }
): Promise<{
  frozen: FrozenVerificationType;
  source: Buffer;
  typeRepresentation: string;
  /** #179 (CH-55329): the pinned library's predicates the type uses, for the blind back-translation. */
  libraryDefinitions: readonly { name: string; source: string }[];
  /** `--citations`: the published theorems the statement assumes, bound to its premises. */
  scope?: ClaimScope;
  checked: VerificationLocalResult;
}> {
  const { root, toolchain, signal } = options;
  // A stable recovery directory: on macOS an earlier check's job is reconciled there, and a scratch whose job has no
  // confirmed stop is kept for it.
  const recovery = path.join(root, 'supplied-preflight');
  await privateDirectory(recovery, true);
  const scratch = await fs.realpath(await fs.mkdtemp(path.join(recovery, 'attempt-')));
  const macBinding = { unconfirmed: false };
  const lean = { scratchRoot: scratch, macRecoveryRoot: recovery, macBinding, toolchain, signal };
  const unfinished = (cause: string) =>
    new SuppliedProofStop([
      `Lean did not finish checking the supplied proof: ${cause} Run the same command again. ${nothing}`,
    ]);
  try {
    const staged = await stageVerificationStatement(scratch, [], {
      relativePath: sources.main.relativePath,
      bytes: sources.main.bytes,
      declaration: sources.declaration,
    });
    if (staged.relativePath !== sources.main.relativePath)
      throw new SuppliedProofStop([
        `${sources.main.relativePath} is a name the Lean project reserves. Rename the main file, and its import in Verification.lean. ${nothing}`,
      ]);
    let read: {
      frozen: FrozenVerificationType;
      source: Buffer;
      typeRepresentation: string;
      libraryDefinitions: readonly { name: string; source: string }[];
    };
    try {
      read = await withVerificationDraft(
        { ...lean, leanPath: staged.staging, suppliedSource: true },
        sources.declaration,
        staged.relativePath,
        undefined,
        (freeze) => freeze('preferred')
      );
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof VerificationDraftError)) throw error;
      // A timeout or memory stop says nothing about the files, as in the two-file check below.
      if (
        error.retryable ||
        macBinding.unconfirmed ||
        error.commands.some((run) => !run.outputLimited && run.outcome !== 'exited')
      )
        throw unfinished(error.message);
      throw new SuppliedProofStop([
        `${sources.main.relativePath} could not be checked: ${error.message} ${pins(toolchain)} The main theorem is ${sources.declaration} (name another with --declaration). ${nothing}`,
        ...leanErrors(error.commands),
      ]);
    }
    // #192 W8c: its statement is shown for review verbatim, so one a terminal cannot show stops here, before the check
    // starts (a check started with it would only pause, recorded).
    const unshown = suppliedDisplayStop(sources.declaration, read.frozen.elaboratedType);
    if (unshown) throw unshown;
    let scope: ClaimScope | undefined;
    if (sources.citations)
      try {
        scope = suppliedScope(sources.citations, read.typeRepresentation, sources.declaration);
      } catch (error) {
        if (!(error instanceof SuppliedCitationsError)) throw error;
        throw citationsStop('the file ' + error.message);
      }
    const project = path.join(scratch, 'check');
    await fs.mkdir(project);
    await writeVerificationSource(project, sources.main.relativePath, sources.main.bytes);
    await writeVerificationSource(project, sources.verification.relativePath, sources.verification.bytes);
    const checked = await checkVerificationProject(
      {
        ...lean,
        leanPath: project,
        recordProofExport: true,
        approvedTypeRepresentation: read.typeRepresentation,
        citedBinders: scope?.hypotheses.map((item) => item.binders),
      },
      read.frozen
    );
    signal.throwIfAborted();
    // A check Lean did not finish (a timeout, memory, a job with no confirmed stop) says nothing about the files.
    if (checked.status === 'incomplete' || checked.retryable)
      throw unfinished(checked.cause ?? 'the check did not complete.');
    if (checked.status !== 'passed')
      throw new SuppliedProofStop([
        `The supplied proof does not pass the Lean check: ${checked.cause ?? 'the check did not complete.'} ${pins(toolchain)} Verification.lean must import ${verificationModuleName(sources.main.relativePath)}, restate ${sources.declaration} using only Lean and Mathlib definitions, and, when it has hypotheses, prove a witness that they can all hold. ${nothing}`,
        // The restatement is chosen by type: Lean must find it definitionally equal to the main theorem's, with every
        // definition unfolded. A structure (or other inductive type) is not a definition, so a theorem quantifying
        // over one the main file defines has no such restatement, and no witness without it either.
        ...(checked.cause === restatementRefusal
          ? [
              `Lean must find the restatement's type definitionally equal to the type of ${sources.declaration} once every definition is unfolded. A structure or inductive type defined in the main file does not unfold, so a main theorem stated over one cannot be restated: state it over Lean and Mathlib types (for example with the structure's fields as hypotheses), or define that type as an abbreviation of them.`,
            ]
          : []),
        ...(checked.cause?.startsWith(missingWitness) ? witnessAdvice(sources.declaration, scope) : []),
        ...(checked.cause?.includes('A cited premise depends on a binder outside its group')
          ? [
              'State a cited premise for every value (∀ …), as its source does, or have its entry also name each parameter it is about.',
            ]
          : []),
        ...leanErrors([checked.checker.build, checked.checker.kernelReplay]),
      ]);
    return { ...read, ...(scope && { scope }), checked };
  } finally {
    // The recovery folder itself stays: another check of this account may be using it.
    if (!macBinding.unconfirmed) await fs.rm(scratch, { recursive: true, force: true });
  }
}

/** What the witness must be once Lean has not found it: under citations its form changes, and without them they exist. */
function witnessAdvice(declaration: string, scope: ClaimScope | undefined) {
  if (!scope)
    return [
      `When a hypothesis of ${declaration} is a published theorem that has no Lean proof, give --citations FILE.json naming where each one comes from. The result then says that it rests on them.`,
      '  ' + citationsForm,
    ];
  const groups = scope.hypotheses.map(({ binders }) => binders.join(', ')).join('; ');
  return [
    `With --citations, the witness assumes that each cited theorem holds: its type is one implication for each entry of the file, in order, then the nested existential over every parameter. The premise of an entry is the nested existential over that entry’s parameters alone (here, by position: ${groups}). For ∀ (h : P), Q with h cited, the witness is (∃ _h : P, True) → ∃ _h : P, True, proved by id.`,
  ];
}

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const suppliedMarker = z.strictObject({
  relativePath: z.string().min(1),
  declaration: z.string().min(1),
  sourceSha256: sha256,
  byteLength: z.number().int().nonnegative(),
  verificationSha256: sha256,
  verificationByteLength: z.number().int().nonnegative(),
  citations: z.string().optional(),
  scope: verifyClaimScopeSchema.optional(),
});
const markerName = 'supplied.json';
const mainName = 'supplied-main.lean';
const verificationName = 'supplied-verification.lean';

/**
 * Saved before the check starts (before its `start.json`), so a resumed check is always this supplied proof: never one
 * whose statement a model drafts.
 */
export async function retainSuppliedProof(directory: string, sources: SuppliedSources) {
  await publishImmutable(directory, mainName, sources.main.bytes);
  await publishImmutable(directory, verificationName, sources.verification.bytes);
  await retainVerificationJson(directory, markerName, {
    relativePath: sources.main.relativePath,
    declaration: sources.declaration,
    sourceSha256: sources.sourceSha256,
    byteLength: sources.main.bytes.length,
    verificationSha256: verificationSha256(sources.verification.bytes),
    verificationByteLength: sources.verification.bytes.length,
    ...(sources.citations && { citations: JSON.stringify(sources.citations), scope: sources.scope }),
  });
}

/** The supplied proof a saved check was started with, or null for a check of a drafted statement. */
export async function savedSuppliedProof(directory: string): Promise<SuppliedSources | null> {
  const marker = await readVerificationJson(directory, markerName, suppliedMarker);
  if (!marker) return null;
  if (!marker.citations !== !marker.scope) throw new VerificationDraftError('The saved supplied proof changed.');
  const read = async (name: string, byteLength: number, digest: string) => {
    await settlePublishedFile(directory, name);
    const bytes = await readPrivateBytes(directory, name, byteLength);
    if (bytes.length !== byteLength || verificationSha256(bytes) !== digest)
      throw new VerificationDraftError('The saved supplied proof changed.');
    return bytes;
  };
  return {
    main: { relativePath: marker.relativePath, bytes: await read(mainName, marker.byteLength, marker.sourceSha256) },
    verification: {
      relativePath: 'Verification.lean',
      bytes: await read(verificationName, marker.verificationByteLength, marker.verificationSha256),
    },
    declaration: marker.declaration,
    sourceSha256: marker.sourceSha256,
    ...(marker.citations && { citations: parseSuppliedCitations(marker.citations) }),
    ...(marker.scope && { scope: marker.scope }),
  };
}

/** Whether a saved check is of exactly this supplied proof. */
export async function sameSuppliedProof(directory: string, sources: SuppliedSources): Promise<boolean> {
  const saved = await savedSuppliedProof(directory).catch(() => null);
  return (
    !!saved &&
    saved.main.relativePath === sources.main.relativePath &&
    saved.declaration === sources.declaration &&
    saved.main.bytes.equals(sources.main.bytes) &&
    saved.verification.bytes.equals(sources.verification.bytes) &&
    JSON.stringify(saved.citations) === JSON.stringify(sources.citations)
  );
}
