import { execFileSync } from 'node:child_process';
import { zstdCompressSync } from 'node:zlib';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { stagingPrefix } from '../src/persistence/atomic-file.ts';
import { citedPaperText, readPaperPdf } from '../src/launch/publish/paper-pdf.ts';
import assert from 'node:assert/strict';
import { createServer, type AddressInfo } from 'node:net';
import { withMacProbeJob } from '../src/providers/codex-sandbox.ts';
import {
  macVerificationProfile,
  withMacVerificationJob,
  lockMacVerification,
  reclaimMacVerificationOverlays,
  redactMacVerificationPaths,
} from '../src/launch/verification-macos.ts';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { NativeProcess } from '../src/providers/process.ts';
import {
  verificationLeanPin,
  verificationDependencies,
  verificationMacLeanPin,
  verificationLeanPinFor,
  verificationMathlibPin,
  verificationPinFiles,
  verificationPinFilesFor,
} from '../src/launch/verification-pins.ts';
import {
  assertVerificationPlatform,
  ensureVerificationToolchain,
  hashVerificationTree,
  installVerificationToolchainFromArchive,
  requireCompleteMathlibCache,
  verificationToolchainRoot,
  writeVerificationPinFiles,
  type VerificationToolchain,
} from '../src/launch/verification-toolchain.ts';
import { checkScratchCompiler } from '../src/launch/verification-scratch.ts';

const hostPin = verificationLeanPinFor(process.platform, process.arch);
const supported = !!hostPin;
const assetKey = !hostPin
  ? ''
  : `lean-${hostPin.version}-${hostPin.platform}-${hostPin.arch}-${hostPin.asset.sha256.slice(0, 12)}`;
async function fixture(t: TestContext) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'ch-lean-install-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'installed');
  const archive = path.join(directory, 'invalid.tar.zst');
  await fs.writeFile(archive, Buffer.from('synthetic archive'));
  return { directory, root, archive };
}

test('verification toolchain paths and support are deterministic', () => {
  assert.equal(assertVerificationPlatform('linux', 'x64'), verificationLeanPin);
  assert.equal(assertVerificationPlatform('darwin', 'arm64'), verificationMacLeanPin);
  const receipt = JSON.parse(verificationPinFilesFor(verificationMacLeanPin)['TOOLCHAIN.json'].toString('utf8'));
  assert.equal(receipt.lean.asset.sha256, verificationMacLeanPin.asset.sha256);
  assert.equal(receipt.lean.platform, 'darwin');
  assert.equal(receipt.mathlib.revision, verificationMathlibPin.revision);
  assert.equal(receipt.memory.method, 'launchd-coalition-sampled-physical-footprint');
  assert.notDeepEqual(
    verificationPinFilesFor(verificationMacLeanPin)['TOOLCHAIN.json'],
    verificationPinFiles['TOOLCHAIN.json']
  );
  for (const [platform, arch] of [
    ['win32', 'x64'],
    ['darwin', 'x64'],
    ['linux', 'arm64'],
  ] as const)
    assert.throws(() => assertVerificationPlatform(platform, arch), { reason: 'unsupported' });
  const home = path.resolve('synthetic-home');
  const data = path.resolve('synthetic-data');
  assert.equal(
    verificationToolchainRoot({ HOME: home, XDG_DATA_HOME: data }),
    path.join(data, 'coldharvest', 'lean-toolchains')
  );
  assert.equal(
    verificationToolchainRoot({ HOME: home, XDG_DATA_HOME: 'relative' }),
    path.join(home, '.local', 'share', 'coldharvest', 'lean-toolchains')
  );
});

test('declining or cancelling consent leaves the install root and archive untouched', {
  skip: !supported,
}, async (t) => {
  const { root, archive } = await fixture(t);
  const abort = new AbortController();
  let prompts = 0;
  const decline = await installVerificationToolchainFromArchive(
    {
      root,
      signal: abort.signal,
      confirm: async (plan) => {
        prompts++;
        assert.equal(plan.lean, verificationLeanPin.version);
        assert.equal(plan.mathlib, verificationMathlibPin.revision);
        assert.equal(plan.directory, path.join(root, assetKey));
        assert.equal(plan.installedGiB, 11);
        return false;
      },
    },
    archive
  );
  assert.equal(decline, null);
  assert.equal(prompts, 1);
  await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
  await assert.rejects(
    installVerificationToolchainFromArchive(
      {
        root,
        signal: abort.signal,
        confirm: async () => {
          abort.abort();
          return true;
        },
      },
      archive
    ),
    { name: 'AbortError' }
  );
  await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
  assert.equal(await fs.readFile(archive, 'utf8'), 'synthetic archive');
});

