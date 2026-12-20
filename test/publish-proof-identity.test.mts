import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readFile, mkdtemp, mkdir, writeFile, rm, chmod } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { canonicalTransportJson, verificationTypeDigest } from '@coldharvest/contracts/go-v2';
import { publicationProofIdentity } from '../src/launch/publish/proof-identity.ts';
import { verifiedKernelLog } from '../src/launch/verification-export.ts';
import { verificationProjectFiles } from '../src/launch/verification-checker.ts';
import { verificationCommandLog } from '../src/launch/verification-runner.ts';
import { verificationSha256 as hash } from '../src/launch/verification-snapshot.ts';
import { hashVerificationTree, matchesLegacyLinuxCompiledTree } from '../src/launch/verification-toolchain.ts';
import { verificationLeanPin, verificationMathlibPin } from '../src/launch/verification-pins.ts';

test('publication reuses only the exact passing evidence, taking the compiled route only for a legacy receipt', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'publication-identity-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(path.join(root, 'evidence'), { mode: 0o700 });
  const compiled = hash('compiled'),
    fingerprint = hash('export');
  const config = verificationProjectFiles([{ module: 'Verification' }]);
  const toolchain = {
    lean: 'v' + verificationLeanPin.version,
    mathlib: String(verificationMathlibPin.revision),
    toolchainSha256: hash(config['TOOLCHAIN.json']),
    manifestSha256: hash(config['lake-manifest.json']),
  };
  const run = {
    args: ['leanchecker', '--fresh', 'Verification'],
    outcome: 'exited' as const,
    exitCode: 0,
    stdout: '',
    stderr: '',
    outputLimited: false,
  };
  const kernel = verificationCommandLog(run);
  const driver = hash(await readFile(new URL('../src/launch/verification-audit.lean', import.meta.url)));
  const typeSha256 = await verificationTypeDigest('True');
  const declarations = [{ declaration: 'main', role: 'main', axioms: [], typeSha256 }];
  const audit = {
    declarations: [
      { declaration: 'main', role: 'main', axioms: [], elaboratedType: 'True', typeRepresentation: 'expr' },
    ],
    nativeSites: [],
    modules: ['Verification'],
    hasRestatement: true,
    witnessRequired: false,
    witnessed: false,
  };
  const log = Buffer.concat([
    kernel,
    Buffer.from('\nCompiled artifact tree SHA-256 ' + compiled + '\n\nDeclaration types and transitive axioms:\n'),
    verificationCommandLog({ ...run, stdout: JSON.stringify(audit) }),
  ]);
  const checker = {
    build: run,
    kernelReplay: run,
    mainTypeSha256: typeSha256,
    declarations,
    nativeDecideAxioms: [],
    usesNativeDecide: false,
    nonvacuity: 'unconditional',
  };
  const identity = (bytes: Buffer) => ({ sha256: hash(bytes), byteLength: bytes.length });
  const snapshot = {
    ...config,
    'Verification.lean': Buffer.from('theorem main : True := trivial'),
    'evidence/build.log': log,
    'evidence/verification.json': Buffer.from('passing receipt'),
  };
  for (const [name, bytes] of Object.entries(snapshot)) await writeFile(path.join(root, name), bytes, { mode: 0o600 });
  const evidence = {
    frozen: { typeRepresentationSha256: hash('expr') },
    checkerSourceSha256: driver,
    receiptSha256: hash(snapshot['evidence/verification.json']),
    sourcePaths: ['Verification.lean'],
    verifiedProofExport: fingerprint,
    round: {
      status: 'passed',
      compiledSha256: compiled,
      proofExportSha256: fingerprint,
      checker,
      toolchain,
      files: [
        { relativePath: 'evidence/checker.lean', sha256: driver, byteLength: 1 },
        ...Object.entries(snapshot).map(([relativePath, bytes]) => ({
          relativePath,
          ...identity(bytes),
        })),
      ],
    },
    check: {
      status: 'passed',
      statement: { declaration: 'main', elaboratedType: 'True', typeSha256 },
      checker: {
        ...checker,
        build: { log: identity(log) },
        kernelReplay: { log: identity(verifiedKernelLog(run, fingerprint)) },
      },
      toolchain,
    },
  };
  const decide = (input: typeof evidence, pins = true) =>
    publicationProofIdentity(
      root,
      input as unknown as Parameters<typeof publicationProofIdentity>[1],
      async () => pins,
      t.signal
    );
  assert.deepEqual(await decide(evidence), { kind: 'export', fingerprint });
  for (const auditDriver of [
    'a75fffcd1eca78a38d81f60b011460288b59c34959da58538e3921ceac0f91ea',
    '0d1ee19ef1a342cc8d6640736bddcf4cbfad7cac3b601e1be0c0fd9d91d05f4d',
    'a083af1e2cf10cce8b9fbdcd83be2dad1d547e4c85fc762cc3e37066cbdc9ec1',
    '66892adefa0d018f5c9709efffaa5f763a5eb527ed911e3c78beb74731dc3b19',
    'c27dcf9dd71c64a935fc898af5547cb31efa989dbc30186119462559f44f36f9',
    '4e2d48980d3d9c48c5572144cff7f9a6b82e929f5254c0da8db8e21b629ea92b',
    'fefb858f9fba9de4e7ec259764de99041ee3f32dde64b7a4519c8b22725a2aab',
  ]) {
    const beforeDiagnostics = structuredClone(evidence);
    beforeDiagnostics.checkerSourceSha256 = auditDriver;
    beforeDiagnostics.round.files[0]!.sha256 = auditDriver;
    assert.deepEqual(await decide(beforeDiagnostics), { kind: 'export', fingerprint });
  }
  for (const change of [
    (d: typeof evidence) => {
      d.frozen.typeRepresentationSha256 = hash('other');
    },
    (d: typeof evidence) => {
      d.checkerSourceSha256 = hash('other');
      d.round.files[0]!.sha256 = d.checkerSourceSha256;
    },
    (d: typeof evidence) => {
      d.receiptSha256 = hash('other');
    },
    (d: typeof evidence) => {
      d.round.proofExportSha256 = hash('other');
    },
    (d: typeof evidence) => {
      d.verifiedProofExport = hash('other');
    },
    (d: typeof evidence) => {
      d.round.compiledSha256 = hash('other');
    },
    (d: typeof evidence) => {
      d.round.checker = { ...d.round.checker, declarations: [] };
    },
    (d: typeof evidence) => {
      d.check.statement.typeSha256 = hash('other');
    },
    (d: typeof evidence) => {
      d.round.toolchain = { ...d.round.toolchain, mathlib: '1'.repeat(40) };
    },
    (d: typeof evidence) => {
      d.round.toolchain = { ...d.round.toolchain, manifestSha256: hash('other') };
    },
    (d: typeof evidence) => {
      d.round.toolchain = { ...d.round.toolchain, toolchainSha256: hash('other') };
    },
  ]) {
    const changed = structuredClone(evidence);
    change(changed);
    assert.equal((await decide(changed)).kind, 'full');
  }
  assert.equal((await decide(evidence, false)).kind, 'full');
  const legacy = structuredClone(evidence);
  Reflect.deleteProperty(legacy, 'verifiedProofExport');
  Reflect.deleteProperty(legacy.round, 'proofExportSha256');
  legacy.check.checker.kernelReplay.log = identity(kernel);
  assert.equal((await decide(legacy)).kind, 'compiled');
  for (const [name, bytes] of Object.entries(snapshot)) {
    const file = path.join(root, name);
    await writeFile(file, Buffer.from('changed'));
    assert.equal((await decide(evidence)).kind, 'full', name);
    await writeFile(file, bytes);
  }
  // Current elided receipts bind the exact staged context, while predecessor
  // receipts lacking that artifact still carry their frozen import list.
  const instanceElision = { checked: 2, elided: 1, imports: ['Init', 'Lean'] };
  const displayed = structuredClone(evidence);
  Object.assign(displayed.frozen, { instanceElision });
  const elidedAudit = { ...audit, declarations: [{ ...audit.declarations[0]!, instanceElision }] };
  const elidedLog = Buffer.concat([
    kernel,
    Buffer.from('\nCompiled artifact tree SHA-256 ' + compiled + '\n\nDeclaration types and transitive axioms:\n'),
    verificationCommandLog({ ...run, stdout: JSON.stringify(elidedAudit) }),
  ]);
  await writeFile(path.join(root, 'evidence/build.log'), elidedLog);
  displayed.check.checker.build.log = identity(elidedLog);
  Object.assign(
    displayed.round.files.find(({ relativePath }) => relativePath === 'evidence/build.log')!,
    identity(elidedLog)
  );
  assert.equal((await decide(displayed)).kind, 'full');
  const old = structuredClone(displayed);
  old.checkerSourceSha256 = '0d1ee19ef1a342cc8d6640736bddcf4cbfad7cac3b601e1be0c0fd9d91d05f4d';
  old.round.files[0]!.sha256 = old.checkerSourceSha256;
  assert.deepEqual(await decide(old), { kind: 'export', fingerprint });
  const recent = structuredClone(displayed);
  recent.checkerSourceSha256 = 'f1ce0a09fea2098e5b0d74f7cdc995d1406484e9f8bd5b27411a6228034cdb0a';
  recent.round.files[0]!.sha256 = recent.checkerSourceSha256;
  assert.equal((await decide(recent)).kind, 'full');
  // The driver CH-125565 retired bound its elided receipts to the context too.
  const retired = structuredClone(displayed);
  retired.checkerSourceSha256 = 'a75fffcd1eca78a38d81f60b011460288b59c34959da58538e3921ceac0f91ea';
  retired.round.files[0]!.sha256 = retired.checkerSourceSha256;
  assert.equal((await decide(retired)).kind, 'full');

  const context = Buffer.from(canonicalTransportJson(instanceElision.imports));
  await writeFile(path.join(root, 'INSTANCE-CONTEXT.json'), context, { mode: 0o600 });
  displayed.round.files.push({ relativePath: 'INSTANCE-CONTEXT.json', ...identity(context) });
  assert.deepEqual(await decide(displayed), { kind: 'export', fingerprint });
  recent.round.files.push({ relativePath: 'INSTANCE-CONTEXT.json', ...identity(context) });
  assert.deepEqual(await decide(recent), { kind: 'export', fingerprint });
  await writeFile(path.join(root, 'INSTANCE-CONTEXT.json'), Buffer.from('[]'));
  assert.equal((await decide(displayed)).kind, 'full');
});

