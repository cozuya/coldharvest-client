// A native CLI inherits these pipes directly. The private IPC channel belongs only to its
// supervisor, so losing the client (including SIGKILL) cannot orphan subscription work.
import { spawn, spawnSync } from 'node:child_process';

const killGroup = () => {
  try {
    process.kill(-process.pid, 'SIGKILL');
  } catch {
    process.exit(1);
  }
};
const solveJob = process.argv[2] === '--macos-solve-job' && process.platform === 'darwin';
const command = process.argv.slice(solveJob ? 3 : 2);
let cancelController: (() => void) | undefined;
let terminating = false;
function terminate() {
  if (terminating) return;
  terminating = true;
  if (solveJob) cancelController?.();
  else {
    try {
      process.kill(-process.pid, 'SIGTERM');
    } catch {}
  }
  setTimeout(killGroup, solveJob ? 6000 : 1000);
}
const disconnected = () => (solveJob ? terminate() : killGroup());
const send = (message: object, after?: () => void) => {
  if (!process.connected || !process.send) {
    (after ?? disconnected)();
    return;
  }
  process.send(message, (error) => {
    if (error) (after ?? disconnected)();
    else after?.();
  });
};
process.once('disconnect', disconnected);
process.on('SIGTERM', terminate);
if (solveJob)
  process.on('message', (message: { kind?: string }) => {
    if (message?.kind === 'stop') terminate();
  });
if (process.platform === 'win32' || !process.connected || !command[0]) process.exit(1);
const env = { ...process.env };
delete env.NODE_CHANNEL_FD;
delete env.NODE_CHANNEL_SERIALIZATION_MODE;
// A missing developer-tools selection can make the system Python launcher prompt for
// installation. Check in this supervisor, where failure is a pre-spawn IPC result.
if (solveJob && spawnSync('/usr/bin/xcode-select', ['-p'], { stdio: 'ignore', timeout: 2000 }).status !== 0) {
  send({ kind: 'spawn_failure', reason: 'unsupported_capability' }, killGroup);
} else {
  const native = spawn(command[0]!, command.slice(1), {
    env,
    stdio: solveJob ? [0, 1, 2, 'pipe', 'pipe', 4] : [0, 1, 2],
  });
  if (solveJob) {
    // EOF survives cancellation during Python startup and lets this process keep
    // the independent cleanup controller alive even after abrupt parent loss.
    const cancel = native.stdio[4];
    cancelController = () => cancel?.destroy();
    if (terminating) cancelController();
    const startup = native.stdio[3];
    if (startup && 'readable' in startup)
      startup.on('data', (bytes: Buffer) => {
        for (const code of bytes.toString('ascii')) {
          if (code === 'P') send({ kind: 'job_started' });
          else if (code === 'M') send({ kind: 'job_spawn_failed' });
          else if (code === 'O') send({ kind: 'job_memory_limit' });
          else if (code === 'E') send({ kind: 'job_control_failed' });
          else if (code === 'V' || code === 'G')
            send({ kind: 'job_disk_limit', reason: code === 'V' ? 'free_space' : 'growth' });
        }
      });
  }
  native.once('error', (error: NodeJS.ErrnoException) => {
    send({ kind: 'spawn_failure', reason: error.code === 'ENOENT' ? 'missing_binary' : 'transport' }, killGroup);
  });
  native.once(solveJob ? 'close' : 'exit', (code, signal) => {
    // All native writes already reached the inherited pipes. Kill remaining group members,
    // while the client drains those pipes, rather than retaining a descendant after completion.
    send({ kind: 'native_exit', code, signal }, killGroup);
  });
}