test('checksum failures and abandoned stages leave the toolchain retryable', { skip: !supported }, async (t) => {
  const { root, archive } = await fixture(t);
  await fs.mkdir(root, { mode: 0o700 });
  const abandoned = path.join(root, `.${assetKey}.install-Ab123Z`);
  const unrelated = path.join(root, `.${assetKey}.install-XYZ321`);
  await fs.mkdir(abandoned, { mode: 0o700 });
  await fs.mkdir(unrelated, { mode: 0o700 });
  await fs.writeFile(path.join(abandoned, 'installation.in-progress'), assetKey);
  await fs.writeFile(path.join(abandoned, 'partial.tar.zst'), 'interrupted candidate');
  await fs.writeFile(path.join(unrelated, 'retained.txt'), 'different local file');
  const options = { root, signal: new AbortController().signal, confirm: async () => true };
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(installVerificationToolchainFromArchive(options, archive), { reason: 'checksum' });
    assert.deepEqual(await fs.readdir(root), [path.basename(unrelated)]);
  }
  assert.equal(await fs.readFile(path.join(unrelated, 'retained.txt'), 'utf8'), 'different local file');
});

test('project pins retain exact bytes and an installed pin change fails closed', { skip: !supported }, async (t) => {
  const { root } = await fixture(t);
  const project = path.join(root, assetKey, 'cache-project');
  await fs.mkdir(project, { mode: 0o700, recursive: true });
  await writeVerificationPinFiles(project);
  await writeVerificationPinFiles(project);
  for (const [name, bytes] of Object.entries(verificationPinFiles))
    assert.deepEqual(await fs.readFile(path.join(project, name)), bytes);
  const manifest = path.join(project, 'lake-manifest.json');
  await fs.writeFile(manifest, '{}\n');
  await assert.rejects(writeVerificationPinFiles(project), { reason: 'conflict' });
  await assert.rejects(
    ensureVerificationToolchain({
      root,
      signal: new AbortController().signal,
      confirm: async () => assert.fail('Changed toolchain prompted'),
    }),
    { reason: 'changed' }
  );
  assert.equal(await fs.readFile(manifest, 'utf8'), '{}\n');
});

test('a linked toolchain root is refused before consent', { skip: !supported }, async (t) => {
  const { directory, root } = await fixture(t);
  const elsewhere = path.join(directory, 'outside');
  await fs.mkdir(elsewhere);
  await fs.symlink(elsewhere, root);
  await assert.rejects(
    ensureVerificationToolchain({
      root,
      signal: new AbortController().signal,
      confirm: async () => assert.fail('Linked root prompted'),
    }),
    { reason: 'unsafe' }
  );
  assert.deepEqual(await fs.readdir(elsewhere), []);
});

test('the cache inventory binds every source, compiled artifact and link', { skip: !supported }, async (t) => {
  const { directory } = await fixture(t);
  const packages = path.join(directory, 'packages');
  const dependency = path.join(packages, 'synthetic');
  const signal = new AbortController().signal;
  await fs.mkdir(dependency, { recursive: true });
  const file = path.join(dependency, 'source.lean');
  const compiled = path.join(dependency, 'source.olean');
  const link = path.join(dependency, 'source-link');
  await fs.writeFile(file, 'source bytes');
  await fs.writeFile(compiled, 'object bytes');
  await fs.symlink('source.lean', link);
  const original = await hashVerificationTree(packages, signal);
  await fs.utimes(file, new Date(0), new Date(0));
  assert.deepEqual(await hashVerificationTree(packages, signal), original);
  await fs.writeFile(file, 'source Bytes');
  assert.notDeepEqual(await hashVerificationTree(packages, signal), original);
  await fs.writeFile(file, 'source bytes');
  await fs.unlink(compiled);
  assert.notDeepEqual(await hashVerificationTree(packages, signal), original);
  await fs.writeFile(compiled, 'object bytes');
  await fs.unlink(link);
  await fs.symlink('source.olean', link);
  assert.notDeepEqual(await hashVerificationTree(packages, signal), original);
  await fs.unlink(link);
  await fs.symlink('source.lean', link);
  assert.deepEqual(await hashVerificationTree(packages, signal), original);
});

