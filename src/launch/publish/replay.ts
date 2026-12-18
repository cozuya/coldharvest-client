import { verificationSha256, verificationModuleName } from '../verification-snapshot.ts';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { canonicalTransportJson, verificationTypeDigest, type VerificationCheck } from '@coldharvest/contracts/go-v2';
import {
  checkVerificationProject,
  verificationProjectFiles,
  type FrozenVerificationType,
  type VerificationLocalResult,
} from '../verification-checker.ts';
import { needsNativeVerificationInventory } from '../novelty-index.ts';
import { runVerificationSandbox } from '../verification-runner.ts';
import { verificationLeanPin, verificationMacLeanPin, verificationMathlibPin } from '../verification-pins.ts';
import {
  ensureVerificationToolchain,
  type VerificationInstallPlan,
  type VerificationToolchain,
} from '../verification-toolchain.ts';
import { checkPublicationReplayLimits, publicationTaskLimit } from './replay-limits.ts';

export async function publicationReplayToolchain(
  toolchainRoot: string,
  check: VerificationCheck,
  signal: AbortSignal,
  confirm: (plan: VerificationInstallPlan) => Promise<boolean> = async () => false
) {
  if (needsNativeVerificationInventory(check.checker))
    throw new Error(
      'This earlier native_decide check needs a fresh verification with its exact native axiom inventory.'
    );
  const missingPins = 'The passed check needs its exact installed Lean and Mathlib pins.';
  if (
    check.toolchain?.lean !== 'v' + verificationLeanPin.version ||
    check.toolchain.mathlib !== verificationMathlibPin.revision ||
    !check.checker
  )
    throw new Error(missingPins);
  if (process.platform === 'darwin')
    throw new Error('Fresh publication replay requires Linux x86-64 with Bubblewrap and systemd resource limits.');
  const toolchain = await ensureVerificationToolchain({ root: toolchainRoot, signal, confirm });
  if (
    !toolchain ||
    toolchain.evidence.lean !== check.toolchain.lean ||
    toolchain.evidence.mathlib !== check.toolchain.mathlib
  )
    throw new Error(missingPins);
  await checkPublicationReplayLimits(toolchain.packages, signal);
  return toolchain;
}

export class PublicationReplayFailure extends Error {
  readonly diagnostics: object;
  constructor(message: string, diagnostics: object) {
    super(message);
    this.diagnostics = diagnostics;
  }
}

export async function certifyPublicationProof(
  root: string,
  sourcePaths: readonly string[],
  approval: FrozenVerificationType,
  check: VerificationCheck,
  toolchain: VerificationToolchain,
  signal: AbortSignal,
  onIndependentCheck?: () => Promise<void>,
  publicationReceipt?: NonNullable<Parameters<typeof checkVerificationProject>[0]['publicationReceipt']>,
  /** V3: the client-derived module-form table the passing proof was held to, accepted exactly. */
  moduleTypeRepresentation?: string
) {
  if (!check.toolchain || !check.checker)
    throw new PublicationReplayFailure('The passing check is missing replay evidence.', {});

  // Bind the certificate to a fresh independent check of the exact selected Lean sources.
  const scratchRoot = path.dirname(root);
  const leanPath = await fs.mkdtemp(path.join(scratchRoot, 'publication-lean-'));
  try {
    await onIndependentCheck?.();
    for (const source of sourcePaths) {
      signal.throwIfAborted();
      const destination = path.join(leanPath, source);
      await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      await fs.copyFile(path.join(root, source), destination);
    }
    const options = {
      leanPath,
      scratchRoot,
      toolchain,
      signal,
      limitPublicationResources: true,
      citedBinders: check.statement?.scope?.hypotheses.map((item) => item.binders),
      moduleTypeRepresentation,
    };
    let replay = await checkVerificationProject(
      { ...options, ...(publicationReceipt && { publicationReceipt }) },
      approval
    );
    if (publicationReceipt && replay.compiledMismatch) {
      await publicationReceipt.onMismatch();
      // The ordinary publication build uses its own reproducible permissions and worker settings.
      replay = await checkVerificationProject(options, approval);
    }
    const diagnostics = publicationReplayDiagnostics(replay);
    if (replay.status !== 'passed') throw new PublicationReplayFailure(publicationReplayStop(replay), diagnostics);
    if (!replay.proofExportSha256)
      throw new PublicationReplayFailure('The independent checker did not fingerprint the proof export.', diagnostics);
    if (!replay.compiledSha256)
      throw new PublicationReplayFailure('The independent build has no compiled digest.', diagnostics);
    const sameToolchain = canonicalTransportJson(replay.toolchain) === canonicalTransportJson(check.toolchain);
    const macConfig = verificationProjectFiles(
      [...sourcePaths].sort().map((source) => ({ module: verificationModuleName(source) })),
      verificationMacLeanPin
    );
    // Cross-platform reuse requires a prior full Linux certification of this exact Linux build,
    // with a fresh export matching the Mac receipt. The Mac compiled digest never qualifies.
    const retry = publicationReceipt && 'proofExportSha256' in publicationReceipt ? publicationReceipt : undefined;
    const linuxFromMac =
      toolchain.pin?.platform === 'linux' &&
      (!replay.reusedCompiled || retry?.proofExportSha256 === replay.proofExportSha256) &&
      replay.toolchain.lean === check.toolchain.lean &&
      replay.toolchain.mathlib === check.toolchain.mathlib &&
      replay.toolchain.manifestSha256 === check.toolchain.manifestSha256 &&
      check.toolchain.toolchainSha256 === verificationSha256(macConfig['TOOLCHAIN.json']);
    if (
      (!sameToolchain && !linuxFromMac) ||
      replay.checker.mainTypeSha256 !== check.checker.mainTypeSha256 ||
      !check.statement ||
      approval.elaboratedType !== check.statement.elaboratedType ||
      (await verificationTypeDigest(check.statement.elaboratedType)) !== replay.checker.mainTypeSha256 ||
      replay.checker.mainTypeSha256 !== check.statement.typeSha256 ||
      replay.checker.nonvacuity !== check.checker.nonvacuity ||
      canonicalTransportJson(replay.checker.declarations) !== canonicalTransportJson(check.checker.declarations) ||
      replay.checker.usesNativeDecide !== check.checker.usesNativeDecide ||
      canonicalTransportJson([...replay.checker.nativeDecideAxioms].sort()) !==
        canonicalTransportJson([...(check.checker.nativeDecideAxioms ?? [])].sort())
    )
      throw new PublicationReplayFailure('The independent Lean evidence differs from the passing check.', diagnostics);
    return {
      compiledSha256: replay.compiledSha256,
      proofExportSha256: replay.proofExportSha256,
      reusedCompiled: replay.reusedCompiled === true,
      // Only a matching original verification receipt can replace the final package build.
      skipPackageBuild: sameToolchain && replay.reusedCompiled === true && !retry,
    };
  } finally {
    await fs.rm(leanPath, { recursive: true, force: true });
  }
}

