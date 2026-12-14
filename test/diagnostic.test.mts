import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { installDiagnostic } from '../src/providers/diagnostic.ts';
const run = promisify(execFile);

async function guardedWorkspace(t: TestContext, bytes: number) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-guard-'));
  t.after(() => fs.rm(base, { force: true, recursive: true }));
  const workspace = path.join(base, 'work'),
    state = path.join(base, 'status');
  await fs.mkdir(workspace);
  await fs.mkdir(state);
  await installDiagnostic(path.join(state, 'status.json'), {
    workspace,
    pinned: 4096,
    workspaceAllowance: bytes,
    sharedRuntime: false,
  });
  return { workspace, helper: path.join(state, 'diagnostic.py') };
}

test('a guard stops a direct writer and its detached descendant, retains the diagnostic, and leaves the next command independent', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const { workspace, helper } = await guardedWorkspace(t, 2048);
  const command = `import os,time
if os.fork()==0:
 os.setsid()
 with open('heartbeat','ab',buffering=0) as f:
  while True: f.write(b'.'); time.sleep(.03)
os.makedirs('proof',exist_ok=True)
with open('proof/fail.txt','wb',buffering=0) as f:
 while True: f.write(b'x'*128); time.sleep(.01)
`;
  await assert.rejects(
    run('python3', ['-I', helper, './proof/fail.txt', '--', 'python3', '-c', command], {
      cwd: workspace,
      timeout: 5000,
    }),
    (error: any) => error.code === 125 && /"proof\/fail.txt", 1,536 bytes/.test(error.stderr)
  );
  const heartbeat = path.join(workspace, 'heartbeat');
  const stopped = (await fs.stat(heartbeat)).size;
  await delay(100);
  assert.equal((await fs.stat(heartbeat)).size, stopped);
  assert.equal((await fs.stat(path.join(workspace, 'proof/fail.txt'))).size, 1536);
  await run('python3', ['-c', "open('certificate','wb').write(b'x'*2048)"], { cwd: workspace });
  assert.equal((await fs.stat(path.join(workspace, 'certificate'))).size, 2048);
  await assert.rejects(
    run('python3', ['-I', helper, '../outside', '--', 'python3', '-c', "open('unexpected','w')"], { cwd: workspace }),
    (error: any) => error.code === 126 && /workspace-relative/.test(error.stderr)
  );
  await assert.rejects(fs.stat(path.join(workspace, 'unexpected')), { code: 'ENOENT' });
});

test('two growing files share the diagnostic allowance', { skip: process.platform !== 'linux' }, async (t) => {
  const { workspace, helper } = await guardedWorkspace(t, 4096);
  const writer = `import time
with open('out','wb',buffering=0) as a, open('errors','wb',buffering=0) as b:
 while True:
  a.write(b'x'*16); b.write(b'x'*16); time.sleep(.01)`;
  await assert.rejects(
    run('python3', ['-I', helper, 'out', '--', 'python3', '-c', writer], { cwd: workspace, timeout: 6000 }),
    (error: any) => error.code === 125 && /aggregate scratch growth/.test(error.stderr)
  );
  const sizes = await Promise.all(
    ['out', 'errors'].map(async (name) => (await fs.stat(path.join(workspace, name))).size)
  );
  assert.ok(sizes[0]! < 3072 && sizes[0]! + sizes[1]! >= 3072 && sizes[0]! + sizes[1]! < 4096);
});

test('a concurrent guard is refused and cancellation stops an adopted writer', {
  skip: process.platform !== 'linux',
  timeout: 10000,
}, async (t) => {
  const { workspace, helper } = await guardedWorkspace(t, 4096);
  const writer = `import os,time
if os.fork()==0:
 os.setsid()
 with open('heartbeat','wb',buffering=0) as f:
  while True: f.write(b'.'); time.sleep(.025)
time.sleep(5)`;
  const guard = spawn('python3', ['-I', helper, 'out', '--', 'python3', '-c', writer], {
    cwd: workspace,
    stdio: 'ignore',
  });
  const exit = new Promise((resolve, reject) => {
    guard.once('error', reject);
    guard.once('exit', resolve);
  });
  t.after(() => {
    if (guard.exitCode === null) guard.kill('SIGTERM');
  });
  const heartbeat = path.join(workspace, 'heartbeat');
  for (let i = 0; i < 100 && !(await fs.stat(heartbeat).catch(() => undefined))?.size; i++) await delay(25);
  assert.ok((await fs.stat(heartbeat)).size);
  await assert.rejects(
    run('python3', ['-I', helper, 'other', '--', 'touch', 'unexpected'], { cwd: workspace }),
    (error: any) => error.code === 126 && /already running/.test(error.stderr)
  );
  await assert.rejects(fs.stat(path.join(workspace, 'unexpected')), { code: 'ENOENT' });
  guard.kill('SIGTERM');
  assert.equal(await exit, 143);
  const size = (await fs.stat(heartbeat)).size;
  await delay(100);
  assert.equal((await fs.stat(heartbeat)).size, size);
});

test('a diagnostic with transient directories can complete successfully', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const { workspace, helper } = await guardedWorkspace(t, 4096);
  const churn = `import os,time
end=time.monotonic()+1
while time.monotonic()<end:
 os.makedirs('temp/nested')
 os.rmdir('temp/nested')
 os.rmdir('temp')`;
  await run('python3', ['-I', helper, 'out', '--', 'python3', '-c', churn], { cwd: workspace, timeout: 5000 });
});

test('a pre-existing output cannot increase the limit on a smaller runtime disk', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const { workspace, helper } = await guardedWorkspace(t, 4096);
  const file = path.join(path.dirname(helper), 'diagnostic.json');
  const runtime = path.join(path.dirname(workspace), 'runtime');
  await fs.mkdir(runtime);
  const config = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...config, runtime, runtimeAllowance: 100 }));
  await fs.writeFile(path.join(workspace, 'out'), Buffer.alloc(80));
  await assert.rejects(
    run('python3', ['-I', helper, 'out', '--', 'touch', 'unexpected'], { cwd: workspace }),
    (error: any) => error.code === 126 && /already at its file-size allowance/.test(error.stderr)
  );
  await assert.rejects(fs.stat(path.join(workspace, 'unexpected')), { code: 'ENOENT' });
});

test('an oversized truncate reports the guarded stop even when the output stays empty', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const { workspace, helper } = await guardedWorkspace(t, 2048);
  const truncate =
    "import os,signal; signal.signal(signal.SIGXFSZ,signal.SIG_DFL); f=open('out','wb'); os.ftruncate(f.fileno(),4096)";
  await assert.rejects(
    run('python3', ['-I', helper, 'out', '--', 'python3', '-c', truncate], { cwd: workspace }),
    (error: any) => error.code === 125 && /Declared output "out", 0 bytes/.test(error.stderr)
  );
  assert.equal((await fs.stat(path.join(workspace, 'out'))).size, 0);
});