test('the pinned cache refuses partial or absent unpack counts', () => {
  assert.doesNotThrow(() =>
    requireCompleteMathlibCache('Using cache from origin\nDecompressed 9031 file(s)\nAlready decompressed 9031 file(s)')
  );
  assert.throws(() => requireCompleteMathlibCache('Decompressed 9030 file(s)\n1 file was not found'), {
    reason: 'incomplete',
  });
  assert.throws(() => requireCompleteMathlibCache('Already decompressed 9031 file(s)'), { reason: 'incomplete' });
});

test('the dependency digest ignores an exact Git index while still binding Git HEAD', {
  skip: !supported,
}, async (t) => {
  const { directory } = await fixture(t);
  const git = path.join(directory, 'dependency', '.git');
  const signal = new AbortController().signal;
  await fs.mkdir(git, { recursive: true });
  const index = path.join(git, 'index');
  const head = path.join(git, 'HEAD');
  await fs.writeFile(index, 'original checkout index');
  await fs.writeFile(head, 'original detached HEAD');
  const excluded = ['dependency/.git/index'];
  const original = await hashVerificationTree(directory, signal, excluded);
  const complete = await hashVerificationTree(directory, signal);
  await fs.writeFile(index, 'refreshed checkout index');
  assert.equal(await hashVerificationTree(directory, signal, excluded), original);
  assert.notEqual(await hashVerificationTree(directory, signal), complete);
  await fs.writeFile(head, 'changed detached HEAD');
  assert.notEqual(await hashVerificationTree(directory, signal, excluded), original);
});

test('opt-in install timeout follows progress on either output stream', { skip: !supported }, async (t) => {
  const { directory } = await fixture(t);
  const signal = new AbortController().signal;
  const command = (program: string) =>
    new NativeProcess({
      binary: process.execPath,
      args: ['-e', program],
      cwd: directory,
      env: {},
      signal,
      timeoutMs: 650,
      idleTimeout: true,
    });
  const active = command(`
    let ticks = 0;
    const timer = setInterval(() => {
      (ticks % 2 === 0 ? process.stdout : process.stderr).write('progress\\n');
      if (++ticks === 10) clearInterval(timer);
    }, 100);
  `);
  active.end();
  await active.done;
  assert.equal(active.failure, null);
  assert.equal(active.exitCode, 0);
  const stalled = command('setInterval(() => {}, 100)');
  stalled.end();
  await stalled.done;
  assert.equal(stalled.failure, 'timeout');
});

