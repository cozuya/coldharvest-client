import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { execFile } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { verificationCheckSchema } from '@coldharvest/contracts/go-v2';
import type { FrozenVerificationType, VerificationLocalResult } from '../../src/launch/verification-checker.ts';
import { verificationLeanPin } from '../../src/launch/verification-pins.ts';
import { verificationSha256 as hash } from '../../src/launch/verification-snapshot.ts';

type CapturedFile = { relativePath: string; sha256: string; byteLength: number; contents?: string; compression?: 'gzip' };
const fixture = JSON.parse(
  await readFile(new URL('./publication-legacy-2959b5b.json', import.meta.url), 'utf8')
) as {
  frozen: FrozenVerificationType;
  round: Omit<VerificationLocalResult, 'files'> & { files: CapturedFile[] };
  compiled: { name: string; contents: string }[];
};
const { frozen, round } = fixture;
assert.equal(round.status, 'passed');
const runner = await import('../../src/launch/verification-runner.ts');
const completed = {
  args: [],
  stdout: '',
  stderr: '',
  outcome: 'exited',
  exitCode: 0,
  outputLimited: false,
} as const;
// Opt in inside a disposable Linux container with the pinned distribution mounted at /lean.
const realCoreRebuild = process.env.COLDHARVEST_TEST_LEGACY_CORE === '1';
async function rebuildCoreProject(project: string, signal: AbortSignal) {
  for (const binary of ['bin/lean', 'bin/lake'] as const)
    assert.equal(hash(await readFile('/lean/' + binary)), verificationLeanPin.files[binary]);
  // Lake traces include this absolute sandbox path. Exclusive creation avoids touching an existing path.
  const work = '/work';
  await mkdir(work, { mode: 0o700 });
  const prior = process.umask(0o077);
  try {
    for (const file of ['Main.lean', 'Verification.lean'])
      await cp(path.join(project, file), path.join(work, file));
    const configuration = await readFile(path.join(project, 'lakefile.toml'), 'utf8');
    // The historical fixture is core-only. Omit its unused Mathlib import dependency in the emulator.
    await writeFile(
      path.join(work, 'lakefile.toml'),
      configuration.replace(/\[\[require\]\]\n[\s\S]*?(?=\[\[lean_lib\]\])/u, '')
    );
    await promisify(execFile)('/lean/bin/lake', ['--no-ansi', '--no-cache', '--wfail', 'build'], {
      cwd: work,
      signal,
      env: {
        PATH: '/lean/bin:/usr/bin:/bin', LANG: 'C', HOME: work,
        LEAN_NUM_THREADS: '1', LEAN_STACK_SIZE_KB: '262144',
        LEAN_PATH: '/work/.lake/build/lib/lean',
      },
    });
    await cp(path.join(work, '.lake/build'), path.join(project, '.lake/build'), { recursive: true });
  } finally {
    process.umask(prior);
    await rm(work, { recursive: true, force: true });
  }
}

const stub: typeof runner.runVerificationSandbox = async (project, _, __, action, signal) => {
  switch (action.kind) {
    case 'readerBuild': {
      if (realCoreRebuild) await rebuildCoreProject(project, signal);
      else {
        const built = path.join(project, '.lake/build/lib/lean');
        await mkdir(built, { recursive: true, mode: 0o700 });
        for (const file of fixture.compiled)
          await writeFile(path.join(built, file.name), Buffer.from(file.contents, 'base64'), { mode: 0o600 });
      }
      return { ...completed, args: ['/lean/bin/lake', 'build'] };
    }
    case 'exportRoots':
      return { ...completed, args: ['/lean/bin/lean'], stdout: '["main","restatement"]' };
    case 'export':
      return { ...completed, args: ['/usr/bin/bash'], stdout: '1'.padStart(64, '0') + '  -\n' };
    case 'inspect':
      return {
        ...completed,
        args: ['/lean/bin/lean', '--run', '/audit.lean'],
        exitCode: null,
        outcome: 'unavailable',
        stderr: 'fixture cgroup stopped the audit',
        auditObservation: {
          exitCode: null,
          signal: 'SIGKILL',
          elapsedMs: 240,
          cgroupCounters: '0 0 0\n',
          memoryLimit: false,
          scopeResult: 'oom-kill',
        },
      };
    default:
      throw new Error('Unexpected sandbox operation: ' + action.kind);
  }
};
mock.module('../../src/launch/verification-runner.ts', { namedExports: { ...runner, runVerificationSandbox: stub } });

