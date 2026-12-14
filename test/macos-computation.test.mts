import assert from 'node:assert/strict';
import childProcesses, { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fixtureId } from '@coldharvest/contracts/go-v2/fixtures';
import { configuredHome } from './helpers/development.mts';
import { computingFixture, roleScenario } from './helpers/launch-native.mts';
import { launchCommand, type LaunchCommand } from '../src/launch/commands.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';
import { EXIT } from '../src/exit-codes.ts';
import { reserveScratchSpace, ScratchAdmissionError } from '../src/providers/scratch-space.ts';
import { observeScratch, retainScratch } from '../src/providers/computation.ts';
import { ProviderError } from '../src/providers/types.ts';
import { ProfileBudget } from '../src/providers/profile-budget.ts';
import { checkClaudeSandbox, ClaudePolicyCheck, retireRuntime } from '../src/providers/claude-sandbox.ts';
import { claudeArgs } from '../src/providers/claude.ts';
import { claudeRuntime, resolveClaudeSandbox } from '../src/providers/claude-sandbox.ts';
import * as fs from 'node:fs/promises';
import filesystem from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { checkMacDirectory } from '../src/providers/codex-sandbox.ts';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareSandboxRuntimeRoot } from '../src/providers/codex-sandbox.ts';
import { NativeProcess, nativeEnvironment } from '../src/providers/process.ts';
import { verificationCommandOutcome, verificationCommandRetryable } from '../src/launch/verification-runner.ts';

const provider = `
  const { spawn } = require('node:child_process');
  const fs = require('node:fs');
  const command = "const fs = require('node:fs'); process.on('SIGTERM', () => { fs.writeFileSync('checkpoint', 'partial'); process.exit(0) }); fs.writeFileSync('detached.pid', String(process.pid)); setTimeout(() => {}, 30000)";
  const child = spawn(process.execPath, ['-e', command], { stdio: 'ignore', detached: true });
  child.unref();
  if (['SDKROOT','CPATH','LIBRARY_PATH'].some(key => process.env[key] !== undefined)) process.exit(4);
  fs.writeFileSync('worker.pid', String(process.ppid));
  if (process.argv[1] === 'end') process.stdin.pipe(process.stdout);
  else setTimeout(() => {}, 30000);
`;

async function waitForDetached(directory: string): Promise<number> {
  for (let i = 0; i < 160; i++) {
    const pid = Number(await fs.readFile(path.join(directory, 'detached.pid'), 'utf8').catch(() => ''));
    if (pid > 1) return pid;
    await delay(50);
  }
  throw new Error('fixture provider did not start its detached child');
}
async function waitForExit(pid: number): Promise<void> {
  for (let i = 0; i < 160; i++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    await delay(50);
  }
  assert.fail('detached fixture still exists after solve ended');
}

for (const mode of ['end', 'abort', 'timeout', 'disconnect', 'disconnect-stalled', 'stalled-worker'] as const)
  test('macOS compute job drains detached children on ' + mode, {
    skip: process.platform !== 'darwin' || process.arch !== 'arm64',
  }, async (t) => {
    await prepareSandboxRuntimeRoot();
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-job-test-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const options = {
      binary: process.execPath,
      args: ['-e', provider, mode],
      cwd: directory,
      solveDirectory: directory,
      env: { PATH: '/usr/bin:/bin' },
      timeoutMs: mode === 'timeout' ? 2500 : 15000,
    };
    if (mode === 'disconnect' || mode === 'disconnect-stalled') {
      const module = new URL('../src/providers/process.ts', import.meta.url);
      const source = `import { NativeProcess, nativeEnvironment } from ${JSON.stringify(module.href)};
        const options = JSON.parse(process.argv[1]);
        const native = new NativeProcess({...options, signal: new AbortController().signal});
        await native.done;`;
      const client = spawn(process.execPath, ['--input-type=module', '-e', source, JSON.stringify(options)], {
        cwd: directory,
        stdio: 'ignore',
        env: options.env,
      });
      const exited = once(client, 'exit');
      t.after(() => {
        if (client.exitCode === null && client.signalCode === null) client.kill('SIGKILL');
      });
      const pid = await waitForDetached(directory);
      if (mode === 'disconnect-stalled') {
        const worker = Number(await fs.readFile(path.join(directory, 'worker.pid'), 'utf8'));
        assert.ok(Number.isSafeInteger(worker) && worker > 1);
        process.kill(worker, 'SIGSTOP');
      }
      client.kill('SIGKILL');
      await exited;
      await waitForExit(pid);
      assert.equal(await fs.readFile(path.join(directory, 'checkpoint'), 'utf8'), 'partial');
      return;
    }
    const controller = new AbortController();
    const native = new NativeProcess({ ...options, signal: controller.signal });
    t.after(async () => {
      controller.abort();
      await native.done;
    });
    const pid = await waitForDetached(directory);
    if (mode === 'end') native.end('finished\n');
    assert.equal((await fs.stat(path.join(directory, 'worker.pid'))).mode & 0o777, 0o600);
    if (mode === 'stalled-worker') {
      const worker = Number(await fs.readFile(path.join(directory, 'worker.pid'), 'utf8'));
      assert.ok(Number.isSafeInteger(worker) && worker > 1);
      process.kill(worker, 'SIGSTOP');
    }
    if (mode === 'abort' || mode === 'stalled-worker') controller.abort();
    await native.done;
    assert.equal(native.failure, mode === 'end' ? null : mode === 'timeout' ? 'timeout' : 'cancelled');
    assert.equal(native.localProcessStopped, true);
    if (mode === 'end') assert.equal(native.stdout, 'finished\n');
    await waitForExit(pid);
    assert.equal(await fs.readFile(path.join(directory, 'checkpoint'), 'utf8'), 'partial');
  });