test('macOS verification gives Lake a private overlay and denies network and writes to checked sources and pins', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'ch-verification-confinement-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const capture = path.join(root, 'capture');
  const directory = path.join(root, 'pinned');
  const bin = path.join(directory, 'lean', 'bin');
  const packages = path.join(directory, 'packages');
  for (const p of [path.join(project, '.lake', 'packages'), capture, bin, packages])
    await fs.mkdir(p, { recursive: true, mode: 0o700 });
  const evidence = { lean: '', mathlib: '', manifestSha256: '', toolchainSha256: '' };
  const toolchain = { directory, bin, packages, evidence };
  const outside = path.join(root, 'private');
  await fs.writeFile(outside, 'unrelated bytes');
  await fs.writeFile(path.join(project, 'Main.lean'), 'checked source');
  await fs.writeFile(path.join(packages, 'sentinel'), 'pinned dependency');
  const unrelated = path.join(root, 'unrelated');
  await fs.mkdir(path.join(unrelated, 'packages'), { recursive: true });
  await fs.writeFile(path.join(unrelated, 'packages', 'sentinel'), 'unrelated dependency');
  let connected = false;
  const server = createServer((socket) => {
    connected = true;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const script = [
    'set -eu',
    'test "$(cat Main.lean)" = "checked source"',
    'test "$(cat .lake/packages/sentinel)" = "pinned dependency"',
    'printf private-overlay >.lake/packages/sentinel',
    'printf runtime >"$TMPDIR/test"',
    'if /bin/ln "$1/sentinel" .lake/hardlink 2>/dev/null; then exit 15; fi',
    'if (printf change >Main.lean) 2>/dev/null; then exit 11; fi',
    'if (printf change >"$1/sentinel") 2>/dev/null; then exit 12; fi',
    'if /bin/cat "$2" >/dev/null 2>&1; then exit 13; fi',
    'if /bin/cat "/System/Volumes/Data$2" >/dev/null 2>&1; then exit 14; fi',
    'if /usr/bin/stat -f %z "$2" >/dev/null 2>&1; then exit 16; fi',
    'mkdir -p .lake/packages/locked/nested',
    'if /usr/bin/chflags uchg .lake/packages/locked/nested 2>/dev/null; then exit 17; fi',
    'chmod 000 .lake/packages/locked',
    '! /usr/bin/nc -G 1 -z 127.0.0.1 "$3" >/dev/null 2>&1',
  ].join('\n');
  await withMacVerificationJob(
    project,
    null,
    toolchain,
    capture,
    ['/bin/sh', '-c', script, 'fixture', packages, outside, String((server.address() as AddressInfo).port)],
    true,
    16 * 1024 ** 3,
    { unconfirmed: false },
    t.signal,
    async (launch) => {
      const process = new NativeProcess({ ...launch, signal: t.signal, timeoutMs: 15000, keepStderr: true });
      process.end();
      await process.done;
      assert.equal(process.exitCode, 0, process.stderr);
      assert.equal(process.localProcessStopped, true);
      // Model a build that left an alias in the project before exiting.
      await fs.rename(path.join(project, '.lake'), path.join(project, 'previous-build'));
      await fs.symlink(unrelated, path.join(project, '.lake'));
    }
  );
  assert.equal(await fs.readFile(path.join(unrelated, 'packages', 'sentinel'), 'utf8'), 'unrelated dependency');
  assert.equal(connected, false);
  assert.equal(await fs.readFile(path.join(packages, 'sentinel'), 'utf8'), 'pinned dependency');
  assert.ok(!(await fs.readdir(root)).some((entry) => entry.startsWith('.verify-packages-')));
  assert.equal(await fs.readFile(path.join(project, 'Main.lean'), 'utf8'), 'checked source');
});

test('macOS proof compiler checks nested modules with masked scratch parents and no TMPDIR', {
  skip: process.platform !== 'darwin' || !process.env.COLDHARVEST_TEST_LEAN_ROOT,
  timeout: 6 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: process.env.COLDHARVEST_TEST_LEAN_ROOT!,
    confirm: async () => false,
    signal: t.signal,
  });
  assert.ok(toolchain);
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'ch-proof-compiler-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const scratch = path.join(root, 'scratch');
  await fs.mkdir(scratch, { mode: 0o700 });
  const profile =
    macVerificationProfile([scratch, path.dirname(toolchain.bin), toolchain.packages], [scratch]) +
    '\n(deny file-read-metadata (literal ' +
    JSON.stringify(root) +
    '))';
  const args = ['-p', profile];
  const env = { PATH: '/usr/bin:/bin', HOME: scratch };
  await checkScratchCompiler(scratch, toolchain, '/usr/bin/sandbox-exec', args, env, t.signal);
  const run = (file: string) =>
    execFileSync('/usr/bin/sandbox-exec', [...args, '/bin/sh', 'check-lean.sh', file], {
      cwd: scratch,
      env,
      timeout: 30_000,
      stdio: 'pipe',
    });
  assert.throws(() =>
    execFileSync('/usr/bin/sandbox-exec', [...args, './.ch-lean-runtime/bin/lean', '--version'], {
      cwd: scratch,
      env,
      timeout: 30_000,
      stdio: 'pipe',
    })
  );
  await fs.mkdir(path.join(scratch, 'Proof'));
  const helper = path.join(scratch, 'Proof', 'Helper.lean');
  await fs.writeFile(helper, 'module\npublic theorem helper : True := trivial\n');
  run('Proof//Helper.lean');
  await fs.writeFile(
    path.join(scratch, 'Verification.lean'),
    'module\nimport Proof.Helper\nexample : True := helper\n'
  );
  run('Verification.lean');
  await fs.unlink(helper);
  assert.throws(() => run('Proof/Helper.lean'));
  await assert.rejects(fs.stat(path.join(scratch, 'Proof', 'Helper.olean')), { code: 'ENOENT' });
});

