import {
  samePrivateDirectory,
  removeVerificationScratch,
  lockMacVerification,
  type MacVerificationBinding,
} from './verification-macos.ts';
import { verifiedKernelLog } from './verification-export.ts';
import { publicationExportRoots } from './publish/proof-export.ts';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalTransportJson,
  verificationTypeDigest,
  verifyAllowedAxioms,
  verifyCheckerEvidenceSchema,
  verifyDeclarationSchema,
} from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { leanWarnings, refusedStatementWarnings, type LeanWarning } from './verification-main-file.ts';
import { sanitizeTerminalText } from '../text.ts';
import { definitionDrift, driftCause, driftHead } from './verification-drift.ts';
import {
  verificationCompiledSuffixes,
  verificationPinFiles,
  verificationToolchainFile,
  type VerificationLeanPin,
} from './verification-pins.ts';
import {
  runVerificationSandbox,
  verificationAuditOutput,
  verificationAuditDiagnostics,
  verificationCommandLog,
  verificationCommandRetryable,
  verificationCommandStop,
  type VerificationCommandRun,
  type VerificationAuditFormat,
  replayRecord,
  verificationReplayTimeoutMs,
  verificationRunCopy,
  buildLimitCause,
  verificationProofBuildTimeoutMs,
} from './verification-runner.ts';
import {
  auditVerificationSource,
  captureVerificationSources,
  diagnosticDeclaration,
  forbiddenSourceCause,
  sameVerificationSources,
  verificationModuleName,
  verificationSha256,
  VerificationSourceTreeError,
  type VerificationSource,
} from './verification-snapshot.ts';
import {
  hashVerificationTree,
  matchesLegacyLinuxCompiledTree,
  type VerificationToolchain,
} from './verification-toolchain.ts';

export const instanceElisionSchema = z
  .strictObject({
    checked: z.int().positive(),
    elided: z.int().positive(),
    imports: z.array(z.string().min(1).max(512)).min(1).max(16_384),
  })
  .refine(({ checked, elided, imports }) => checked >= elided && new Set(imports).size === imports.length);

export type FrozenVerificationType = {
  declaration: string;
  relativePath: string;
  elaboratedType: string;
  typeSha256: string;
  typeRepresentationSha256: string;
  typeRepresentationFormat?: 'expr-table-v1' | undefined;
  typeRenderingFormat?: 'qualified-v1' | 'qualified-canonical-v1' | undefined;
  instanceElision?: z.infer<typeof instanceElisionSchema> | undefined;
  libraryModule?: string | undefined;
};

type VerificationDisplayFormat = VerificationAuditFormat | 'preferred';

export function verificationAuditFormat(frozen?: FrozenVerificationType): VerificationDisplayFormat {
  if (!frozen) return 'preferred';
  if (frozen.typeRenderingFormat === 'qualified-canonical-v1') return 'elided';
  if (frozen.typeRenderingFormat === 'qualified-v1') return 'qualified';
  return frozen.typeRepresentationFormat === 'expr-table-v1' ? 'compact' : 'legacy';
}

export class VerificationDraftError extends Error {
  readonly commands: VerificationCommandRun[];
  readonly retryable: boolean;
  constructor(message: string, commands: VerificationCommandRun[] = [], retryable = false) {
    super(message);
    this.commands = commands;
    this.retryable = retryable;
  }
}

/**
 * CH-125753: the statement's draft build passed (it allows warnings), but Lean warned in the statement's own file
 * where the final `--wfail` proof build refuses it. `warnings` are those, positioned in the built file. The message
 * names no compiler text.
 */
export class VerificationWarningsError extends VerificationDraftError {
  readonly warnings: readonly LeanWarning[];
  constructor(warnings: readonly LeanWarning[], commands: VerificationCommandRun[]) {
    const first = warnings[0]!;
    super(
      'Lean reported ' +
        (warnings.length === 1 ? 'a warning' : warnings.length + ' warnings') +
        ' in the statement file (the first at ' +
        first.file +
        ':' +
        first.line +
        '), and the final proof build refuses every warning.',
      commands
    );
    this.warnings = warnings;
  }
}

/**
 * #179 (B2): Lean could not finish the generated restatement check. The audit exited (an interrupt, a timeout or a
 * memory stop is a command outcome, retried as such), so the same draft stops the same way on every run: the check
 * ends with Lean's reason instead of being tried again without limit.
 */
export class VerificationRestatementUnchecked extends VerificationDraftError {}

export function uncheckedRestatement(stop: string | undefined, commands: VerificationCommandRun[]) {
  const reason = stop?.replace(/\p{Cc}+/gu, ' ').trim();
  return new VerificationRestatementUnchecked(
    'Lean could not finish checking the generated restatement type' +
      (reason ? ' (' + reason + ')' : '') +
      '. Draft the statement with simpler definitions.',
    commands
  );
}

// Raised only when a draft that elaborated cannot be presented for approval: the trusted audit driver's
// explicit complete-display limit, or a main expression table over its size limit.
export class VerificationDisplayLimitError extends VerificationDraftError {}
class UnsettledVerificationJob extends VerificationDraftError {
  constructor() {
    super('The previous macOS Lean job has no confirmed stop. Retry after it has ended.', [], true);
  }
}
const typeRepresentationLimit = 512 * 1024;

type LocalEvidence = Omit<
  z.infer<typeof verifyCheckerEvidenceSchema>,
  'build' | 'kernelReplay' | 'nativeDecideAxioms'
> & {
  build: VerificationCommandRun | null;
  kernelReplay: VerificationCommandRun | null;
  nativeDecideAxioms: string[];
};

export type VerificationCheckedFile = {
  relativePath: string;
  bytes: Buffer;
  sha256: string;
};

export type VerificationLocalResult = {
  status: 'passed' | 'failed' | 'incomplete';
  cause: string | null;
  checker: LocalEvidence;
  toolchain: VerificationToolchain['evidence'];
  files: VerificationCheckedFile[];
  compiledSha256?: string;
  proofExportSha256?: string;
  proofExportFailure?: VerificationCommandRun;
  declarationAudit?: ReturnType<typeof verificationAuditDiagnostics> & { completed: boolean };
  reusedCompiled?: true;
  compiledMismatch?: true;
  retryable?: true;
};

/**
 * #179 W8o: a saved verdict that stopped on this machine's checker limits rather than on its proof: Lean could not
 * start a thread, the build ran out of memory, or it ran out of the shorter time builds had before. Its saved files
 * may be checked again.
 */
export function stoppedOnCheckerLimits(checked: VerificationLocalResult): boolean {
  const build = checked.checker.build;
  if (checked.status === 'passed' || checked.retryable || !build) return false;
  if (buildLimitCause(build) !== null) return true;
  const elapsed = checked.checker.elapsedMs;
  return build.outcome === 'timeout' && typeof elapsed === 'number' && elapsed < verificationProofBuildTimeoutMs;
}

