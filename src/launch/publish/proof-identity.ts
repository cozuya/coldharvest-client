import path from 'node:path';
import { readFile } from 'node:fs/promises';
import {
  canonicalTransportJson,
  verifyAllowedAxioms,
  verificationTypeDigest,
  type VerificationCheck,
} from '@coldharvest/contracts/go-v2';
import { privateDirectory, readPrivateBytes } from '../../providers/storage.ts';
import { publishImmutable } from '../../persistence/atomic-file.ts';
import {
  auditReport,
  previousSignatureAuditDrivers,
  priorInstanceContextAuditDrivers,
  verifiedNativeAxioms,
  verificationProjectFiles,
  type FrozenVerificationType,
  bindsApprovedTable,
} from '../verification-checker.ts';
import type { readBoundRound } from '../verification-delivery.ts';
import { verifiedKernelLog } from '../verification-export.ts';
import { verificationCommandLog } from '../verification-runner.ts';
import { auditVerificationSource, verificationModuleName, verificationSha256 } from '../verification-snapshot.ts';
import {
  verificationLeanPin,
  verificationMacLeanPin,
  verificationMathlibPin,
  type VerificationLeanPin,
} from '../verification-pins.ts';
import type { VerificationToolchain } from '../verification-toolchain.ts';

type Round = NonNullable<Awaited<ReturnType<typeof readBoundRound>>>;
type Decision =
  | { kind: 'full'; reason: string }
  | { kind: 'compiled'; round: Round; digest: string }
  | { kind: 'export'; fingerprint: string };

type ProofEvidence = {
  round: Round | null;
  check: VerificationCheck;
  receiptSha256: string;
  frozen: Pick<FrozenVerificationType, 'typeRepresentationSha256' | 'instanceElision'>;
  checkerSourceSha256: string | undefined;
  sourcePaths: readonly string[];
  verifiedProofExport?: string | undefined;
  /** V3: the client-derived module-form table the passing proof was held to, when not the frozen one. */
  moduleTypeRepresentation?: string | undefined;
};

export async function publicationProofIdentity(
  root: string,
  evidence: ProofEvidence,
  installedPinsMatch: () => Promise<boolean>,
  signal: AbortSignal,
  pin?: VerificationLeanPin
): Promise<Decision> {
  const archived = await archivedProofIdentity(root, evidence, signal, pin);
  if (archived.kind !== 'full' && !(await installedPinsMatch()))
    return { kind: 'full', reason: 'the installed toolchain, Mathlib manifest or leanchecker differs' };
  return archived;
}