test('macOS verification memory limit stops and confirms teardown of the job', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async (t) => {
  await withMacProbeJob(async (solveDirectory) => {
    const process = new NativeProcess({
      binary: '/bin/sleep',
      args: ['20'],
      cwd: '/private/tmp',
      solveDirectory,
      macMemory: { maxBytes: 1024 * 1024, intervalMs: 100 },
      env: { PATH: '/usr/bin:/bin' },
      signal: t.signal,
      timeoutMs: 15000,
    });
    process.end();
    await process.done;
    assert.equal(process.macMemoryExceeded, true);
    assert.equal(process.localProcessStopped, true);
  });
});

test('macOS verification checks disk space before launch and during job growth', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'ch-verification-volume-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const refuse of [true, false]) {
    await withMacProbeJob(async (solveDirectory) => {
      const native = new NativeProcess({
        binary: '/bin/sh',
        args: [
          '-c',
          '/usr/bin/touch started; /bin/dd if=/dev/urandom of=data bs=1048576 count=8 2>/dev/null; /bin/sleep 20',
        ],
        cwd: root,
        solveDirectory,
        macMemory: {
          maxBytes: 1024 ** 3,
          intervalMs: 100,
          disk: { directories: [root], minFreeBytes: refuse ? Number.MAX_SAFE_INTEGER : 0, maxGrowthBytes: 1024 ** 2 },
        },
        env: { PATH: '/usr/bin:/bin' },
        signal: t.signal,
        timeoutMs: 15000,
      });
      native.end();
      await native.done;
      assert.notEqual(native.exitCode, 0);
      assert.notEqual(native.failure, 'timeout');
      assert.equal(native.localProcessStopped, true);
      assert.equal(native.macDiskLimit, refuse ? 'free_space' : 'growth');
      if (refuse) await assert.rejects(fs.lstat(path.join(root, 'started')), { code: 'ENOENT' });
      else assert.ok((await fs.lstat(path.join(root, 'started'))).isFile());
    });
  }
});

test('macOS verification goes on while another program writes to the same disk (CH-224613)', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'ch-verification-volume-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const own = path.join(root, 'own');
  await fs.mkdir(own);
  await withMacProbeJob(async (solveDirectory) => {
    const native = new NativeProcess({
      binary: '/bin/sh',
      args: ['-c', '/usr/bin/touch started; /bin/sleep 6; /usr/bin/touch finished'],
      cwd: own,
      solveDirectory,
      macMemory: {
        maxBytes: 1024 ** 3,
        intervalMs: 100,
        disk: { directories: [own], minFreeBytes: 0, maxGrowthBytes: 1024 ** 2 },
      },
      env: { PATH: '/usr/bin:/bin' },
      signal: t.signal,
      timeoutMs: 20000,
    });
    native.end();
    let ended = false;
    void native.done.finally(() => (ended = true));
    while (!ended && !(await fs.lstat(path.join(own, 'started')).catch(() => null))) await setTimeout(50);
    // Beside the job's directory, on its volume, and far past what the job itself may write.
    for (let part = 0; part < 4; part++)
      await fs.writeFile(path.join(root, 'other-' + part), randomBytes(16 * 1024 ** 2));
    await native.done;
    assert.equal(native.macDiskLimit, null);
    assert.equal(native.exitCode, 0);
    assert.equal(native.localProcessStopped, true);
    assert.ok((await fs.lstat(path.join(own, 'finished'))).isFile());
  });
});