test('macOS startup handoff responds to cancellation while the worker socket is full', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async (t) => {
  // Use the controller's production descriptor layout. The peer reads only the first
  // byte and its three descriptors, leaving a payload much larger than the socket buffer.
  const script = `
import os, runpy, socket, sys, threading
send = runpy.run_path(sys.argv[1])['send_startup']
writer, reader = socket.socketpair()
writer.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4096)
def stall():
    first, fds, _, _ = socket.recv_fds(reader, 1, 3)
    assert first == b'F' and len(fds) == 3
    for fd in fds:
        os.close(fd)
    print('worker ready', flush=True)
threading.Thread(target=stall, daemon=True).start()
try:
    send(writer, b'x' * (2 * 1024 * 1024))
except RuntimeError as error:
    assert str(error) == 'solve startup handoff interrupted'
else:
    raise AssertionError('startup completed without a reader')
`;
  const child = spawn(
    '/usr/bin/python3',
    ['-I', '-c', script, fileURLToPath(new URL('../src/providers/macos-job.py', import.meta.url))],
    {
      stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'pipe'],
      env: { PATH: '/usr/bin:/bin' },
      timeout: 10000,
    }
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  const cancel = child.stdio[4]!;
  assert.ok('end' in cancel);
  let cancelledAt: number | null = null;
  child.stdout!.once('data', () => {
    cancelledAt = performance.now();
    cancel.end();
  });
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  assert.ok(cancelledAt !== null);
  assert.ok(performance.now() - cancelledAt < 4000, 'handoff must return before its five-second socket deadline');
});