test('a Linux compiled tree matches the 2959b5b receipt across conventional build permissions', {
  skip: process.platform !== 'linux',
}, async (t) => {
  // Produced by 2959b5b's Linux hashVerificationTree for these fixture files under umask 022.
  const legacy = '88269d69c6cffa4e17743dabe0bc2fc64c16e1db413da051602721eb8508fa77';
  const root = await mkdtemp(path.join(os.tmpdir(), 'linux-compiled-receipt-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const example = path.join(root, 'Example');
  const main = path.join(root, 'Verification.olean');
  const support = path.join(example, 'Support.olean');
  await mkdir(example, { mode: 0o700 });
  await writeFile(main, 'coldharvest verification fixture\n', { mode: 0o600 });
  await writeFile(support, 'coldharvest support fixture\n', { mode: 0o600 });
  const privateDigest = await hashVerificationTree(root, t.signal);
  assert.notEqual(privateDigest, legacy);
  assert.equal(await matchesLegacyLinuxCompiledTree(root, legacy, t.signal), true);
  assert.equal(await hashVerificationTree(root, t.signal), privateDigest);
  await chmod(support, 0o640);
  assert.equal(await matchesLegacyLinuxCompiledTree(root, legacy, t.signal), false);
  await chmod(support, 0o600);
  await writeFile(support, 'changed compiled proof\n');
  assert.equal(await matchesLegacyLinuxCompiledTree(root, legacy, t.signal), false);
});

test('publication checks legacy Linux receipts, stopped audits and retries of a Mac-verified export', {
  skip: process.platform !== 'linux',
}, async (t) => {
  await promisify(execFile)(
    process.execPath,
    [
      '--experimental-test-module-mocks',
      fileURLToPath(new URL('./fixtures/publication-legacy-replay.mts', import.meta.url)),
    ],
    { signal: t.signal, timeout: process.env.COLDHARVEST_TEST_LEGACY_CORE === '1' ? 150_000 : 30_000 }
  );
});