type CheckOptions = {
  leanPath: string;
  scratchRoot: string;
  toolchain: VerificationToolchain;
  signal: AbortSignal;
  statementCheckDeadline?: { deadline: AbortSignal; closed: AbortSignal };
  limitPublicationResources?: boolean;
  recordProofExport?: boolean;
  signatureTimeoutMs?: number;
  macBinding?: MacVerificationBinding;
  macRecoveryRoot?: string;
  publicationReceipt?: { checker: LocalEvidence; onMismatch: () => Promise<void> } & (
    | { compiledSha256: string }
    | { proofExportSha256: string; matches: (compiledSha256: string) => Promise<boolean> }
  );
  citedBinders?: number[][] | undefined;
  /** V3: the approved expression table, so a changed definition is named in the cause. Unused unless it hashes to the frozen digest. */
  approvedTypeRepresentation?: string | undefined;
  /** V3: the client-derived module-form table (`ReferenceTables`), accepted exactly like the frozen one. */
  moduleTypeRepresentation?: string | undefined;
  onProgress?: (phase: 'build' | 'declaration audit' | 'kernel replay') => Promise<void>;
  /**
   * #192 W8b: a formalization the person supplied is frozen under the final check's source audit (its own instances
   * allowed, `sorry` refused), not the drafted statement's.
   */
  suppliedSource?: boolean;
  /** Before paying for a review or a proof of a generated statement. */
  checkDraftRestatement?: boolean;
  /**
   * CH-125753: refuse the warnings in the statement's own file that a final `--wfail` build would refuse (the draft
   * build allows them): every one but the main theorem's placeholder (`draft`), or, for a statement a formalizer did
   * not write or one already approved, those outside the tactic proofs a proof round may still change (`approved`).
   */
  statementWarnings?: 'draft' | 'approved';
};

const draftRestatement = z.strictObject({
  main: z.string().min(1).nullable(),
  witness: z.string().min(1).nullable(),
});

function restatementObstruction({ main, witness }: z.infer<typeof draftRestatement>) {
  const blocked = main ?? witness;
  if (!blocked) return undefined;
  const name = diagnosticDeclaration(blocked) ? ' ' + blocked : '';
  const target = main ? (witness ? 'restatement and joint witness' : 'restatement') : 'joint witness';
  return (
    'The Mathlib-level ' +
    target +
    ' would require a project inductive' +
    name +
    ' that cannot unfold. Redraft with Lean or Mathlib types and transparent predicates (def … : Prop := …) stating the same laws. Logical equivalence alone does not give definitional equality.'
  );
}

export const auditReport = z.strictObject({
  separateRestatementSignature: z.boolean().optional(),
  restatementSignature: z
    .string()
    .min(1)
    .max(256 * 1024)
    .nullish(),
  exportRoots: z.array(z.string().min(1).max(8192)).max(256).optional(),
  declarations: z
    .array(
      z
        .strictObject({
          declaration: verifyDeclarationSchema,
          // Non-main declaration evidence is bounded by the overall audit output limit.
          elaboratedType: z
            .string()
            .min(1)
            .max(8 * 1024 * 1024),
          typeRepresentation: z.string().min(1).max(typeRepresentationLimit).nullable(),
          instanceElision: instanceElisionSchema.optional(),
          draftRestatement: draftRestatement.optional(),
          draftRestatementStop: z.string().min(1).max(2000).optional(),
          axioms: z.array(verifyDeclarationSchema).max(128),
          role: z.enum(['main', 'restatement', 'witness', 'helper']),
          // #179 (CH-55329): a freeze's library predicates, for the blind back-translation.
          libraryDefinitions: z
            .array(
              z.strictObject({
                name: z.string().min(1).max(500),
                source: z
                  .string()
                  .min(1)
                  .max(32 * 1024),
              })
            )
            .max(16)
            .optional(),
        })
        .refine(({ role, elaboratedType }) => role !== 'main' || elaboratedType.length <= 64 * 1024)
    )
    .min(1)
    .max(256),
  nativeSites: z
    .array(
      z.strictObject({
        name: verifyDeclarationSchema,
        modul: z.string().min(1),
        line: z.int().positive(),
        column: z.int().nonnegative(),
        endLine: z.int().positive(),
        endColumn: z.int().nonnegative(),
      })
    )
    .max(256),
  modules: z.array(z.string()).max(256),
  hasRestatement: z.boolean(),
  rejectedWitness: z
    .strictObject({
      declaration: verifyDeclarationSchema,
      projectConstants: z.array(z.string().min(1)).min(1),
    })
    .nullish(),
  witnessRequired: z.boolean(),
  witnessed: z.boolean(),
});

export function verificationProjectFiles(
  sources: readonly Pick<VerificationSource, 'module'>[],
  pin?: VerificationLeanPin
) {
  // Lake's buildable modules come from the exact source paths, never a supplied Lake configuration.
  const globs = JSON.stringify(sources.map(({ module }) => module));
  const lakefile = Buffer.concat([verificationPinFiles['lakefile.toml'], Buffer.from('globs = ' + globs + '\n')]);
  return {
    ...verificationPinFiles,
    'lakefile.toml': lakefile,
    'TOOLCHAIN.json': verificationToolchainFile(verificationSha256(lakefile), pin),
  };
}

/**
 * Only the staged modules' own compiled files may exist in the project build. Code that runs during
 * the build could otherwise plant an olean under a trusted module name such as `Std.*` or shadow a
 * Mathlib module, and the audit trusts Lean and Mathlib constants by module name.
 */
/**
 * Whether a Lean source opens with the `module` keyword (after whitespace and comments): only such a module-system
 * file is compiled into split `.olean.server` and `.olean.private` parts.
 */