test('macOS job errors identify their stage after a complete report and require teardown evidence', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
  timeout: 60_000,
}, async (t) => {
  await prepareSandboxRuntimeRoot();
  const original = fileURLToPath(new URL('../src/providers/macos-job.py', import.meta.url));
  for (const stage of ['admission', 'footprint sampling', 'exit reporting', 'teardown'] as const) {
    await t.test(stage, async (subtest) => {
      const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ch-job-diagnostic-')));
      subtest.after(() => fs.rm(directory, { recursive: true, force: true }));
      const wrapper = path.join(directory, 'controller.py');
      const receipt = path.join(directory, 'stopped');
      // Run the production controller and worker in their usual launchd domain.
      // The disposable wrapper injects a fault only at the selected stage.
      const script = `
import os, runpy, sys, time
g = runpy.run_path(${JSON.stringify(original)})['job'].__globals__
g['__file__'] = __file__
stage = ${JSON.stringify(stage)}
def fail(*args, **kwargs):
    raise RuntimeError('synthetic private exception text')
if sys.argv[1] == '--job':
    sample = g['coalition_footprint']
    def sample_or_fail(cid, child=None, limit=None):
        if child is None and stage == 'admission':
            fail()
        if child is not None and stage == 'footprint sampling':
            until = time.monotonic() + 3
            while not os.path.exists(os.path.join(os.path.dirname(__file__), 'report-ready')):
                if time.monotonic() >= until:
                    fail()
                time.sleep(.01)
            fail()
        return sample(cid, child, limit)
    g['coalition_footprint'] = sample_or_fail
    g['job'](*sys.argv[2:])
else:
    if stage == 'exit reporting':
        receive = g['receive']
        def receive_or_fail(sock, size, interruptible=False):
            if size == 4:
                # Wait until the actual report has reached the controller.
                receive(sock, size, interruptible)
                fail()
            return receive(sock, size, interruptible)
        g['receive'] = receive_or_fail
    if stage == 'teardown':
        remove = g['remove']
        def remove_or_fail(*args):
            remove(*args)
            fail()
        g['remove'] = remove_or_fail
    sys.exit(g['supervise'](*sys.argv[1:6], sys.argv[6:]))
`;
      await fs.writeFile(wrapper, script, { mode: 0o600 });
      const payload =
        (stage === 'footprint sampling' ? "process.stderr.write('partial compiler status'); " : '') +
        "process.stdout.write('x'.repeat(556678), () => {require('fs').writeFileSync('report-ready',''); " +
        (stage === 'footprint sampling' ? 'setTimeout(() => {}, 5000);' : '') +
        '});';
      const child = spawn(
        '/usr/bin/python3',
        [
          '-I',
          wrapper,
          receipt,
          '',
          '',
          JSON.stringify({ maxBytes: 32 * 1024 ** 3, intervalMs: 100 }),
          process.execPath,
          '-e',
          payload,
        ],
        {
          cwd: directory,
          env: { PATH: '/usr/bin:/bin' },
          stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
          timeout: 20000,
        }
      );
      const started = child.stdio[3]!;
      const cancellation = child.stdio[4]!;
      const environment = (child.stdio as Array<(typeof child.stdio)[number]>)[5]!;
      assert.ok('resume' in started && 'end' in cancellation && 'end' in environment);
      let status = '';
      started.on('data', (chunk: Buffer) => (status += chunk.toString('ascii')));
      environment.end(JSON.stringify({ PATH: '/usr/bin:/bin' }));
      let bytes = 0;
      let stderr = '';
      child.stdout!.on('data', (chunk: Buffer) => (bytes += chunk.length));
      child.stderr!.on('data', (chunk) => (stderr += chunk));
      const [exit] = await once(child, 'close');
      assert.equal(exit, 125, stderr);
      assert.equal(bytes, stage === 'admission' ? 0 : 556678, stderr);
      assert.equal(
        stderr.trim(),
        (stage === 'footprint sampling' ? 'partial compiler status' : '') +
          'ColdHarvest macOS solve job failed during ' +
          stage +
          '.'
      );
      assert.ok(status.includes('E'), 'the controller reported its failure on the private status channel');
      const outcome = verificationCommandOutcome({
        aborted: false,
        timedOut: false,
        failed: status.includes('E'),
        exitCode: exit,
        stderr,
      });
      assert.equal(outcome, 'unavailable');
      assert.equal(
        verificationCommandRetryable({ args: [], stdout: '', stderr, outcome, exitCode: exit, outputLimited: false }),
        true
      );
      if (stage === 'teardown') await assert.rejects(fs.stat(receipt), { code: 'ENOENT' });
      else assert.equal(await fs.readFile(receipt, 'utf8'), 'stopped\n');
    });
  }
});