test('macOS verification holds a retained check until its previous grant is settled', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const { directory } = await fixture(t);
  const root = await fs.realpath(directory);
  const parent = await fs.mkdtemp(path.join(root, 'private-grant-'));
  const grant = path.join(parent, 'verification.grant');
  const record = path.join(root, 'verification-job.json');
  const recovery = '.verification-grant-' + randomUUID();
  const owner = path.join(root, recovery + '.owner');
  const scratch = await fs.mkdtemp(path.join(root, 'lean-check-'));
  const scratchIdentity = await fs.lstat(scratch);
  await fs.writeFile(grant, '', { mode: 0o600 });
  await fs.writeFile(owner, 'unreadable binding', { mode: 0o600 });
  const { dev, ino } = await fs.lstat(parent);
  await fs.writeFile(
    record,
    JSON.stringify({
      grant,
      dev,
      ino,
      recovery,
      scratch: { path: scratch, dev: scratchIdentity.dev, ino: scratchIdentity.ino },
    }),
    { mode: 0o600 }
  );
  const staged = path.join(root, stagingPrefix(path.basename(record)) + randomUUID() + '.tmp');
  await fs.link(record, staged);
  assert.equal(await lockMacVerification(root), null);
  await assert.rejects(fs.lstat(grant), { code: 'ENOENT' });
  await assert.rejects(fs.lstat(staged), { code: 'ENOENT' });
  assert.ok((await fs.lstat(record)).isFile());
  await fs.rename(parent, path.join(root, 'moved'));
  assert.equal(await lockMacVerification(root), null);
  assert.ok((await fs.lstat(scratch)).isDirectory());
  await fs.unlink(owner);
  const release = await lockMacVerification(root);
  assert.ok(release);
  try {
    await assert.rejects(fs.lstat(record), { code: 'ENOENT' });
    await assert.rejects(fs.lstat(scratch), { code: 'ENOENT' });
    assert.equal(await lockMacVerification(root), null);
  } finally {
    await release();
  }
});

test('offline macOS fixture installs and reopens a verified archive and dependency tree', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async (t) => {
  const { directory, root, archive } = await fixture(t);
  const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
  const fixtureRelease = path.join(directory, 'release');
  const pin = { ...verificationMacLeanPin, files: { ...verificationMacLeanPin.files } };
  for (const name of Object.keys(pin.files) as (keyof typeof pin.files)[]) {
    const binary = name.startsWith('bin/');
    const bytes = binary ? '#!/bin/sh\nprintf "%s\n" ' + pin.commit + '\n' : name;
    const destination = path.join(fixtureRelease, pin.directory, name);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, bytes, { mode: binary ? 0o700 : 0o600 });
    pin.files[name] = digest(bytes);
  }
  const compressed = zstdCompressSync(execFileSync('/usr/bin/tar', ['-cf', '-', '-C', fixtureRelease, pin.directory]));
  await fs.writeFile(archive, compressed);
  pin.asset = { ...pin.asset, sha256: digest(compressed), byteLength: compressed.length };
  let acquisitions = 0;
  const cache = Buffer.from('offline compiled-cache fixture');
  const fake = {
    pin,
    cacheSha256: digest(cache),
    async prepareMathlib(tool: VerificationToolchain) {
      acquisitions++;
      const project = path.dirname(path.dirname(tool.packages));
      await fs.mkdir(tool.packages, { recursive: true });
      await writeVerificationPinFiles(project, pin);
      for (const dependency of verificationDependencies) {
        const git = path.join(tool.packages, dependency.name, '.git');
        await fs.mkdir(git, { recursive: true });
        await fs.writeFile(path.join(git, 'HEAD'), dependency.rev + '\n');
      }
      const sentinel = path.join(tool.packages, verificationMathlibPin.cacheFile);
      await fs.mkdir(path.dirname(sentinel), { recursive: true });
      await fs.writeFile(sentinel, cache);
    },
  };
  const first = await installVerificationToolchainFromArchive(
    { root, signal: t.signal, confirm: async () => true },
    archive,
    fake
  );
  assert.equal(first?.pin?.asset.sha256, pin.asset.sha256);
  assert.ok(first);
  assert.deepEqual(await fs.readFile(path.join(first.packages, verificationMathlibPin.cacheFile)), cache);
  const assetKey = path.basename(first.directory);
  const abandoned = await fs.mkdtemp(path.join(root, '.' + assetKey + '.install-'));
  await fs.writeFile(path.join(abandoned, 'installation.in-progress'), assetKey, { mode: 0o600 });
  const second = await installVerificationToolchainFromArchive(
    { root, signal: t.signal, confirm: async () => assert.fail('Reuse must not prompt.') },
    archive,
    fake
  );
  assert.deepEqual(second, first);
  assert.equal(acquisitions, 1);
  await assert.rejects(fs.lstat(abandoned), { code: 'ENOENT' });
});

