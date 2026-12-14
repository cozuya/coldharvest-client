import fs from 'node:fs/promises';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testProcess } from '../scripts/test-coupled.mts';
import {
  qualificationSteps,
  executeQualificationSteps,
  qualificationProcess,
  qualificationArtifactDirectory,
  qualificationIdentity,
  publishQualificationReceipt,
} from '../scripts/qualify.mts';
const env = {
  COLDHARVEST_TEST_SERVER_ROOT: '/legacy',
  COLDHARVEST_TEST_LAUNCH_SERVER_ROOT: '/launch',
  COLDHARVEST_TEST_SEED_ROOT: '/seed',
  COLDHARVEST_TEST_ARTIFACTS: '/evidence/new',
  COLDHARVEST_TEST_SUITE: 'launch',
  COLDHARVEST_TEST_PACK: '/old/pack',
  COLDHARVEST_TEST_PROFILE: '/old/profile',
};
test('owner qualification dispatches both full suites and scale, retaining only the launch package', async () => {
  const steps = qualificationSteps(env);
  assert.deepEqual(
    steps.map((step) => step.args),
    [
      ['check'],
      ['format:test'],
      ['test:integration'],
      ['test:coupled:harness'],
      ['test:coupled', '--suite', 'go-v1', '--workers', '6'],
      ['test:coupled', '--suite', 'launch', '--workers', '6'],
      ['test:scale'],
      ['format:check'],
    ]
  );
  for (const [index, step] of steps.entries()) {
    assert.equal(step.env.COLDHARVEST_TEST_SERVER_ROOT, index === 5 ? '/launch' : '/legacy');
    assert.equal(step.env.COLDHARVEST_TEST_ARTIFACTS, index === 5 ? '/evidence/new' : undefined);
    assert.equal(step.env.COLDHARVEST_TEST_SUITE, undefined);
    assert.equal(step.env.COLDHARVEST_TEST_PACK, undefined);
    assert.equal(step.env.COLDHARVEST_TEST_PROFILE, undefined);
  }
  let active = false,
    count = 0;
  const results = await executeQualificationSteps(steps, new AbortController().signal, async () => {
    assert.equal(active, false);
    active = true;
    await Promise.resolve();
    count++;
    active = false;
    return 0;
  });
  assert.equal(count, 8);
  assert.equal(results.length, 8);
});
test('qualification refuses missing roots, inherited fixtures, failure and interruption without later dispatch', async () => {
  assert.throws(() => qualificationSteps({ ...env, COLDHARVEST_TEST_LAUNCH_SERVER_ROOT: '' }), /absolute/);
  // #93: the seed root is required up front, not discovered in the launch suite.
  assert.throws(() => qualificationSteps({ ...env, COLDHARVEST_TEST_SEED_ROOT: '' }), /COLDHARVEST_TEST_SEED_ROOT/);
  assert.throws(() => qualificationSteps({ ...env, COLDHARVEST_TEST_SEED_ROOT: 'relative/seed' }), /absolute/);
  assert.throws(() => qualificationSteps({ ...env, COLDHARVEST_TEST_RUN: '/active' }), /active fixture/);
  let calls = 0;
  await assert.rejects(
    executeQualificationSteps(qualificationSteps(env), new AbortController().signal, async () => {
      return ++calls === 2 ? 7 : 0;
    }),
    /format:test.*exit 7/
  );
  assert.equal(calls, 2);
  const cut = new AbortController();
  calls = 0;
  await assert.rejects(
    executeQualificationSteps(qualificationSteps(env), cut.signal, async () => {
      calls++;
      cut.abort(new Error('stop'));
      return 0;
    }),
    /stop/
  );
  assert.equal(calls, 1);
});

test('qualification process runner accepts the native pnpm executable without interpreting it as JavaScript', async () => {
  assert.equal(await testProcess(['--version'], process.env, new AbortController().signal, 'pnpm'), 0);
});

test('qualification canonicalizes a symlinked artifact parent before dispatch and refuses existing/source paths', async (t) => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-qual-path-'));
  t.after(() => fs.rm(scratch, { recursive: true, force: true }));
  const real = await fs.realpath(scratch);
  await fs.mkdir(path.join(real, 'parent'));
  await fs.symlink(path.join(real, 'parent'), path.join(real, 'alias'));
  const requested = path.join(real, 'alias', 'new');
  const canonical = await qualificationArtifactDirectory(requested, ['/legacy', '/launch']);
  assert.equal(canonical, path.join(real, 'parent', 'new'));
  const step = qualificationSteps({ ...env, COLDHARVEST_TEST_ARTIFACTS: canonical }).find((s) =>
    s.args.includes('launch')
  )!;
  assert.equal(step.env.COLDHARVEST_TEST_ARTIFACTS, canonical);
  await assert.rejects(qualificationArtifactDirectory(requested, [real]), /outside/);
  await fs.mkdir(canonical);
  await assert.rejects(qualificationArtifactDirectory(requested, []), /must be new/);
});
test('resource-owning qualification phases launch Node directly and finish delayed cancellation cleanup', {
  timeout: 10000,
}, async (t) => {
  for (const step of qualificationSteps(env)) {
    const command = qualificationProcess(step);
    if (step.args[0] === 'test:coupled' || step.args[0] === 'test:coupled:harness') {
      assert.equal(command.executable, process.execPath);
      assert.equal(command.terminationGraceMs, null);
      assert(
        command.args.includes(
          step.args[0] === 'test:coupled' ? 'scripts/test-coupled.mts' : 'test/harness/coupled.test.mts'
        )
      );
    }
  }
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-qual-signal-'));
  const ready = path.join(scratch, 'ready'),
    cleaned = path.join(scratch, 'cleaned');
  const child = `const fs=require('node:fs');process.on('SIGTERM',()=>{setTimeout(()=>{fs.writeFileSync(${JSON.stringify(cleaned)},'yes');process.exit(0)},150)});fs.writeFileSync(${JSON.stringify(ready)},'yes');setInterval(()=>{},1000)`;
  const cut = new AbortController();
  const result = testProcess(['-e', child], process.env, cut.signal, process.execPath, null);
  t.after(async () => {
    cut.abort();
    await result.catch(() => {});
    await fs.rm(scratch, { recursive: true, force: true });
  });
  const deadline = Date.now() + 3000;
  while (
    !(await fs.access(ready).then(
      () => true,
      () => false
    ))
  ) {
    assert(Date.now() < deadline, 'synthetic owner started');
    await new Promise((r) => setTimeout(r, 10));
  }
  cut.abort();
  assert.equal(await result, 0);
  assert.equal(await fs.readFile(cleaned, 'utf8'), 'yes');
});