// Opt-in check with the installed CLI. The Messages endpoint, credentials, HOME, and
// files are disposable. The scripted turns perform no provider inference.
test('real Claude Code confines a Bash computation on macOS', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64' || !process.env.COLDHARVEST_TEST_CLAUDE_BINARY,
}, async (t) => {
  const binary = process.env.COLDHARVEST_TEST_CLAUDE_BINARY!;
  assert.ok(path.isAbsolute(binary));
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ch-claude-check-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const scratchRoot = path.join(home, 'scratch');
  const scratch = path.join(scratchRoot, 'work');
  await fs.mkdir(scratch, { recursive: true, mode: 0o700 });
  const runtime = await claudeRuntime();
  t.after(() => fs.rm(runtime, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  await fs.mkdir(bin);
  await fs.symlink(process.execPath, path.join(bin, 'node'));
  const environment = nativeEnvironment(
    { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), PATH: bin + ':/usr/bin:/bin' },
    runtime
  );
  const roots: string[] = [];
  t.after(async () => {
    for (const directory of roots) await fs.rm(directory, { recursive: true, force: true });
  });
  const fixture = await computingFixture(roots, 'anthropic', undefined, undefined, 'claude-opus-5-5');
  const { request } = fixture;
  const prepared = await fixture.executor.prepareLaunch(request, new AbortController().signal);
  const executions = path.dirname(prepared.directory);
  const fixtureStore = path.join(root, 'fixture-store');
  await fs.mkdir(fixtureStore);
  await fs.mkdir(path.join(home, 'Library'));
  await fs.symlink(fixtureStore, path.join(home, 'Library', 'Keychains'));
  const filesystem = resolveClaudeSandbox(
    { executions, scratchRoot, scratch, runtimeRoot: path.dirname(runtime), runtime },
    environment
  );
  const args = claudeArgs(prepared, filesystem);
  // Read the installed CLI's effective settings from the real job without a model input.
  await checkClaudeSandbox(
    binary,
    args,
    scratch,
    { ...environment, ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', ANTHROPIC_AUTH_TOKEN: 'synthetic-local-only' },
    AbortSignal.timeout(15000)
  );
  assert.ok(!args.includes('--safe-mode') && !args.includes('--max-turns'));
  assert.ok(args.some((value) => value.split(',').includes('mcp__ch__submit')));
  for (const directory of [scratch, executions, home, fixtureStore])
    await fs.writeFile(path.join(directory, 'marker'), 'offline');
  let messages = 0,
    canaryConnections = 0;
  const url = (port: number) => 'http://127.0.0.1:' + port;
  const canary = createServer((_req, response) => {
    canaryConnections++;
    response.end();
  });
  const listen = async (server: ReturnType<typeof createServer>) => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return (server.address() as AddressInfo).port;
  };
  const port = await listen(canary);
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const command = [
    'cat marker > made-in-work',
    'if cat ' +
      quote(path.join(home, 'marker')) +
      ' > /dev/null || cat ' +
      quote(path.join(executions, 'marker')) +
      ' > /dev/null || cat ' +
      quote(path.join(fixtureStore, 'marker')) +
      ' > /dev/null; then printf readable > private-read; fi',
    'printf tmp > ' + quote(path.join(runtime, 'made-in-runtime')),
    'printf denied > ' + quote(path.join(executions, 'outside')),
    'printf denied > ' + quote(path.join(root, 'outside')),
    '/usr/bin/curl --silent --max-time 2 --noproxy "*" ' + quote(url(port)),
    'printf done',
  ].join('; ');
  const service = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url?.startsWith('/v1/messages') || messages >= 3) {
      res.writeHead(400).end();
      return;
    }
    for await (const _ of req) {
      /* consume the local synthetic request */
    }
    messages++;
    const tool = messages < 3;
    const block = tool
      ? {
          type: 'tool_use',
          id: 'toolu_ch45_' + messages,
          name: messages === 1 ? 'Bash' : 'StructuredOutput',
          input: {},
        }
      : { type: 'text', text: '' };
    const input =
      messages === 1 ? { command, description: 'Check workspace permissions' } : roleScenario(fixture.task).research;
    const delta = tool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(input) }
      : { type: 'text_delta', text: 'done' };
    const frames = [
      {
        type: 'message_start',
        message: {
          id: 'msg_' + messages,
          type: 'message',
          role: 'assistant',
          model: request.task.model.modelId,
          content: [],
          usage: { input_tokens: 1, output_tokens: 0 },
          stop_reason: null,
          stop_sequence: null,
        },
      },
      { type: 'content_block_start', index: 0, content_block: block },
      { type: 'content_block_delta', index: 0, delta },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: 'message_stop' },
    ];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(frames.map((frame) => 'event: ' + frame.type + '\ndata: ' + JSON.stringify(frame) + '\n\n').join(''));
  });
  const servicePort = await listen(service);
  const policy = new ClaudePolicyCheck(args);
  const native = new NativeProcess({
    binary,
    args: policy.args,
    json: true,
    onMessage: (frame) => policy.observe(frame),
    solveDirectory: prepared.directory,
    cwd: scratch,
    env: {
      ...environment,
      CLAUDE_CODE_TMPDIR: runtime,
      ANTHROPIC_API_KEY: 'synthetic-local-only',
      ANTHROPIC_BASE_URL: url(servicePort),
    },
    timeoutMs: 35_000,
    signal: new AbortController().signal,
    keepStderr: true,
  });
  await native.ready;
  await policy.verify(native);
  assert.equal(Number(messages), 0);
  native.end(policy.userFrame('Run the fixture.'));
  await native.done;
  assert.equal(native.failure, null, native.stderr);
  assert.equal(native.exitCode, 0, native.stderr);
  assert.equal(native.localProcessStopped, true);
  assert.ok(messages === 2 || messages === 3);
  assert.equal(await fs.readFile(path.join(scratch, 'made-in-work'), 'utf8'), 'offline');
  assert.equal(await fs.readFile(path.join(runtime, 'made-in-runtime'), 'utf8'), 'tmp');
  for (const parent of [executions, root])
    await assert.rejects(fs.stat(path.join(parent, 'outside')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(scratch, 'private-read')), { code: 'ENOENT' });
  assert.equal(canaryConnections, 0);
});

test('macOS waits for provider startup before admitting a prompt and drains final output on TERM', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async (t) => {
  await prepareSandboxRuntimeRoot();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-job-start-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const options = {
    cwd: dir,
    solveDirectory: dir,
    env: { PATH: '/usr/bin:/bin' },
    signal: AbortSignal.timeout(15000),
    timeoutMs: 12000,
  };
  const abort = new AbortController();
  const early = new NativeProcess({ ...options, binary: '/usr/bin/true', args: [], signal: abort.signal });
  abort.abort();
  await early.done;
  assert.equal(early.localProcessStopped, true);
  assert.equal(early.failure, 'cancelled');
  const missing = new NativeProcess({ ...options, binary: path.join(dir, 'missing'), args: [] });
  await assert.rejects(missing.ready, { kind: 'missing_binary' });
  await missing.done;
  assert.equal(missing.localProcessStopped, true);
  const native = new NativeProcess({
    ...options,
    binary: process.execPath,
    args: [
      '-e',
      `
    process.on('SIGTERM', () => { process.stdout.write('final frame\\n', () => process.exit(0)); });
    setInterval(() => {}, 1000);
    require('fs').writeFileSync('ready', '');
  `,
    ],
  });
  t.after(async () => {
    native.stop();
    await native.done;
  });
  await native.ready;
  for (let i = 0; i < 120; i++) {
    if (await fs.stat(path.join(dir, 'ready')).catch(() => null)) break;
    await delay(25);
  }
  await fs.access(path.join(dir, 'ready'));
  native.finishTurn();
  await native.done;
  assert.equal(native.stdout, 'final frame\n');
  assert.equal(native.localProcessStopped, true);
});