export function leanModuleHeader(bytes: Uint8Array) {
  const text = Buffer.from(bytes).toString('utf8');
  let at = 0;
  for (;;) {
    while (at < text.length && /\s/u.test(text[at]!)) at++;
    if (text.startsWith('--', at)) {
      const end = text.indexOf('\n', at);
      if (end === -1) return false;
      at = end + 1;
    } else if (text.startsWith('/-', at)) {
      let depth = 0;
      do {
        if (text.startsWith('/-', at)) {
          depth++;
          at += 2;
        } else if (text.startsWith('-/', at)) {
          depth--;
          at += 2;
        } else if (at >= text.length) return false;
        else at++;
      } while (depth > 0);
    } else return /^module(?![\p{L}\p{N}_'!?.])/u.test(text.slice(at));
  }
}

export async function onlyStagedModulesCompiled(
  directory: string,
  sources: readonly Pick<VerificationSource, 'relativePath' | 'bytes'>[]
) {
  if ((await fs.realpath(directory).catch(() => null)) !== directory) return false;
  const allowed = new Set<string>();
  const directories = new Set<string>();
  for (const { relativePath, bytes } of sources) {
    const stem = relativePath.slice(0, -'.lean'.length);
    // V2: the kernel replay reads every part it finds and checks the last one, while the audit reads the main
    // `.olean`. A file outside the module system has no other part, so any other is refused.
    const split = leanModuleHeader(bytes);
    for (const suffix of verificationCompiledSuffixes) {
      if (!split && suffix !== '.olean' && suffix.startsWith('.olean')) continue;
      allowed.add(stem + suffix);
      allowed.add(stem + suffix + '.hash');
    }
    for (let parent = path.posix.dirname(stem); parent !== '.'; parent = path.posix.dirname(parent))
      directories.add(parent);
  }
  const walk = async (relative: string): Promise<boolean> => {
    for (const entry of await fs.readdir(path.join(directory, relative), { withFileTypes: true })) {
      const name = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) {
        if (!directories.has(name) || !(await walk(name))) return false;
      } else if (!entry.isFile() || !allowed.has(name)) return false;
    }
    return true;
  };
  return walk('').catch(() => false);
}

const declarationAuditMarker = '\nDeclaration types and transitive axioms:\n';

export function readVerificationAuditLog(log: Buffer) {
  const marker = log.lastIndexOf(declarationAuditMarker);
  if (marker === -1) return null;
  const command = log.subarray(marker + declarationAuditMarker.length).toString('utf8');
  const start = command.indexOf('\nstdout:\n');
  const end = command.indexOf('\nstderr:\n', start + '\nstdout:\n'.length);
  if (start === -1 || end <= start) return null;
  try {
    return auditReport.parse(JSON.parse(command.slice(start + '\nstdout:\n'.length, end)));
  } catch {
    return null;
  }
}

const signatureMarker = '\nOptional restatement signature receipt:\n';
const signatureOutputSchema = z.strictObject({
  declaration: verifyDeclarationSchema,
  signature: z
    .string()
    .min(1)
    .max(256 * 1024)
    .nullable(),
});
const signatureReceiptSchema = z.strictObject({
  output: signatureOutputSchema.nullable(),
  outcome: z.string(),
  exitCode: z.number().int().nullable(),
});

export function readVerificationRestatement(log: Buffer) {
  const audit = readVerificationAuditLog(log);
  const declaration = audit?.declarations.find(({ role }) => role === 'restatement');
  if (!declaration || !audit) return null;
  let signature = audit.restatementSignature;
  if (audit.separateRestatementSignature) {
    const marker = log.lastIndexOf(signatureMarker);
    if (marker < 0) return null;
    try {
      const receipt = signatureReceiptSchema.parse(
        JSON.parse(log.subarray(marker + signatureMarker.length).toString('utf8'))
      );
      if (
        receipt.outcome !== 'exited' ||
        receipt.exitCode !== 0 ||
        receipt.output?.declaration !== declaration.declaration
      )
        return null;
      signature = receipt.output.signature;
    } catch {
      return null;
    }
  }
  return signature
    ? {
        declaration: declaration.declaration,
        elaboratedType: declaration.elaboratedType,
        signature,
        nameChecked: audit.separateRestatementSignature === true,
      }
    : null;
}

function fileEvidence(relativePath: string, bytes: Buffer): VerificationCheckedFile {
  return { relativePath, bytes, sha256: verificationSha256(bytes) };
}

function emptyChecker(declaration: string): LocalEvidence {
  return {
    build: null,
    kernelReplay: null,
    warnings: null,
    sourceAudit: 'unavailable',
    nonvacuity: 'unestablished',
    mainTypeSha256: null,
    declarations: [],
    unproven: [declaration],
    usesNativeDecide: false,
    nativeDecideAxioms: [],
  };
}

export function rejectedVerificationSourceInventory(
  declaration: string,
  cause: string,
  toolchain: VerificationToolchain['evidence']
): VerificationLocalResult {
  return {
    status: 'failed',
    cause,
    toolchain,
    files: [],
    checker: { ...emptyChecker(declaration), sourceAudit: 'forbidden', elapsedMs: null },
  };
}

async function prepareSources(options: CheckOptions, relativePath: string, draft: boolean) {
  const module = verificationModuleName(relativePath);
  const sources = await captureVerificationSources(options.leanPath);
  const code = new Map<string, string>();
  for (const source of sources) {
    let audit: ReturnType<typeof auditVerificationSource>;
    try {
      audit = auditVerificationSource(source.bytes, draft);
    } catch {
      return { sources, module, code, cause: 'Lean source syntax could not be safely audited.' };
    }
    if (audit.forbidden) {
      return {
        sources,
        module,
        code,
        cause: forbiddenSourceCause(source.relativePath, audit),
      };
    }
    code.set(source.module, audit.code);
  }
  return { sources, module, code, cause: null };
}

async function withVerificationProject<T>(
  options: CheckOptions & { instanceImports?: readonly string[] | undefined },
  sources: readonly VerificationSource[],
  work: (
    project: string,
    driver: string,
    exact: () => Promise<boolean>,
    files: VerificationCheckedFile[],
    toolchain: VerificationToolchain['evidence']
  ) => Promise<T>
): Promise<T> {
  let release: (() => Promise<void>) | undefined;
  if (process.platform === 'darwin' && options.macBinding) {
    const recoveryDirectory = await fs.realpath(options.macRecoveryRoot ?? options.scratchRoot);
    const locked = await lockMacVerification(recoveryDirectory);
    if (!locked) throw new UnsettledVerificationJob();
    release = locked;
    options.macBinding.recoveryDirectory = recoveryDirectory;
  }
  let root: string | undefined;
  let identity: { dev: number; ino: number } | undefined;
  try {
    root = await fs.realpath(await fs.mkdtemp(path.join(options.scratchRoot, 'lean-check-')));
    identity = await fs.lstat(root);
    if (process.platform === 'darwin' && options.macBinding)
      options.macBinding.verificationScratch = { path: root, dev: identity.dev, ino: identity.ino };
    const project = path.join(root, 'project');
    const driver = path.join(root, 'audit.lean');
    const config = verificationProjectFiles(sources, options.toolchain.pin);
    const importContext = options.instanceImports && Buffer.from(canonicalTransportJson(options.instanceImports));
    const importContextPath = path.join(project, 'INSTANCE-CONTEXT.json');
    await fs.mkdir(path.join(project, '.lake', 'packages'), { recursive: true, mode: 0o700 });
    const driverBytes = await fs.readFile(new URL('./verification-audit.lean', import.meta.url));
    await fs.writeFile(driver, driverBytes, { mode: 0o600, flag: 'wx' });
    for (const [name, bytes] of Object.entries(config))
      await fs.writeFile(path.join(project, name), bytes, { mode: 0o600, flag: 'wx' });
    if (importContext) await fs.writeFile(importContextPath, importContext, { mode: 0o600, flag: 'wx' });
    for (const source of sources) {
      const file = path.join(project, source.relativePath);
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await fs.writeFile(file, source.bytes, { mode: 0o600, flag: 'wx' });
    }
    const files = [
      ...sources.map(({ relativePath, bytes }) => fileEvidence(relativePath, bytes)),
      ...Object.entries(config).map(([name, bytes]) => fileEvidence(name, bytes)),
      fileEvidence('evidence/checker.lean', driverBytes),
      ...(importContext ? [fileEvidence('INSTANCE-CONTEXT.json', importContext)] : []),
    ];
    const exact = async () => {
      try {
        if (!sameVerificationSources(sources, await captureVerificationSources(project))) return false;
        if (!sameVerificationSources(sources, await captureVerificationSources(options.leanPath))) return false;
        for (const [name, bytes] of Object.entries(config))
          if (!(await fs.readFile(path.join(project, name))).equals(bytes)) return false;
        if (importContext && !(await fs.readFile(importContextPath)).equals(importContext)) return false;
        return (await fs.readFile(driver)).equals(driverBytes);
      } catch {
        return false;
      }
    };
    return await work(project, driver, exact, files, {
      ...options.toolchain.evidence,
      toolchainSha256: verificationSha256(config['TOOLCHAIN.json']),
    });
  } finally {
    try {
      if (root && identity && !options.macBinding?.unconfirmed && (await samePrivateDirectory(root, identity)))
        await removeVerificationScratch(root);
    } finally {
      await release?.();
    }
  }
}

type Inspection = {
  run: VerificationCommandRun;
  report: z.infer<typeof auditReport> | null;
  cause?: string;
  displayLimited?: boolean;
  displayRuns?: VerificationCommandRun[];
};

const exactTableLimit = 'The exact Lean type representation exceeds its size limit';

const citedBinderIssue =
  /A cited (?:theorem has no binder positions|binder position is outside the theorem or occurs twice|premise depends on a binder outside its group)/u;
// These predecessor audits also emitted the independently validated restatement signature.
// They also require the archived instance display context when instances were elided.
// 6e618604 preceded #140's quoting of scoped core tokens; its proof checks are unchanged.
// 07006fde (0.1.0 to 0.1.4) compared restatement and witness types with smart unfolding on (CH-55532). It accepted
// only what the current driver accepts, so its passes stand.
export const restatementSmartUnfoldingAuditDriver = '07006fde458bc15307131b7c37b1f802213641b695efbaf324f09452695059e5';
export const priorInstanceContextAuditDrivers = [
  'f1ce0a09fea2098e5b0d74f7cdc995d1406484e9f8bd5b27411a6228034cdb0a',
  '6e61860496d5f166a0546fc321aab3f1f0ce0300d794eac09167b500cdd9e5d8',
  restatementSmartUnfoldingAuditDriver,
  // CH-125565 adds a generated-draft preflight and #179 (CH-55329) a draft's library predicates. The passing proof
  // audit is unchanged, and its predecessor bound the instance display context as the current driver does.
  'a75fffcd1eca78a38d81f60b011460288b59c34959da58538e3921ceac0f91ea',
];
export const previousSignatureAuditDrivers = [
  ...priorInstanceContextAuditDrivers,
  '0d1ee19ef1a342cc8d6640736bddcf4cbfad7cac3b601e1be0c0fd9d91d05f4d',
  'a083af1e2cf10cce8b9fbdcd83be2dad1d547e4c85fc762cc3e37066cbdc9ec1',
];

function statementDeadlineExpired(options: CheckOptions) {
  return !!options.statementCheckDeadline?.deadline.aborted && !options.statementCheckDeadline.closed.aborted;
}

function displayInterrupted(options: CheckOptions) {
  return !!options.macBinding?.unconfirmed || (options.signal.aborted && !statementDeadlineExpired(options));
}

function canTryElision(full: Inspection) {
  return (
    full.displayLimited &&
    full.cause?.startsWith('The complete Lean type cannot be displayed within the statement limit') &&
    !/\((grouped binder types|unconfirmed binder type)\)/u.test(full.cause)
  );
}

/** Preserve the qualified refusal if optional elision cannot establish a readable type. */
export function preferredDisplayInspection(
  full: Inspection,
  concise: Inspection,
  interrupted: boolean,
  deadlineExpired = false
): Inspection {
  const result =
    interrupted ||
    (verificationCommandRetryable(concise.run) && !(deadlineExpired && concise.run.outcome === 'interrupted')) ||
    concise.report ||
    concise.cause === exactTableLimit + '.' ||
    (concise.cause && citedBinderIssue.test(concise.cause))
      ? concise
      : full;
  return { ...result, displayRuns: [full.run, concise.run] };
}

async function inspect(
  options: CheckOptions,
  project: string,
  driver: string,
  module: string,
  declaration: string,
  draft: boolean,
  sources: readonly VerificationSource[],
  libraryModule: string | undefined,
  format: VerificationDisplayFormat,
  historicalLayout = false,
  displayOnly = false,
  qualifiedRefusal?: Inspection
): Promise<Inspection> {
  if (format === 'preferred') {
    const read = (mode: VerificationAuditFormat) =>
      inspect(
        options,
        project,
        driver,
        module,
        declaration,
        draft,
        sources,
        libraryModule,
        mode,
        historicalLayout,
        displayOnly
      );
    const full = qualifiedRefusal ?? (await read('qualified'));
    if (!canTryElision(full)) return full;
    const concise = await read('elided');
    return preferredDisplayInspection(full, concise, displayInterrupted(options), statementDeadlineExpired(options));
  }
  const run = await runVerificationSandbox(
    project,
    driver,
    options.toolchain,
    {
      kind: 'inspect',
      ...(options.citedBinders?.length && { citedBinders: options.citedBinders }),
      historicalLayout,
      displayOnly,
      generatedDraft: draft && !displayOnly && !!options.checkDraftRestatement,
      module,
      declaration,
      draft,
      format,
      modules: sources.map((source) => source.module),
      ...(libraryModule ? { libraryModule } : {}),
    },
    options.signal,
    undefined,
    options.limitPublicationResources,
    options.macBinding
  );
  const displayLimit =
    /The complete Lean type cannot be displayed within the statement limit(?: \(grouped binder types\)| \(unconfirmed binder type\)| \(printer omitted part of the type\)| \(printer recursion\)| \(no canonical instance arguments to elide\)| \(unknown argument position\)| \(instance inspection limit\)| \(elided display still exceeds the limit\)| \(elided display did not reconstruct the original type\)| \(\d{1,12} UTF-16 code units, limit 65536\))?/u;
  const displayCause = run.outcome === 'exited' && run.exitCode !== 0 ? displayLimit.exec(run.stderr)?.[0] : undefined;
  if (displayCause) return { run, report: null, displayLimited: true, cause: displayCause + '.' };
  // The draft elaborated and only its expression table is over the limit. The driver says so before its report cap.
  if (run.outcome === 'exited' && run.exitCode !== 0 && run.stderr.includes(exactTableLimit))
    return { run, report: null, displayLimited: true, cause: exactTableLimit + '.' };
  const citedCause =
    run.outcome === 'exited' && run.exitCode !== 0 ? citedBinderIssue.exec(run.stderr)?.[0] : undefined;
  if (citedCause) return { run, report: null, cause: citedCause + '.' };
  if (run.outputLimited || run.stderr.includes('Lean declaration evidence exceeds the 8 MiB audit limit'))
    return { run, report: null, cause: 'Lean declaration evidence exceeds the 8 MiB audit limit.' };
  if (run.exitCode !== 0) return { run, report: null };
  try {
    const report = auditReport.parse(JSON.parse(verificationAuditOutput(run)));
    // The audit's structured declaration data is evidence. Only diagnostics
    // are redacted, and malformed stdout never reaches this branch.
    return { run: { ...run, stdout: verificationAuditOutput(run) }, report };
  } catch {
    return { run, report: null };
  }
}

type FrozenObservation = {
  frozen: FrozenVerificationType;
  source: Buffer;
  typeRepresentation: string;
  restatementIssue?: string | undefined;
  /**
   * #179 (CH-55329): the pinned library's predicates the type uses, as the audit read them. Beside the frozen type, not
   * in it: a saved checkpoint's frozen type is compared whole, and every run that uses them freezes again.
   */
  libraryDefinitions: readonly { name: string; source: string }[];
};
type ReadFrozenType = (format: VerificationDisplayFormat, historicalLayout?: boolean) => Promise<FrozenObservation>;
// The complete qualified display alone. Comparing displays must not depend on the expression-table limit.
type ReadCompleteDisplay = (historicalLayout?: boolean) => Promise<string>;

export function freezeVerificationType(
  options: CheckOptions,
  declaration: string,
  relativePath: string,
  libraryModule?: string,
  format: VerificationDisplayFormat = 'preferred'
) {
  return withVerificationDraft(options, declaration, relativePath, libraryModule, (read) => read(format));
}

export async function withVerificationDraft<T>(
  options: CheckOptions,
  declaration: string,
  relativePath: string,
  libraryModule: string | undefined,
  readSnapshot: (read: ReadFrozenType, display: ReadCompleteDisplay) => Promise<T>
): Promise<T> {
  options = { ...options, macBinding: options.macBinding ?? { unconfirmed: false } };
  verifyDeclarationSchema.parse(declaration);
  const { sources, module, cause } = await prepareSources(options, relativePath, !options.suppliedSource);
  if (cause) throw new VerificationDraftError(cause);
  const source = sources.find((file) => file.module === module);
  if (!source) throw new VerificationDraftError('The main Lean file is missing.');
  return withVerificationProject(options, sources, async (project, driver, exact) => {
    await options.onProgress?.('build');
    const build = await runVerificationSandbox(
      project,
      driver,
      options.toolchain,
      { kind: 'build', draft: true, ...(options.suppliedSource && { supplied: true as const }) },
      options.signal,
      undefined,
      undefined,
      options.macBinding
    );
    if (build.outcome !== 'exited')
      throw new VerificationDraftError(
        verificationCommandStop('Lean statement build', build),
        [build],
        verificationCommandRetryable(build)
      );
    if (build.exitCode !== 0)
      throw new VerificationDraftError('The proposed Lean statement did not elaborate.', [build]);
    if (!(await onlyStagedModulesCompiled(path.join(project, '.lake', 'build', 'lib', 'lean'), sources)))
      throw new VerificationDraftError(
        'The Lean build produced compiled files for modules outside the staged project.',
        [build]
      );
    // CH-125753: these exact bytes are what is reviewed and frozen, and every proof round starts from them.
    if (options.statementWarnings) {
      const refused = refusedStatementWarnings(
        source.bytes.toString('utf8'),
        source.relativePath,
        declaration,
        leanWarnings(build.stdout + '\n' + build.stderr),
        options.statementWarnings === 'approved'
      );
      if (refused.length) throw new VerificationWarningsError(refused, [build]);
    }
    const qualifiedRefusals = new Map<boolean, Inspection>();
    const observe = async (format: VerificationDisplayFormat, historicalLayout: boolean, displayOnly: boolean) => {
      const inspection = await inspect(
        options,
        project,
        driver,
        module,
        declaration,
        true,
        sources,
        libraryModule,
        format,
        historicalLayout,
        displayOnly,
        format === 'preferred' ? qualifiedRefusals.get(historicalLayout) : undefined
      );
      const { report, run, cause: auditCause, displayLimited, displayRuns } = inspection;
      const commands = [build, ...(displayRuns ?? [run])];
      if (displayLimited && auditCause) {
        if (displayInterrupted(options))
          throw new VerificationDraftError('The Lean statement inspection did not complete.', commands, true);
        if (!(await exact()))
          throw new VerificationDraftError('The Lean source changed while freezing its statement.', commands, true);
        if (format === 'qualified' && displayOnly) qualifiedRefusals.set(historicalLayout, inspection);
        throw new VerificationDisplayLimitError(auditCause, commands);
      }
      if (auditCause) throw new VerificationDraftError(auditCause, commands, verificationCommandRetryable(run));
      if (run.outcome !== 'exited')
        throw new VerificationDraftError(
          verificationCommandStop('Lean statement inspection', run),
          commands,
          verificationCommandRetryable(run)
        );
      const main = report?.declarations.find(({ role }) => role === 'main');
      if (!main || (!displayOnly && !main.typeRepresentation))
        throw new VerificationDraftError('The exact Lean theorem could not be read.', commands);
      if (!(await exact()))
        throw new VerificationDraftError('The Lean source changed while freezing its statement.', [], true);
      if (!displayOnly && options.checkDraftRestatement && !main.draftRestatement)
        throw uncheckedRestatement(main.draftRestatementStop, commands);
      return main;
    };
    const read: ReadFrozenType = async (format, historicalLayout = false) => {
      const main = await observe(format, historicalLayout, false);
      // `observe` refuses a missing representation unless only the display was requested.
      const typeRepresentation = main.typeRepresentation!;
      return {
        frozen: {
          declaration,
          relativePath,
          elaboratedType: main.elaboratedType,
          typeSha256: await verificationTypeDigest(main.elaboratedType),
          typeRepresentationSha256: verificationSha256(typeRepresentation),
          ...(format !== 'legacy' ? { typeRepresentationFormat: 'expr-table-v1' as const } : {}),
          ...(main.instanceElision
            ? { typeRenderingFormat: 'qualified-canonical-v1' as const, instanceElision: main.instanceElision }
            : format === 'qualified' || format === 'preferred'
              ? { typeRenderingFormat: 'qualified-v1' as const }
              : {}),
          ...(libraryModule ? { libraryModule } : {}),
        },
        source: source.bytes,
        typeRepresentation,
        ...(main.draftRestatement && { restatementIssue: restatementObstruction(main.draftRestatement) }),
        libraryDefinitions: main.libraryDefinitions ?? [],
      };
    };
    return readSnapshot(
      read,
      async (historicalLayout = false) => (await observe('qualified', historicalLayout, true)).elaboratedType
    );
  });
}

/**
 * V3 (CH-119): the tables a checked main table is compared with. `approved` is the approved table itself, used only
 * when it hashes to the frozen digest. `moduleForm` is the table the client derived by elaborating the approved
 * statement after its own module-form conversion (`proofMainSource`), the one every proof round starts from.
 */
export type ReferenceTables = { approved?: string | undefined; moduleForm?: string | undefined };

/** V3: whether a checked main table binds the approved theorem: exactly the frozen table, or exactly the derived one. */
export function bindsApprovedTable(
  frozen: Pick<FrozenVerificationType, 'typeRepresentationSha256'>,
  moduleForm: string | undefined,
  actual: string
): boolean {
  const digest = verificationSha256(actual);
  return digest === frozen.typeRepresentationSha256 || (!!moduleForm && digest === verificationSha256(moduleForm));
}

/**
 * V3 (CH-119): the cause for a checked table that differs from its reference, naming each declaration whose type or
 * value differs with its expected and actual digests. The reference is the module-form table when there is one, else
 * the approved table. Null without a usable reference or a difference.
 */
export function verificationDriftCause(
  tables: ReferenceTables,
  frozen: Pick<FrozenVerificationType, 'declaration' | 'typeRepresentationSha256'>,
  actual: string
): string | null {
  const reference =
    tables.moduleForm ??
    (tables.approved && verificationSha256(tables.approved) === frozen.typeRepresentationSha256
      ? tables.approved
      : undefined);
  if (!reference) return null;
  const drift = definitionDrift(reference, actual, frozen.declaration);
  return drift?.length ? driftCause(drift) : null;
}

/** V3: the main table in a round's retained build log, if it has one. */
export const retainedMainTable = (checked: VerificationLocalResult) =>
  retainedMain(checked)?.typeRepresentation ?? null;

/** The audit's main declaration in a round's retained build log, if it has one with a table. */
function retainedMain(checked: VerificationLocalResult) {
  const log = checked.files.find(({ relativePath }) => relativePath === 'evidence/build.log');
  const main = log && readVerificationAuditLog(log.bytes)?.declarations.find(({ role }) => role === 'main');
  return main?.typeRepresentation ? { ...main, typeRepresentation: main.typeRepresentation } : null;
}

export const restatementRefusal = 'The Mathlib-level restatement is missing or has a different theorem type.';
// A witness refused for using project definitions had already matched its type, so the current audit refuses it too.
const witnessRefusal = /^The Lean hypotheses have no checked joint witness\./u;

/**
 * CH-55532: a round whose main theorem matched the frozen type, refused by the 0.1.0–0.1.4 audit for its restatement or
 * joint witness. That audit compared them with smart unfolding on, which never unfolds a project's structural recursion
 * at a variable, so the refusal may be wrong; it cannot say. The saved project is checked again, in full, under the
 * corrected comparison; nothing is sent to a provider, and a genuinely different restatement is refused again.
 */
export function refusedByEarlierTypeMatch(
  checked: VerificationLocalResult,
  frozen: Pick<FrozenVerificationType, 'typeSha256'>
): boolean {
  if (checked.status !== 'failed' || checked.checker.mainTypeSha256 !== frozen.typeSha256) return false;
  if (checked.cause !== restatementRefusal && !witnessRefusal.test(checked.cause ?? '')) return false;
  const driver = checked.files.find(({ relativePath }) => relativePath === 'evidence/checker.lean')?.sha256;
  return driver === restatementSmartUnfoldingAuditDriver;
}

/**
 * V3: a saved round the table check refused before V3 whose table is exactly the module-form table: the same printed
 * type and instance elision, the frozen table differing. Its saved files are checked again in full, with no new
 * proof work.
 */
export function refusedOnlyForModuleForm(
  checked: VerificationLocalResult,
  moduleForm: string | undefined,
  frozen: Pick<FrozenVerificationType, 'typeRepresentationSha256' | 'typeSha256' | 'instanceElision'>
): boolean {
  if (!moduleForm || checked.status !== 'failed' || !checked.cause?.startsWith(driftHead)) return false;
  if (checked.checker.mainTypeSha256 !== frozen.typeSha256) return false;
  const main = retainedMain(checked);
  return (
    !!main &&
    canonicalTransportJson(main.instanceElision ?? null) === canonicalTransportJson(frozen.instanceElision ?? null) &&
    verificationSha256(main.typeRepresentation) !== frozen.typeRepresentationSha256 &&
    verificationSha256(main.typeRepresentation) === verificationSha256(moduleForm)
  );
}

/**
 * V3: a saved round refused with the unnamed table cause, named from its own retained audit log. Rounds checked
 * before V3 kept only the sentence; their build log still holds the table the checker read.
 */
export function withNamedDrift(
  checked: VerificationLocalResult,
  tables: ReferenceTables,
  frozen: Pick<FrozenVerificationType, 'declaration' | 'typeRepresentationSha256'>
): VerificationLocalResult {
  if (checked.status !== 'failed' || checked.cause !== driftHead) return checked;
  const main = retainedMain(checked);
  const cause = main && verificationDriftCause(tables, frozen, main.typeRepresentation);
  return cause ? { ...checked, cause } : checked;
}

export function verifiedNativeAxioms(report: z.infer<typeof auditReport>, sources: Map<string, string>): string[] {
  const supportedName = /^.+\._native\.native_decide\.ax_[0-9]+_[0-9]+$/u;
  const verified: string[] = [];
  for (const [module, sites] of Map.groupBy(report.nativeSites, (site) => site.modul)) {
    const lines = sources.get(module)?.split('\n');
    if (!lines) continue;
    for (const site of sites) {
      if (
        supportedName.test(site.name) &&
        site.line === site.endLine &&
        lines[site.line - 1]?.slice(site.column, site.endColumn) === 'native_decide'
      ) {
        verified.push(site.name);
      }
    }
  }
  return verified.sort();
}

/** Resolve private kernel names using the same reader as the shipped replay, without rerunning the proof. */
async function exportCheckedTree(
  project: string,
  options: CheckOptions,
  frozen: FrozenVerificationType,
  sources: readonly VerificationSource[],
  declarations: LocalEvidence['declarations']
): Promise<string | null> {
  const helper = path.join(path.dirname(project), 'export-root.lean');
  await fs.writeFile(helper, publicationExportRoots, { mode: 0o600, flag: 'wx' });
  const helpers = declarations.filter((entry) => entry.role !== 'main').map((entry) => entry.declaration);
  const names = await runVerificationSandbox(
    project,
    helper,
    options.toolchain,
    {
      kind: 'exportRoots',
      module: frozen.libraryModule ?? verificationModuleName(frozen.relativePath),
      declaration: frozen.declaration,
      modules: sources.map(({ module }) => module),
      helpers,
    },
    options.signal,
    undefined,
    options.limitPublicationResources,
    options.macBinding
  );
  if (names.outcome !== 'exited' || names.exitCode !== 0 || names.outputLimited || names.stderr.trim()) return null;
  const parsed = z.array(z.string().min(1).max(8192)).safeParse(JSON.parse(verificationAuditOutput(names)));
  if (
    !parsed.success ||
    parsed.data.length !== declarations.length ||
    new Set(parsed.data).size !== declarations.length ||
    parsed.data.some((name) => name.startsWith('--') || name.includes('\0'))
  )
    return null;
  let next = 1;
  const roots = declarations.map(({ role }) => parsed.data[role === 'main' ? 0 : next++]!);
  const output = await runVerificationSandbox(
    project,
    null,
    options.toolchain,
    { kind: 'export', declarations: roots },
    options.signal,
    undefined,
    options.limitPublicationResources,
    options.macBinding
  );
  return output.outcome === 'exited' && output.exitCode === 0 && !output.outputLimited && !output.stderr.trim()
    ? (/^([a-f0-9]{64})  -\n$/u.exec(output.stdout)?.[1] ?? null)
    : null;
}

export async function checkVerificationProject(
  options: CheckOptions,
  frozen: FrozenVerificationType
): Promise<VerificationLocalResult> {
  options = { ...options, macBinding: options.macBinding ?? { unconfirmed: false } };
  const checker = emptyChecker(frozen.declaration);
  const result: VerificationLocalResult = {
    checker,
    toolchain: options.toolchain.evidence,
    files: [],
    status: 'incomplete',
    cause: null,
  };
  const fail = (cause: string, status: 'failed' | 'incomplete' = 'failed'): VerificationLocalResult => ({
    ...result,
    cause,
    status,
  });
  const retry = (cause: string): VerificationLocalResult => ({ ...fail(cause, 'incomplete'), retryable: true });
  let prepared: Awaited<ReturnType<typeof prepareSources>>;
  try {
    prepared = await prepareSources(options, frozen.relativePath, false);
  } catch (error) {
    if (!(error instanceof VerificationSourceTreeError))
      return retry('The Lean project source tree could not be read consistently.');
    checker.sourceAudit = 'forbidden';
    return fail('The Lean project source tree contains an invalid path, link or file.');
  }
  const { sources, module, cause, code } = prepared;
  if (!sources.some((source) => source.module === module))
    return fail('The approved Lean file is missing.', 'incomplete');
  const runOptions = { ...options, instanceImports: frozen.instanceElision?.imports };
  const checked = withVerificationProject(runOptions, sources, async (project, driver, exact, files, toolchain) => {
    result.files = files;
    result.toolchain = toolchain;
    if (cause) {
      checker.sourceAudit = 'forbidden';
      return fail(cause);
    }
    checker.sourceAudit = 'clean';
    if (!sources.some((source) => source.module === 'Verification'))
      return fail('Verification.lean is missing.', 'incomplete');
    // Publication retains the compiled library from this quota-bound build for every subsequent read-only phase.
    const build = await runVerificationSandbox(
      project,
      driver,
      options.toolchain,
      options.limitPublicationResources
        ? {
            kind: 'readerBuild',
            verificationSettings: !!options.publicationReceipt && 'compiledSha256' in options.publicationReceipt,
          }
        : { kind: 'build', draft: false },
      options.signal,
      undefined,
      options.limitPublicationResources,
      options.macBinding
    );
    checker.build = build;
    const buildLog = fileEvidence('evidence/build.log', verificationCommandLog(build));
    result.files.push(buildLog);
    const warnings = build.stdout.concat('\n', build.stderr).match(/(?:^|\n)\s*warning:/giu)?.length ?? 0;
    checker.warnings = build.outcome === 'exited' ? warnings : null;
    if (build.outputLimited) return fail('Lean build output exceeded the evidence bound.');
    if (verificationCommandRetryable(build)) return retry(verificationCommandStop('Lean build', build));
    const limitCause = buildLimitCause(build);
    if (limitCause) return fail(limitCause, 'incomplete');
    if (build.outcome !== 'exited') return fail('Lean build ' + build.outcome + '.', 'incomplete');
    if (build.exitCode !== 0 || warnings) return fail(warnings ? 'Lean build emitted warnings.' : 'Lean build failed.');
    if (!(await exact())) return fail('The Lean source snapshot changed during verification.');
    // native_decide runs project code during the writable build, so these files are not assumed
    // to be faithful compiler output. They are frozen here, and the kernel replay re-checks
    // every declaration in them. Native axioms are confirmed separately by the kernel in the audit.
    // The build's only inputs are the staged sources and the read-only pinned toolchain, so whatever
    // the build wrote, including a replaced module, is reproducible from the recorded evidence, and
    // a pass still requires a kernel-checked proof of the approved type with allowed axioms.
    const compiledDirectory = path.join(project, '.lake', 'build', 'lib', 'lean');
    const compiledInventoryError = 'The Lean build produced compiled files for modules outside the staged project.';
    if (!(await onlyStagedModulesCompiled(compiledDirectory, sources))) return fail(compiledInventoryError);
    const compiledDigest = () => hashVerificationTree(compiledDirectory, options.signal).catch(() => null);
    const compiled = await compiledDigest();
    if (!compiled) return retry('The compiled Lean artifact snapshot is unavailable.');
    const sameCompiled = async () => {
      if (options.macBinding?.unconfirmed) return retry('Lean verification job shutdown could not be confirmed.');
      if (options.signal.aborted) return retry('Lean verification interrupted.');
      if (!(await onlyStagedModulesCompiled(compiledDirectory, sources))) return fail(compiledInventoryError);
      const current = await compiledDigest();
      if (options.signal.aborted) return retry('Lean verification interrupted.');
      if (!current) return retry('The compiled Lean artifact snapshot is unavailable.');
      return current === compiled ? null : fail('The compiled Lean artifact snapshot changed.');
    };
    if (options.publicationReceipt && options.limitPublicationResources) {
      const receipt = options.publicationReceipt;
      // Only historical verification receipts allow permission normalization. A publication retry
      // must match the exact Linux reader build and export, even for a Mac-origin proof.
      const legacy = 'compiledSha256' in receipt;
      const matches = legacy
        ? compiled === receipt.compiledSha256 ||
          (options.toolchain.pin?.platform === 'linux' &&
            (await matchesLegacyLinuxCompiledTree(compiledDirectory, receipt.compiledSha256, options.signal).catch(
              () => false
            )))
        : options.toolchain.pin?.platform === 'linux' && (await receipt.matches(compiled));
      options.signal.throwIfAborted();
      if (matches) {
        const fingerprint = await exportCheckedTree(
          project,
          options,
          frozen,
          sources,
          receipt.checker.declarations
        ).catch((error: unknown) => {
          options.signal.throwIfAborted();
          if (legacy) throw error;
          // The full declaration audit identifies export roots independently of the retry helper.
          return null;
        });
        const changed = await sameCompiled();
        if (changed) return changed;
        if (!(await exact())) return fail('The Lean sources changed while exporting the checked tree.');
        if (!fingerprint || (!legacy && receipt.proofExportSha256 !== fingerprint)) {
          if (legacy) return fail('The pinned exporter could not fingerprint the previously checked tree.');
          return {
            ...result,
            compiledMismatch: true as const,
            cause: 'The rebuilt proof export could not be matched to the publication check.',
          };
        }
        return {
          ...result,
          status: 'passed' as const,
          checker: receipt.checker,
          compiledSha256: compiled,
          proofExportSha256: fingerprint,
          reusedCompiled: true as const,
        };
      }
      if (legacy)
        return {
          ...result,
          compiledMismatch: true as const,
          cause: 'The rebuilt tree differs from the passing receipt.',
        };
      // The first publication or a different build needs a normal full check on this same tree.
    }
    await options.onProgress?.('declaration audit');
    const {
      report,
      run,
      cause: auditCause,
    } = await inspect(
      options,
      project,
      driver,
      module,
      frozen.declaration,
      false,
      sources,
      frozen.libraryModule,
      verificationAuditFormat(frozen)
    );
    if (options.limitPublicationResources)
      result.declarationAudit = { ...verificationAuditDiagnostics(run), completed: report !== null };
    const auditLogIndex = result.files.indexOf(buildLog);
    result.files[auditLogIndex] = fileEvidence(
      buildLog.relativePath,
      Buffer.concat([
        buildLog.bytes,
        Buffer.from('\nCompiled artifact tree SHA-256 ' + compiled + '\n'),
        Buffer.from(declarationAuditMarker),
        result.declarationAudit ? Buffer.from(result.declarationAudit.log) : verificationCommandLog(run),
      ])
    );
    if (!report && verificationCommandRetryable(run))
      return retry(verificationCommandStop('Lean declaration audit', run));
    if (!report) {
      const limits = result.declarationAudit?.limits ?? [];
      const exhausted = limits.some((limit) => limit !== 'output') || result.declarationAudit?.outcome === 'oom';
      return fail(
        auditCause ?? 'Lean declaration audit did not complete.',
        run.outputLimited || (run.outcome === 'exited' && !exhausted) ? 'failed' : 'incomplete'
      );
    }
    const main = report.declarations.find(({ role }) => role === 'main');
    if (!main?.typeRepresentation) return fail('The approved Lean theorem is missing.');
    // Checked before any observation is recorded: the contract requires distinct names in evidence.
    const reported = report.declarations.map(({ role, declaration }) =>
      role === 'main' ? frozen.declaration : declaration
    );
    if (new Set(reported).size !== reported.length)
      return fail('A Verification.lean declaration has the same name as the approved theorem.');
    checker.mainTypeSha256 = await verificationTypeDigest(main.elaboratedType);
    checker.nativeDecideAxioms = verifiedNativeAxioms(report, code);
    checker.usesNativeDecide = checker.nativeDecideAxioms.length > 0;
    checker.declarations = await Promise.all(
      report.declarations.map(async (declaration) => ({
        declaration: declaration.role === 'main' ? frozen.declaration : declaration.declaration,
        typeSha256: await verificationTypeDigest(declaration.elaboratedType),
        axioms: declaration.axioms,
        role: declaration.role,
      }))
    );
    const tableBinds = bindsApprovedTable(frozen, options.moduleTypeRepresentation, main.typeRepresentation);
    if (
      checker.mainTypeSha256 !== frozen.typeSha256 ||
      !tableBinds ||
      canonicalTransportJson(main.instanceElision ?? null) !== canonicalTransportJson(frozen.instanceElision ?? null)
    )
      // V3: the declarations are named only when the table is what differs.
      return fail(
        (!tableBinds &&
          verificationDriftCause(
            { approved: options.approvedTypeRepresentation, moduleForm: options.moduleTypeRepresentation },
            frozen,
            main.typeRepresentation
          )) ||
          driftHead
      );
    const allowed = new Set([...verifyAllowedAxioms, ...checker.nativeDecideAxioms]);
    if (checker.declarations.some(({ axioms }) => axioms.some((axiom) => !allowed.has(axiom))))
      return fail('A Lean declaration depends on an axiom outside the verified allowlist.');
    if (!report.hasRestatement) return fail(restatementRefusal);
    if (report.witnessRequired && !report.witnessed) {
      const requirement =
        'State the joint-witness type using only Lean/Mathlib definitions, like the restatement. Unfold project definitions in that type.';
      const rejected = report.rejectedWitness;
      if (rejected) {
        // The audit log retains the full list. Leave room in the 2,000-character receipt for the instruction.
        const names = sanitizeTerminalText(rejected.projectConstants.join(', '), { maxLength: 600 });
        return fail(
          sanitizeTerminalText(rejected.declaration) +
            ' has the expected joint-witness type after unfolding, but its type uses project definitions (' +
            names +
            '). ' +
            requirement
        );
      }
      return fail(
        'The Lean hypotheses have no checked joint witness. In Verification.lean, use one nested existential for each leading parameter and hypothesis in order, ending in True. ' +
          requirement +
          (options.citedBinders?.length ? ' Prefix the witness with the reviewed citation premises in order.' : '')
      );
    }
    checker.nonvacuity = options.citedBinders?.length
      ? 'conditional_witness'
      : report.witnessRequired
        ? 'witnessed'
        : 'unconditional';
    if (!sources.every(({ module }) => report.modules.includes(module)))
      return fail('Verification.lean must import every checked project module.');
    const beforeReplay = await sameCompiled();
    if (beforeReplay) return beforeReplay;
    await options.onProgress?.('kernel replay');
    // V2 (CH-119): one module per checker process. Given several, leanchecker replays them in parallel, each over
    // its own import of the dependency build: CH-119's 15 modules passed 14 GiB that way.
    const modules = sources.map(({ module }) => module).sort();
    let replay: VerificationCommandRun | undefined;
    let stdout = '';
    let stderr = '';
    const replayDeadline = performance.now() + verificationReplayTimeoutMs;
    for (const module of modules) {
      replay = await runVerificationSandbox(
        project,
        driver,
        options.toolchain,
        { kind: 'replay', modules: [module], timeoutMs: Math.max(1, Math.floor(replayDeadline - performance.now())) },
        options.signal,
        undefined,
        options.limitPublicationResources,
        options.macBinding
      );
      stdout += replay.stdout;
      stderr += replay.stderr;
      if (replay.outcome !== 'exited' || replay.exitCode !== 0 || replay.outputLimited || options.signal.aborted) break;
    }
    if (!replay) return fail('No project module to replay.');
    // A stopped replay keeps the command that stopped; a complete one records every module it checked.
    const complete = replay.outcome === 'exited' && replay.exitCode === 0 && !replay.outputLimited;
    replay = verificationRunCopy(
      { ...replay, ...(complete && { args: replayRecord(modules) }), stdout, stderr },
      replay
    );
    checker.kernelReplay = replay;
    const kernelLog = fileEvidence('evidence/kernel-check.log', verificationCommandLog(replay));
    result.files.push(kernelLog);
    if (replay.outputLimited) return fail('Lean kernel replay output exceeded the evidence bound.');
    if (verificationCommandRetryable(replay)) return retry(verificationCommandStop('Lean kernel replay', replay));
    // V2: a replay stopped for memory is a limit of this machine, said as such.
    if (replay.outcome === 'oom')
      return fail(
        'The Lean kernel replay ran out of memory on this machine. This is a local resource limit, not a proof, provider or spend problem.',
        'incomplete'
      );
    if (replay.outcome !== 'exited') return fail('Lean kernel replay ' + replay.outcome + '.', 'incomplete');
    if (!(await exact())) return fail('The Lean source snapshot changed during verification.');
    if (options.signal.aborted) return retry('Lean verification interrupted.');
    if (replay.exitCode !== 0) return fail('Lean kernel replay failed.');
    if (options.limitPublicationResources) {
      const roots = report.exportRoots;
      if (!roots || roots.length !== report.declarations.length || new Set(roots).size !== roots.length)
        return fail('The private audit did not identify every kernel declaration.');
      if (roots.some((name) => name.startsWith('--') || name.includes('\0')))
        return fail('A kernel declaration cannot be passed to the pinned proof exporter.');
      const exported = await runVerificationSandbox(
        project,
        null,
        options.toolchain,
        { kind: 'export', declarations: roots },
        options.signal,
        undefined,
        true
      );
      const sha256 = /^([a-f0-9]{64})  -\n$/u.exec(exported.stdout)?.[1];
      if (
        exported.outcome !== 'exited' ||
        exported.exitCode !== 0 ||
        exported.outputLimited ||
        exported.stderr.trim() ||
        !sha256
      ) {
        result.proofExportFailure = exported;
        if (verificationCommandRetryable(exported)) return retry('Pinned Lean proof export ' + exported.outcome + '.');
        if (!exported.outputLimited && exported.outcome !== 'exited')
          return fail('Pinned Lean proof export ' + exported.outcome + '.', 'incomplete');
        return fail('Pinned Lean proof export did not complete.');
      }
      result.proofExportSha256 = sha256;
    }
    if (options.recordProofExport) {
      // Export is optional evidence for publication. Its failure cannot revoke a passing kernel check.
      const fingerprint = await exportCheckedTree(project, options, frozen, sources, checker.declarations).catch(
        () => null
      );
      if (options.macBinding?.unconfirmed) return retry('The macOS Lean proof exporter has no confirmed stop.');
      if (fingerprint) {
        result.proofExportSha256 = fingerprint;
        result.files[result.files.indexOf(kernelLog)] = fileEvidence(
          kernelLog.relativePath,
          verifiedKernelLog(replay, fingerprint)
        );
      }
    }
    const afterReplay = await sameCompiled();
    if (afterReplay) return afterReplay;
    // This is optional presentation evidence, never part of the mandatory
    // declaration audit, replay or export. A separate bounded process can
    // fail without turning a valid proof into an incomplete verification.
    if (report.separateRestatementSignature && !options.limitPublicationResources) {
      const restatement = report.declarations.find(({ role }) => role === 'restatement')!;
      const signature = await runVerificationSandbox(
        project,
        driver,
        options.toolchain,
        {
          kind: 'signature',
          declaration: restatement.declaration,
          ...(options.signatureTimeoutMs !== undefined && { timeoutMs: options.signatureTimeoutMs }),
        },
        options.signal,
        undefined,
        false,
        options.macBinding
      ).catch(() => null);
      if (options.macBinding?.unconfirmed)
        return retry('Lean restatement signature job shutdown could not be confirmed.');
      if (options.signal.aborted) return retry('Lean verification interrupted.');
      let parsed: z.infer<typeof signatureOutputSchema> | null = null;
      if (signature && signature.outcome === 'exited' && signature.exitCode === 0 && !signature.outputLimited) {
        try {
          parsed = signatureOutputSchema.safeParse(JSON.parse(verificationAuditOutput(signature))).data ?? null;
        } catch {
          /* optional printer failed to produce a valid receipt */
        }
      }
      const receipt = {
        output: parsed?.declaration === restatement.declaration ? parsed : null,
        outcome: signature?.outcome ?? 'unavailable',
        exitCode: signature?.exitCode ?? null,
      };
      const afterSignature = await sameCompiled();
      if (afterSignature) return afterSignature;
      if (!(await exact())) return fail('The Lean source snapshot changed during signature printing.');
      const log = result.files[auditLogIndex]!;
      result.files[auditLogIndex] = fileEvidence(
        log.relativePath,
        Buffer.concat([log.bytes, Buffer.from(signatureMarker + JSON.stringify(receipt) + '\n')])
      );
    }
    checker.unproven = [];
    return { ...result, status: 'passed' as const, compiledSha256: compiled };
  });
  return checked.catch((error: unknown) => {
    if (error instanceof UnsettledVerificationJob) return retry(error.message);
    throw error;
  });
}