const { certifyPublicationProof, PublicationReplayFailure } = await import('../../src/launch/publish/replay.ts');
const { publicationProofIdentity } = await import('../../src/launch/publish/proof-identity.ts');
const dir = await mkdtemp(path.join(os.tmpdir(), 'publication-legacy-replay-'));
try {
  const root = path.join(dir, 'publication');
  const toolchain = {
    directory: dir,
    bin: path.join(dir, 'bin'),
    packages: dir,
    pin: verificationLeanPin,
    evidence: round.toolchain,
  };
  const read = (name: string) => {
    const found = round.files.find(({ relativePath }) => relativePath === name);
    assert(found);
    return found;
  };
  for (const file of round.files) {
    const destination = path.join(root, file.relativePath);
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    const captured = Buffer.from(file.contents!, 'base64');
    const bytes = file.compression === 'gzip' ? gunzipSync(captured) : captured;
    assert.equal(hash(bytes), file.sha256);
    await writeFile(destination, bytes, { mode: 0o600 });
  }
  const id = (n: number) => '00000000-0000-4000-8000-' + n.toString(16).padStart(12, '0');
  const artifact = ({ byteLength, sha256 }: Pick<CapturedFile, 'byteLength' | 'sha256'>) => ({
    id: id(40), byteLength, sha256,
  });
  const route = { provider: 'openai', mode: 'subscription', modelId: 'fixture', effort: 'high' };
  const phase = (n: number) => ({ executionId: id(n), route, spendMicrousd: 0 });
  const command = (
    { args, outcome, exitCode }: NonNullable<typeof round.checker.build>,
    log: string
  ) => ({ args, outcome, exitCode, log: artifact(read(log)) });
  assert(round.checker.build && round.checker.kernelReplay);
  // Synthetic provider metadata surrounds real retained artifacts from the historical local check.
  const check = await verificationCheckSchema.parseAsync({
    id: id(1), attemptId: id(2), targetId: id(3),
    targetVersionId: id(4), resultRevisionId: id(5), contributorId: id(6),
    checkedAt: '2026-12-01T23:14:45.018Z', attestation: 'client-attested',
    status: 'passed', cause: null, formalizer: route, estimate: null,
    statement: {
      declaration: frozen.declaration, relativePath: frozen.relativePath, elaboratedType: frozen.elaboratedType,
      typeSha256: frozen.typeSha256, origin: { kind: 'written' }, source: artifact(read(frozen.relativePath)),
    },
    statementExecution: phase(7),
    review: { ...phase(8), verdict: 'matches', typeSha256: frozen.typeSha256, note: 'Historical Linux fixture.' },
    proofExecutions: [phase(9)], toolchain: round.toolchain,
    manifest: { ...artifact({ byteLength: 2, sha256: hash('{}') }) },
    checker: {
      ...round.checker,
      build: command(round.checker.build, 'evidence/build.log'),
      kernelReplay: command(round.checker.kernelReplay, 'evidence/kernel-check.log'),
    },
    capMicrousd: 100, spendMicrousd: 0, elapsedMs: 0,
  });
  const publicReceipt = Buffer.from(JSON.stringify(check));
  await writeFile(path.join(root, 'evidence', 'verification.json'), publicReceipt, { mode: 0o600 });
  const sourcePaths = ['Main.lean', 'Verification.lean'];
  const signal = AbortSignal.timeout(realCoreRebuild ? 120_000 : 15_000);
  const selected = await publicationProofIdentity(root, {
    round: { ...round, executionId: id(9), projectSha256: hash('fixture source inventory') },
    check,
    frozen,
    receiptSha256: hash(publicReceipt),
    checkerSourceSha256: read('evidence/checker.lean').sha256,
    sourcePaths,
  }, async () => true, signal, verificationLeanPin);
  assert.equal(selected.kind, 'compiled', selected.kind === 'full' ? selected.reason : undefined);
  const certificate = await certifyPublicationProof(root, sourcePaths, frozen, check, toolchain, signal, undefined, {
    compiledSha256: selected.digest,
    checker: selected.round.checker,
    onMismatch: async () => assert.fail('the historical fixture receipt should be reused'),
  });
  assert.equal(certificate.reusedCompiled, true);
  assert.notEqual(certificate.compiledSha256, round.compiledSha256);
  await assert.rejects(certifyPublicationProof(root, sourcePaths, frozen, check, toolchain, signal), (error: unknown) => {
    assert.ok(error instanceof PublicationReplayFailure);
    assert.match(error.message, /memory-pressure kill.*less busy/u);
    const { independent } = error.diagnostics as {
      independent: { declarationAudit: VerificationLocalResult['declarationAudit'] };
    };
    assert.deepEqual(independent.declarationAudit?.limits, []);
    assert.equal(independent.declarationAudit.signal, 'SIGKILL');
    assert.equal(independent.declarationAudit.scopeResult, 'oom-kill');
    assert.equal(independent.declarationAudit.elapsedMs, 240);
    assert.equal(independent.declarationAudit.completed, false);
    assert.match(independent.declarationAudit.log, /fixture cgroup stopped the audit/u);
    assert.equal(independent.declarationAudit.kernelOomKillObserved, false);
    return true;
  });
} finally {
  await rm(dir, { recursive: true, force: true });
}