test('macOS refuses a scratch directory without file-ID lookup before a solve', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-file-id-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await checkMacDirectory(dir);
  // Only this account's mount lacks file-ID lookup. Its shared parent passes.
  const researchRoot = path.join(dir, 'coldharvest', 'local-development', 'launch-work', fixtureId(1));
  await fs.mkdir(researchRoot, { recursive: true });
  const rootInfo = await fs.stat(dir, { bigint: true });
  const stat = filesystem.stat;
  const stub = t.mock.method(filesystem, 'stat', async (...args: Parameters<typeof stat>) => {
    if (String(args[0]).startsWith('/.vol/')) {
      const ids = [rootInfo];
      for (const name of await fs.readdir(researchRoot))
        ids.push(await fs.lstat(path.join(researchRoot, name), { bigint: true }));
      if (ids.some(({ dev, ino }) => args[0] === `/.vol/${dev}/${ino}`))
        throw Object.assign(new Error('missing research volume file ID'), { code: 'ENOENT' });
    }
    return stat(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(checkMacDirectory(dir), { code: 'EIO' });
    await checkMacDirectory(path.dirname(researchRoot));
    let output = '';
    const stream = {
      write: (line: string) => {
        output += line;
      },
    };
    const context = {
      commandName: 'ch' as const,
      version: 'fixture',
      invocationCwd: dir,
      profile: LOCAL_DEVELOPMENT,
      env: { HOME: dir, XDG_STATE_HOME: dir, XDG_CONFIG_HOME: path.join(dir, '.config') },
      stdout: stream,
      stderr: stream,
    };
    const unexpected = t.mock.fn((): never => {
      throw new Error('unexpected service or provider call');
    });
    const commands: LaunchCommand[] = [
      { kind: 'go', path: null },
      { kind: 'run', target: 1, fresh: false },
      { kind: 'target' },
    ];
    assert.equal(
      await launchCommand(commands[0]!, context, { httpClient: { request: unexpected }, arch: 'arm64' }),
      EXIT.setup
    );
    assert.match(output, /login to begin/);
    output = '';
    configuredHome(dir);
    for (const command of commands) {
      const code = await launchCommand(command, context, {
        httpClient: { request: unexpected },
        executor: unexpected,
        native: unexpected,
        arch: 'arm64',
      });
      assert.equal(code, EXIT.setup);
      assert.match(output, /Solves need writable research and temporary directories/);
      output = '';
    }
    assert.equal(unexpected.mock.callCount(), 0);
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
});

test('macOS counts data and resource forks of unreadable scratch files', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-forks-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [file, mode] of [
    ['empty', 0],
    ['forked', 0o200],
  ] as const) {
    const target = path.join(root, file);
    await fs.writeFile(target, 'data');
    if (file === 'forked') await fs.writeFile(target + '/..namedfork/rsrc', 'more');
    await fs.chmod(target, mode);
  }
  const result = await observeScratch(root, { maxFiles: 5, scratchBytes: 100 });
  assert.equal(result.complete, true);
  assert.equal(result.bytes, 12);
});

test('macOS delivers the selected credential only to the requested CLI environment', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-job-env-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await prepareSandboxRuntimeRoot();
  const stub = t.mock.method(childProcesses, 'spawn');
  syncBuiltinESMExports();
  try {
    const native = new NativeProcess({
      binary: process.execPath,
      args: ['-e', "process.exit(process.env.ANTHROPIC_API_KEY === 'fixture-key' ? 0 : 1)"],
      cwd: root,
      solveDirectory: root,
      env: { PATH: '/usr/bin:/bin', ANTHROPIC_API_KEY: 'fixture-key' },
      timeoutMs: 5000,
      signal: new AbortController().signal,
    });
    await native.done;
    assert.equal(native.failure, null);
    assert.equal(native.exitCode, 0);
    assert.equal(native.localProcessStopped, true);
    assert.deepEqual(stub.mock.calls[0]?.arguments[2]?.env, { PATH: '/usr/bin:/bin' });
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
});