test('qualification rejects hidden edited index entries even when git status is empty', async (t) => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-qual-identity-'));
  const root = path.join(scratch, 'repository'),
    empty = path.join(scratch, 'empty-template');
  await fs.mkdir(root);
  await fs.mkdir(empty);
  const config = path.join(scratch, 'empty-config');
  await fs.writeFile(config, '');
  t.after(() => fs.rm(scratch, { recursive: true, force: true }));
  const gitEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TEMPLATE_DIR: empty,
  };
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${empty}`, ...args], {
      cwd: root,
      env: gitEnv,
      encoding: 'utf8',
    }).trim();
  git('init', '-q');
  await fs.writeFile(path.join(root, 'source'), 'original');
  git('add', 'source');
  git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '-qm', 'fixture');
  const clean = qualificationIdentity(root);
  assert.equal(clean.commit, git('rev-parse', 'HEAD'));
  for (const flag of ['assume-unchanged', 'skip-worktree']) {
    git('update-index', `--${flag}`, 'source');
    await fs.writeFile(path.join(root, 'source'), 'edited');
    assert.equal(git('status', '--porcelain'), '');
    assert.throws(() => qualificationIdentity(root), /hidden index entries/);
    await fs.writeFile(path.join(root, 'source'), 'original');
    git('update-index', `--no-${flag}`, 'source');
    assert.deepEqual(qualificationIdentity(root), clean);
  }
});

test('qualification rejects inherited runtime filters, preloads and pnpm node options before dispatch', () => {
  for (const option of ['--test-skip-pattern=.*', '--test-name-pattern=none', '--import=/untrusted/hook'])
    assert.throws(() => qualificationSteps({ ...env, NODE_OPTIONS: option }), /Unset NODE_OPTIONS/);
  assert.throws(
    () => qualificationSteps({ ...env, npm_config_node_options: '--test-skip-pattern=.*' }),
    /Unset NODE_OPTIONS/
  );
});
test('two forwarded SIGINTs still wait for qualification cleanup and exit 130', { timeout: 10000 }, async (t) => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-qual-double-signal-'));
  const ready = path.join(scratch, 'ready'),
    cleaned = path.join(scratch, 'cleaned');
  const module = pathToFileURL(path.resolve('scripts/qualify.mts')).href;
  const script = `import fs from 'node:fs';const keepAlive=setInterval(()=>{},1000);import {withQualificationInterrupt} from ${JSON.stringify(module)};
    await withQualificationInterrupt(async(signal)=>{fs.writeFileSync(${JSON.stringify(ready)},'yes');
      await new Promise(resolve=>signal.addEventListener('abort',()=>setTimeout(()=>{fs.writeFileSync(${JSON.stringify(cleaned)},'yes');resolve()},150),{once:true}));
      signal.throwIfAborted();}).catch(error=>{process.exitCode=error.name==='AbortError'?130:1;}).finally(()=>clearInterval(keepAlive));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' });
  const finished = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGKILL');
    await finished.catch(() => {});
    await fs.rm(scratch, { recursive: true, force: true });
  });
  const deadline = Date.now() + 3000;
  while (
    !(await fs.access(ready).then(
      () => true,
      () => false
    ))
  ) {
    assert(Date.now() < deadline, 'qualification handler started');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  child.kill('SIGINT');
  await new Promise((resolve) => setTimeout(resolve, 10));
  child.kill('SIGINT');
  assert.equal(await finished, 130);
  assert.equal(await fs.readFile(cleaned, 'utf8'), 'yes');
});

test('receipt publication removes an interrupted or failed owned write and preserves an existing receipt', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-qual-receipt-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'synthetic-receipt.json'),
    cut = new AbortController();
  await assert.rejects(
    publishQualificationReceipt(file, { synthetic: true }, cut.signal, async (handle, text) => {
      await handle.writeFile(text);
      cut.abort();
    }),
    { name: 'AbortError' }
  );
  await assert.rejects(fs.access(file), { code: 'ENOENT' });
  await assert.rejects(
    publishQualificationReceipt(file, { synthetic: true }, new AbortController().signal, async (handle) => {
      await handle.writeFile('partial');
      throw new Error('Synthetic write failed');
    }),
    /Synthetic write failed/
  );
  await assert.rejects(fs.access(file), { code: 'ENOENT' });
  await publishQualificationReceipt(file, { synthetic: true }, new AbortController().signal);
  const original = await fs.readFile(file, 'utf8');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  await assert.rejects(publishQualificationReceipt(file, { synthetic: false }, new AbortController().signal), {
    code: 'EEXIST',
  });
  assert.equal(await fs.readFile(file, 'utf8'), original);
});