export function publicationReplayDiagnostics(replay: VerificationLocalResult) {
  return {
    independent: {
      status: replay.status,
      cause: replay.cause,
      proofExport: replay.proofExportFailure ?? null,
      checker: replay.checker,
      compiledSha256: replay.compiledSha256 ?? null,
      buildLog:
        replay.files.find(({ relativePath }) => relativePath === 'evidence/build.log')?.bytes.toString('utf8') ?? null,
      declarationAudit: replay.declarationAudit ?? null,
    },
  };
}

export function publicationReplayStop(replay: VerificationLocalResult): string {
  const audit = replay.declarationAudit;
  if (audit && !audit.completed) {
    if (audit.scopeStopUnconfirmed)
      return 'The Linux service manager could not confirm that the Lean declaration audit stopped.';
    const { limits } = audit;
    if (limits.includes('output')) return 'The Lean declaration audit exceeded its evidence output limit.';
    if (limits.includes('file_size')) return 'The Lean declaration audit exceeded its per-file size limit.';
    if (limits.includes('scratch'))
      return audit.diskLimit === 'free_space'
        ? 'The Lean declaration audit ran out of free disk space. Free space before retrying.'
        : audit.diskLimit === 'growth'
          ? 'The Lean declaration audit stopped: more than 2 GiB was written to this disk while it ran, often by another program (for example another coldharvest run). Retry publication once that has finished.'
          : 'The Lean declaration audit exceeded the available scratch space.';
    if (limits.includes('tasks'))
      return 'The Lean declaration audit hit the publication scope’s ' + publicationTaskLimit + '-task limit.';
    if (limits.includes('time'))
      return 'The Lean declaration audit timed out. Retry publication when the machine is less busy.';
    if (audit.kernelOomKillObserved)
      return 'The kernel killed a process during the Lean declaration audit under memory pressure. Retry publication when the machine is less busy.';
    if (audit.scopeResult === 'oom-kill')
      return 'The Linux service manager reported a memory-pressure kill during the Lean declaration audit. Retry publication when the machine is less busy.';
    if (limits.includes('memory'))
      return 'The Lean declaration audit could not allocate enough memory within the replay limits.';
    if (audit.signal === 'SIGKILL')
      return 'The Lean declaration audit was killed. Retry publication when the machine is less busy.';
    if (audit.signal) return 'The Lean declaration audit ended with ' + audit.signal + '.';
  }
  return replay.cause ?? 'The independent Lean check did not pass.';
}

export async function verifyCertifiedPackage(
  root: string,
  compiledSha256: string,
  toolchain: VerificationToolchain,
  signal: AbortSignal
) {
  // Rebuild the staged package in the existing sandbox. The reader wrapper sets up its own outer sandbox.
  await fs.mkdir(path.join(root, '.lake'), { mode: 0o700 });
  const script = await runVerificationSandbox(root, null, toolchain, { kind: 'publication' }, signal);
  if (script.outcome !== 'exited' || script.exitCode !== 0 || script.outputLimited)
    throw new PublicationReplayFailure(
      script.outputLimited
        ? 'The clean package build exceeded the log size limit.'
        : script.stderr.includes('failed to create thread: Resource temporarily unavailable')
          ? 'Lean could not start a worker thread during the package build.'
          : script.outcome === 'exited'
            ? 'The clean package build exited with an error.'
            : 'The clean package build stopped during replay (' + script.outcome + ').',
      { script }
    );
  const observed = script.stdout.trim().match(/^([a-f0-9]{64})  -$/u)?.[1];
  if (!observed)
    throw new PublicationReplayFailure('The package build did not produce a compiled Lean digest.', { script });

  if (observed !== compiledSha256)
    throw new PublicationReplayFailure('The package and independent Lean builds produced different compiled files.', {
      script,
      compiledSha256,
    });
}