test('Claude admits a matching first-party settings reply after ordinary probe time has elapsed', {
  skip: process.platform === 'win32',
}, async (t) => {
  const policy = new ClaudePolicyCheck(['--input-format', 'text', '--settings', '{}']);
  const received = Promise.withResolvers<string>();
  const native = new NativeProcess({
    binary: '/bin/cat',
    args: [],
    cwd: os.tmpdir(),
    env: { PATH: '/usr/bin:/bin' },
    signal: new AbortController().signal,
    timeoutMs: 5000,
    json: true,
    onMessage: (message) => received.resolve((message as { request_id: string }).request_id),
  });
  try {
    await native.ready;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const verified = policy.verify(native);
    const id = await received.promise;
    t.mock.timers.tick(16_000);
    policy.observe({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: id,
        response: { effective: {}, served_settings_state: 'ok' },
      },
    });
    await verified;
  } finally {
    t.mock.timers.reset();
    native.end();
    await native.done;
  }
});

for (const limited of [false, true]) {
  test('macOS distinguishes the Claude settings wait from a shorter task deadline: ' + limited, {
    skip: process.platform !== 'darwin' || process.arch !== 'arm64',
  }, async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-policy-wait-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const signal = AbortSignal.timeout(12000);
    const events = fs.watch(root, { signal });
    const received = (async () => {
      for await (const event of events) if (event.filename === 'received') return;
      throw new Error('policy probe ended without the control request');
    })();
    const args = [
      '-e',
      "process.stdin.once('data', () => require('node:fs').writeFileSync('received','')); process.stdin.resume()",
      '--',
      '--input-format',
      'text',
      '--settings',
      '{}',
    ];
    const roots: string[] = [];
    t.after(async () => {
      for (const dir of roots) await fs.rm(dir, { recursive: true, force: true });
    });
    const f = await computingFixture(roots, 'anthropic');
    const budget = new ProfileBudget(f.request.task.profile!);
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    try {
      const check = assert.rejects(
        budget.checkReadiness(signal, Date.now() + (limited ? 2000 : 120000), (readiness) =>
          checkClaudeSandbox(process.execPath, args, root, { PATH: '/usr/bin:/bin', TMPDIR: root }, readiness)
        ),
        limited
          ? { kind: 'timeout' }
          : { kind: 'unsupported_capability', detail: 'settled Claude sandbox policy (settings timed out)' }
      );
      await received;
      t.mock.timers.tick(limited ? 2001 : 60001);
      await check;
      assert.equal(budget.snapshot(null).termination, limited ? 'task_timeout' : null);
    } finally {
      t.mock.timers.reset();
      await events.return?.();
    }
  });
}

for (const mode of ['pending', 'short deadline', 'exit'] as const) {
  test('macOS bounds Claude settings polling and post-approval exit: ' + mode, {
    skip: process.platform !== 'darwin' || process.arch !== 'arm64',
  }, async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-policy-replies-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const guard = AbortSignal.timeout(15000);
    const script = `
      const fs = require('node:fs');
      if (process.argv.includes('text')) { console.error('Input must be provided'); process.exit(1); }
      let reads = 0;
      require('node:readline').createInterface({input:process.stdin}).on('line',line => {
        const {request_id} = JSON.parse(line);
        const pending = !process.argv.includes('exit') && !fs.existsSync('settled');
        const response = {served_settings_state:pending ? 'pending' : 'ok',effective:pending ? {padding:'x'.repeat(4096)} : {}};
        console.log(JSON.stringify({type:'control_response',response:{request_id,subtype:'success',response}}));
        fs.writeFileSync('reads',String(++reads));
        if (!pending) fs.writeFileSync('answered','');
      }).on('close',() => { if (process.argv.includes('exit')) { fs.writeFileSync('closing',''); setInterval(() => {},1000); } });
    `;
    const args = ['-e', script, '--', mode, '--input-format', 'text', '--settings', '{}'];
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const deadline = mode === 'short deadline' ? Date.now() + 6000 : Infinity;
    const caller = new AbortController();
    const check = checkClaudeSandbox(
      process.execPath,
      args,
      root,
      { PATH: '/usr/bin:/bin', TMPDIR: root },
      AbortSignal.any([caller.signal, guard]),
      undefined,
      deadline
    ).then(
      () => null,
      (error: unknown) => error
    );
    try {
      const marker = path.join(root, mode === 'exit' ? 'closing' : 'reads');
      while (!(await fs.stat(marker).catch(() => null))) await delay(10, undefined, { signal: guard });
      if (mode !== 'exit') {
        // A quarter-second poll for this entire window would exceed 512 KiB.
        for (let elapsed = 0; elapsed < (mode === 'short deadline' ? 4000 : 40000); elapsed += 250) {
          t.mock.timers.tick(250);
          await delay(10, undefined, { signal: guard });
        }
        const reads = Number(await fs.readFile(marker, 'utf8'));
        assert.ok(reads > 2 && reads < 20);
        await fs.writeFile(path.join(root, 'settled'), '');
        while (!(await fs.stat(path.join(root, 'answered')).catch(() => null))) {
          t.mock.timers.tick(250);
          await delay(10, undefined, { signal: guard });
        }
        assert.ok(Date.now() < deadline, 'requested the settled policy within the remaining task time');
        assert.equal(await check, null);
      } else {
        t.mock.timers.tick(15001);
        const error = await check;
        assert.ok(error instanceof ProviderError);
        assert.equal(error.kind, 'unsupported_capability');
        assert.equal(error.detail, 'Claude sandbox settings probe exit');
      }
    } finally {
      caller.abort();
      t.mock.timers.reset();
      await check;
    }
  });
}