// Validating a saved proof under its original pin never attests to the installed host.
async function archivedProofIdentity(
  root: string,
  evidence: ProofEvidence,
  signal: AbortSignal,
  pin?: VerificationLeanPin
): Promise<Decision> {
  const full = (reason: string): Decision => ({ kind: 'full', reason });
  const { round, check, verifiedProofExport } = evidence;
  if (
    round?.status !== 'passed' ||
    !round.compiledSha256 ||
    check.status !== 'passed' ||
    !check.statement ||
    !check.checker ||
    !check.toolchain
  )
    return full('the passing round has no bound compiled-tree digest');
  const checker = check.checker;
  const exact = (a: unknown, b: unknown) => canonicalTransportJson(a) === canonicalTransportJson(b);
  if (
    !round.checker.build ||
    !round.checker.kernelReplay ||
    !checker.build ||
    !checker.kernelReplay ||
    round.checker.kernelReplay.exitCode !== 0 ||
    round.checker.kernelReplay.outcome !== 'exited' ||
    round.checker.mainTypeSha256 !== check.statement.typeSha256 ||
    checker.mainTypeSha256 !== check.statement.typeSha256 ||
    (await verificationTypeDigest(check.statement.elaboratedType)) !== check.statement.typeSha256 ||
    !exact(round.checker.declarations, checker.declarations) ||
    round.checker.usesNativeDecide !== checker.usesNativeDecide ||
    round.checker.nonvacuity !== checker.nonvacuity ||
    !exact(round.checker.nativeDecideAxioms, checker.nativeDecideAxioms ?? [])
  )
    return full('the checked declaration or axiom inventory differs');
  const config = verificationProjectFiles(
    [...evidence.sourcePaths].sort().map((p) => ({ module: verificationModuleName(p) })),
    pin
  );
  if (
    !exact(round.toolchain, check.toolchain) ||
    check.toolchain.lean !== 'v' + verificationLeanPin.version ||
    check.toolchain.mathlib !== verificationMathlibPin.revision ||
    check.toolchain.toolchainSha256 !== verificationSha256(config['TOOLCHAIN.json']) ||
    check.toolchain.manifestSha256 !== verificationSha256(config['lake-manifest.json'])
  )
    return full('the toolchain or Mathlib pins differ');
  const files = new Map(round.files.map((file) => [file.relativePath, file]));
  try {
    const read = (relative: string, limit: number) =>
      readPrivateBytes(path.dirname(path.join(root, relative)), path.basename(relative), limit);
    const receipt = await read('evidence/verification.json', 32 * 1024 * 1024);
    if (verificationSha256(receipt) !== evidence.receiptSha256)
      return full('the selected verification receipt differs');
    const driver = evidence.checkerSourceSha256;
    const current = verificationSha256(await readFile(new URL('../verification-audit.lean', import.meta.url)));
    // #87 records the restatement signature without changing the proof checks.
    const beforeRestatementSignature = '66892adefa0d018f5c9709efffaa5f763a5eb527ed911e3c78beb74731dc3b19';
    // #113 preserves the old fully explicit rendering for its saved receipts.
    const beforeInstanceElision = 'c27dcf9dd71c64a935fc898af5547cb31efa989dbc30186119462559f44f36f9';
    // #104 distinguishes display refusals. A passing audit from before it checked the same invariants.
    const beforeDisplayDiagnostics = '4e2d48980d3d9c48c5572144cff7f9a6b82e929f5254c0da8db8e21b629ea92b';
    // #60 added diagnostics only on rejection; passing receipts from its predecessor use the same checks.
    const beforeWitnessDiagnostics = 'fefb858f9fba9de4e7ec259764de99041ee3f32dde64b7a4519c8b22725a2aab';
    // The older unconditional driver handled the same unconditional audit, before cited hypotheses existed.
    const historical = 'b2a8ec02079f5fef7e6178fd0a89f7db788e38d474e349cc0ba97ae368080b05';
    if (
      !driver ||
      files.get('evidence/checker.lean')?.sha256 !== driver ||
      (driver !== current &&
        !previousSignatureAuditDrivers.includes(driver) &&
        driver !== beforeRestatementSignature &&
        driver !== beforeInstanceElision &&
        driver !== beforeDisplayDiagnostics &&
        driver !== beforeWitnessDiagnostics &&
        (driver !== historical || check.statement.scope))
    )
      return full('the declaration audit driver differs');
    const context = files.get('INSTANCE-CONTEXT.json');
    if (context) {
      const expected =
        evidence.frozen.instanceElision && Buffer.from(canonicalTransportJson(evidence.frozen.instanceElision.imports));
      if (
        !expected ||
        context.byteLength !== expected.byteLength ||
        context.sha256 !== verificationSha256(expected) ||
        !(await read('INSTANCE-CONTEXT.json', context.byteLength)).equals(expected)
      )
        return full('the archived instance display context differs');
    } else if (
      (driver === current || priorInstanceContextAuditDrivers.includes(driver)) &&
      evidence.frozen.instanceElision
    ) {
      return full('the archived instance display context is missing');
    }
    const sourceCode = new Map<string, string>();
    const inputs = [...evidence.sourcePaths, ...Object.keys(config)];
    for (const name of inputs) {
      signal.throwIfAborted();
      const item = files.get(name);
      if (!item) return full('a checked source or configuration is missing');
      const bytes = await read(name, item.byteLength);
      if (
        verificationSha256(bytes) !== item.sha256 ||
        (Object.hasOwn(config, name) && verificationSha256(config[name as keyof typeof config]) !== item.sha256)
      )
        return full('the selected source or project configuration differs');
      if (name.endsWith('.lean')) {
        const audit = auditVerificationSource(bytes);
        if (audit.forbidden) return full('the source fails the current declaration policy');
        sourceCode.set(verificationModuleName(name), audit.code);
      }
    }
    const log = await read('evidence/build.log', checker.build.log.byteLength);
    const marker = Buffer.from('\nCompiled artifact tree SHA-256 ');
    const head = Buffer.concat([
      verificationCommandLog(round.checker.build),
      Buffer.from(
        '\nCompiled artifact tree SHA-256 ' + round.compiledSha256 + '\n\nDeclaration types and transitive axioms:\n'
      ),
    ]);
    if (
      verificationSha256(log) !== checker.build.log.sha256 ||
      log.indexOf(marker) !== log.lastIndexOf(marker) ||
      !log.subarray(0, head.length).equals(head) ||
      verificationSha256(verifiedKernelLog(round.checker.kernelReplay, round.proofExportSha256)) !==
        checker.kernelReplay.log.sha256
    )
      return full('the compiled digest or kernel log differs from the passing receipt');
    const command = log.subarray(head.length).toString('utf8');
    const start = command.indexOf('\nstdout:\n');
    const end = command.indexOf('\nstderr:\n', start + '\nstdout:\n'.length);
    if (start === -1 || end <= start) return full('the archived declaration audit is missing');
    const audit = auditReport.parse(JSON.parse(command.slice(start + '\nstdout:\n'.length, end)));
    const main = audit.declarations.find((entry) => entry.role === 'main');
    if (
      !main?.typeRepresentation ||
      main.elaboratedType !== check.statement.elaboratedType ||
      !bindsApprovedTable(evidence.frozen, evidence.moduleTypeRepresentation, main.typeRepresentation) ||
      !exact(main.instanceElision ?? null, evidence.frozen.instanceElision ?? null)
    )
      return full('the approved theorem differs from the archived declaration audit');
    const native = verifiedNativeAxioms(audit, sourceCode);
    const allowed = new Set([...verifyAllowedAxioms, ...native]);
    const declarationName = check.statement.declaration;
    const declarations = await Promise.all(
      audit.declarations.map(async (entry) => ({
        role: entry.role,
        declaration: entry.role === 'main' ? declarationName : entry.declaration,
        axioms: entry.axioms,
        typeSha256: await verificationTypeDigest(entry.elaboratedType),
      }))
    );
    const nonvacuity = check.statement.scope?.hypotheses.length
      ? 'conditional_witness'
      : audit.witnessRequired
        ? 'witnessed'
        : 'unconditional';
    if (
      !exact(declarations, checker.declarations) ||
      !exact(native, checker.nativeDecideAxioms ?? []) ||
      Boolean(native.length) !== checker.usesNativeDecide ||
      declarations.some((d) => d.axioms.some((name) => !allowed.has(name))) ||
      !audit.hasRestatement ||
      (audit.witnessRequired && !audit.witnessed) ||
      nonvacuity !== checker.nonvacuity ||
      ![...sourceCode.keys()].every((module) => audit.modules.includes(module))
    )
      return full('the archived declarations do not satisfy the current audit');
  } catch {
    signal.throwIfAborted();
    return full('a checked source, log or receipt could not be compared');
  }
  if (!verifiedProofExport && !round.proofExportSha256)
    return { kind: 'compiled', round, digest: round.compiledSha256 };
  if (verifiedProofExport && verifiedProofExport === round.proofExportSha256)
    return { kind: 'export', fingerprint: verifiedProofExport };
  return full('the proof-export certificate differs from the passing receipt');
}