test('macOS reads an offline PDF theorem citation with confined PDFKit', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async (t) => {
  const stream = 'BT /F1 12 Tf 72 700 Td (A local theorem) Tj 0 -48 Td (Alice Example) Tj 0 -48 Td (Abstract) Tj ET\n';
  const contacts = [
    'BT /F1 3 Tf 72 700 Td 8 TL',
    ...Array.from(
      { length: 64 },
      (_, line) => '(' + (line === 31 ? 'alice@example.edu.au ' : '') + 'filler '.repeat(36) + ') Tj T*'
    ),
    '(footer@example.edu.au) Tj ET\n',
  ].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >>',
    '<< /Length ' + contacts.length + ' >>\nstream\n' + contacts + 'endstream',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const [i, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += i + 1 + ' 0 obj\n' + object + '\nendobj\n';
  }
  const xref = pdf.length;
  pdf += 'xref\n0 8\n0000000000 65535 f \n';
  for (const offset of offsets) pdf += String(offset).padStart(10, '0') + ' 00000 n \n';
  pdf += 'trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  const bytes = Buffer.from(pdf);
  assert.match(await citedPaperText(bytes, t.signal), /A local theorem\s+Alice Example\s+Abstract\s*\f/u);
  const paper = await readPaperPdf(bytes, t.signal);
  assert.match(paper.text, /A local theorem\n\nAlice Example\n\nAbstract/u);
  assert.match(paper.contacts ?? '', /footer@example\.edu\.au/);
  assert.doesNotMatch(paper.contacts ?? '', /alice@example\.edu(?!\.au)\b/);
});

test('macOS public diagnostics preserve staged names and remove host paths', () => {
  const path = '/private/var/folders/verification/build space';
  const output = redactMacVerificationPaths(
    path +
      '/Main.lean:7: error\n' +
      '/System/Volumes/Data' +
      path +
      '/Helper.lean\n' +
      path.replace('/private', '') +
      '/Verification.lean\n' +
      'tried /Users/local-participant/path/lib.olean\n' +
      'cannot open "/Volumes/External Disk/Private Projects/tool": denied\n' +
      'compiler -I/Users/local-participant/include\n' +
      'linker -L/Volumes/SDK/lib\n' +
      "⊢ (a + b)/2 = c ∧ d\nunexpected token '/'",
    [[path, '/work']]
  );
  assert.equal(
    output,
    '/work/Main.lean:7: error\n/work/Helper.lean\n/work/Verification.lean\ntried <host path>\ncannot open "<host path>": denied\n' +
      "compiler -I<host path>\nlinker -L<host path>\n⊢ (a + b)/2 = c ∧ d\nunexpected token '/'"
  );
});

test('macOS verification reclaims only identified, settled package overlays', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const { root: fixtureRoot } = await fixture(t);
  await fs.mkdir(fixtureRoot, { mode: 0o700 });
  const root = await fs.realpath(fixtureRoot);
  const abandoned = await fs.mkdtemp(path.join(root, '.verify-packages-'));
  const unknown = await fs.mkdtemp(path.join(root, '.verify-packages-'));
  const { dev, ino } = await fs.lstat(abandoned);
  await fs.writeFile(path.join(abandoned, 'verification-overlay.json'), JSON.stringify({ dev, ino }));
  await fs.writeFile(path.join(abandoned, 'verification.grant'), '');
  await fs.writeFile(path.join(unknown, 'verification-overlay.json'), JSON.stringify({ dev, ino }));
  await reclaimMacVerificationOverlays(root, t.signal);
  await assert.rejects(fs.lstat(abandoned), { code: 'ENOENT' });
  assert.ok((await fs.lstat(unknown)).isDirectory());
});