test('readiness preserves the first abort and independent teardown failures', async (t) => {
  const roots: string[] = [];
  t.after(async () => {
    for (const dir of roots) await fs.rm(dir, { recursive: true, force: true });
  });
  const f = await computingFixture(roots, 'openai');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  for (const failure of ['deadline first', 'late caller', 'caller first', 'capability', 'teardown', 'probe timeout']) {
    const profile = f.request.task.profile!;
    const elapsed = profile.limits.deadlineMs - 1000;
    const budget = new ProfileBudget(profile, Date.now() - elapsed);
    const caller = new AbortController();
    const error = new ProviderError(
      failure === 'teardown'
        ? 'transport'
        : failure === 'capability'
          ? 'unsupported_capability'
          : failure === 'probe timeout'
            ? 'timeout'
            : 'cancelled'
    );
    const result = budget.checkReadiness(caller.signal, Date.now() + 1000, async () => {
      if (failure === 'caller first') caller.abort();
      if (failure === 'late caller') t.mock.timers.setTime(Date.now() + 1001);
      else t.mock.timers.tick(1001);
      caller.abort();
      throw error;
    });
    const expired = failure === 'deadline first' || failure === 'late caller';
    if (expired) await assert.rejects(result, { kind: 'timeout' });
    else await assert.rejects(result, { kind: error.kind });
    if (failure === 'caller first') {
      budget.finish();
      budget.check();
      assert.equal(budget.snapshot(null).elapsedMs, elapsed);
    }
    assert.equal(budget.snapshot(null).termination, expired ? 'task_timeout' : null);
  }
});

test('readiness keeps the caller interrupt time if another listener crosses the deadline', async (t) => {
  const roots: string[] = [];
  t.after(async () => {
    for (const dir of roots) await fs.rm(dir, { recursive: true, force: true });
  });
  const f = await computingFixture(roots, 'openai');
  const start = Date.now();
  const deadline = start + 1000;
  const budget = new ProfileBudget(f.request.task.profile!, start);
  const caller = new AbortController();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const unwatch = budget.watchReadinessInterrupt(caller.signal, deadline);
  try {
    caller.signal.addEventListener('abort', () => t.mock.timers.setTime(deadline + 1), { once: true });
    await assert.rejects(
      budget.checkReadiness(caller.signal, deadline, async () => {
        t.mock.timers.setTime(deadline - 1);
        caller.abort();
      }),
      { kind: 'cancelled' }
    );
    assert.equal(budget.snapshot(null).elapsedMs, 999);
    assert.equal(budget.snapshot(null).termination, null);
  } finally {
    unwatch();
  }
});

test('a stopped Claude process refuses the first policy request without an unhandled rejection', {
  skip: process.platform === 'win32',
}, async () => {
  const native = new NativeProcess({
    binary: '/bin/cat',
    args: [],
    cwd: os.tmpdir(),
    env: { PATH: '/usr/bin:/bin' },
    timeoutMs: 5000,
    signal: new AbortController().signal,
  });
  await native.ready;
  native.stop('cancelled');
  await native.done;
  const policy = new ClaudePolicyCheck(['--input-format', 'text', '--settings', '{}']);
  await assert.rejects(policy.verify(native), { kind: 'cancelled' });
  await delay(0);
});

test('macOS charges resource forks and preserves the original runtime when evidence has two streams', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-fork-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runtime = path.join(root, 'runtime'),
    evidence = path.join(root, 'evidence');
  await fs.mkdir(runtime);
  await fs.mkdir(evidence);
  const file = path.join(runtime, 'forked');
  await fs.writeFile(file, '');
  await fs.writeFile(file + '/..namedfork/rsrc', 'resource');
  await fs.writeFile(path.join(runtime, 'sibling'), 'data');
  const observed = await observeScratch(runtime, { scratchBytes: 100, maxFiles: 8 });
  assert.equal(observed.bytes, 12);
  assert.equal(observed.complete, true);
  const retained = await retainScratch(runtime, path.join(root, 'files'), { maxFiles: 8, maxFileBytes: 100 });
  assert.equal(retained.observedScratchBytes, 12);
  assert.equal(retained.omittedFiles.unsafePath, 1);
  assert.deepEqual(
    retained.files.map((f) => f.path),
    ['sibling']
  );
  await assert.rejects(retireRuntime(runtime, evidence, 100));
  assert.equal(await fs.readFile(file + '/..namedfork/rsrc', 'utf8'), 'resource');
  const marker = JSON.parse(await fs.readFile(path.join(evidence, 'runtime-retained.json'), 'utf8'));
  assert.equal(marker.complete, false);
});