/** A Linux publication check can be reused only after validating the original Mac receipt and
 * installing and checking the pinned Linux toolchain. No file supplies a digest to the checker:
 * derive every byte of the expected receipt from the selection and a fresh, isolated Linux build. */
export async function linuxPublicationRetry(
  workParent: string,
  root: string,
  evidence: ProofEvidence,
  toolchain: Pick<VerificationToolchain, 'directory' | 'pin' | 'evidence'>,
  version: string,
  signal: AbortSignal
) {
  signal.throwIfAborted();
  if (
    toolchain.pin !== verificationLeanPin ||
    !evidence.round ||
    !evidence.verifiedProofExport ||
    !evidence.check.attemptId ||
    !evidence.check.id ||
    !version
  )
    return;
  const original = await archivedProofIdentity(root, evidence, signal, verificationMacLeanPin);
  if (original.kind !== 'export') return;
  // publicationReplayToolchain just checked this immutable inventory against the complete
  // runtime and dependency trees. Reinstallations under identical release pins can differ.
  const inventory = await readPrivateBytes(toolchain.directory, 'INSTALLATION-SHA256', 512).catch(() => null);
  signal.throwIfAborted();
  if (!inventory || !/^lean [a-f0-9]{64}\nmathlib [a-f0-9]{64}\n$/u.test(inventory.toString('utf8'))) return;
  const directory = path.join(workParent, 'linux-certifications');
  const binding = {
    format: 'coldharvest-linux-publication-v1',
    version,
    attemptId: evidence.check.attemptId,
    checkId: evidence.check.id,
    // Binds the approved statement, source manifest, checker, configuration and kernel logs.
    receiptSha256: evidence.receiptSha256,
    proofExportSha256: original.fingerprint,
    auditSha256: verificationSha256(await readFile(new URL('../verification-audit.lean', import.meta.url))),
    toolchain: toolchain.evidence,
    installationSha256: verificationSha256(inventory),
  };
  const bytes = (compiledSha256: string) => Buffer.from(canonicalTransportJson({ ...binding, compiledSha256 }) + '\n');
  const name = (receipt: Buffer) => verificationSha256(receipt) + '.json';
  return {
    checker: evidence.round.checker,
    proofExportSha256: original.fingerprint,
    async matches(compiledSha256: string) {
      const expected = bytes(compiledSha256);
      const saved = await readPrivateBytes(directory, name(expected), expected.length).catch(() => null);
      signal.throwIfAborted();
      return !!saved?.equals(expected);
    },
    async remember(certificate: { compiledSha256: string; proofExportSha256: string; reusedCompiled: boolean }) {
      signal.throwIfAborted();
      if (certificate.reusedCompiled || certificate.proofExportSha256 !== original.fingerprint) return;
      try {
        await privateDirectory(directory, true);
        const receipt = bytes(certificate.compiledSha256);
        await publishImmutable(directory, name(receipt), receipt);
      } catch {
        // A failed optional write only costs a full check on the next retry. Never replace an existing receipt.
      }
      signal.throwIfAborted();
    },
  };
}