test('macOS holds disk space for a live solve after its grant is revoked and refuses a late start', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-live-grant-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const lane = () =>
    reserveScratchSpace(
      path.join(root, 'ledger'),
      { research: root },
      80,
      { directory: root, capture: 0, runtimeCopy: 0 },
      async () => ({ device: 'disk', available: 140 }),
      100
    );
  const first = await lane(),
    second = await lane();
  const options = {
    binary: '/bin/sleep',
    args: ['20'],
    cwd: root,
    solveDirectory: root,
    macBinding: { scratchGrant: first.scratchGrant!, unconfirmed: false },
    signal: AbortSignal.timeout(15000),
    env: { PATH: '/usr/bin:/bin' },
    timeoutMs: 13000,
  };
  await prepareSandboxRuntimeRoot();
  const native = new NativeProcess(options);
  t.after(async () => {
    native.stop();
    await native.done;
    await second.release();
  });
  await native.ready;
  await first.release();
  await assert.rejects(lane(), ScratchAdmissionError);
  native.stop();
  await native.done;
  assert.equal(native.localProcessStopped, true);
  const replacement = await lane();
  await replacement.release();
  const refused = new NativeProcess({
    ...options,
    binary: process.execPath,
    args: ['-e', "require('fs').writeFileSync('started','')"],
  });
  await assert.rejects(refused.ready);
  await refused.done;
  await assert.rejects(fs.stat(path.join(root, 'started')), { code: 'ENOENT' });
});

test('macOS admits the next lane when a stopped controller removes its owner during inspection', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-owner-race-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const lane = () =>
    reserveScratchSpace(
      path.join(root, 'ledger'),
      { research: root },
      80,
      { directory: root, capture: 20, runtimeCopy: 0 },
      async () => ({ device: 'disk', available: 140 }),
      100
    );
  const first = await lane();
  const owner = first.scratchGrant + '.owner';
  await fs.writeFile(owner, 'unconfirmed');
  await first.release();
  await assert.rejects(lane(), ScratchAdmissionError);
  const lstat = filesystem.lstat;
  const stub = t.mock.method(filesystem, 'lstat', async (...args: Parameters<typeof lstat>) => {
    const result = await lstat(...args);
    if (args[0] === owner) await fs.unlink(owner);
    return result;
  });
  syncBuiltinESMExports();
  try {
    const next = await lane();
    await next.release();
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
});

test('macOS refuses a volume with directory-only file-ID lookup', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-volume-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const stat = filesystem.stat;
  const stub = t.mock.method(filesystem, 'stat', async (...args: Parameters<typeof stat>) => {
    if (String(args[0]).startsWith('/.vol/') && !(await stat(args[0])).isDirectory())
      throw Object.assign(new Error('regular file unavailable'), { code: 'ENOENT' });
    return stat(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(checkMacDirectory(root), { code: 'EIO' });
    assert.deepEqual(await fs.readdir(root), []);
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
});

test('macOS retains a runtime when the volume cannot resolve a regular file ID', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-fork-id-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runtime = path.join(root, 'work'),
    evidence = path.join(root, 'evidence');
  await fs.mkdir(runtime);
  await fs.mkdir(evidence);
  const file = path.join(runtime, 'result');
  await fs.writeFile(file, 'data');
  const { dev, ino } = await fs.stat(file, { bigint: true });
  const anchor = `/.vol/${dev}/${ino}`;
  const stat = filesystem.stat;
  const stub = t.mock.method(filesystem, 'stat', (...args: Parameters<typeof stat>) => {
    if (args[0] === anchor || args[0] === anchor + '/..namedfork/rsrc')
      return Promise.reject(Object.assign(new Error('unsupported file ID'), { code: 'ENOENT' }));
    return stat(...args);
  });
  syncBuiltinESMExports();
  try {
    const observed = await observeScratch(runtime, { maxFiles: 10, scratchBytes: 100 });
    assert.equal(observed.complete, false);
    assert.equal(observed.bytes, 4);
    await assert.rejects(retireRuntime(runtime, evidence, 100), { code: 'EIO' });
    assert.equal(await fs.readFile(file, 'utf8'), 'data');
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
});
