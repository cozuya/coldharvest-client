// One bounded, shell-free POSIX process group. No native stdout/stderr is printed to the terminal.
import { memoryScopedFor } from './memory-scope.ts';
import { writeCredentialFingerprint } from './credential-fingerprint.ts';
import { containsEncodedText } from './private-text.ts';
import { type Writable } from 'node:stream';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ProviderError, providerLimits, type FailureKind } from './types.ts';

function executable(binary: string) {
  if (!path.isAbsolute(binary)) return true;
  try {
    accessSync(binary, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Best-effort provenance of the executable the supervisor will spawn: the same PATH lookup,
// recorded privately. It never selects, pins or rejects a native version.
export async function resolveExecutable(
  binary: string,
  env: Readonly<NodeJS.ProcessEnv>,
  cwd: string
): Promise<string | null> {
  const candidates = binary.includes('/')
    ? [path.resolve(cwd, binary)]
    : (env.PATH ?? '')
        .split(path.delimiter)
        // POSIX lookup resolves empty/relative PATH entries against the child's cwd, in order.
        .map((entry) => path.resolve(cwd, entry || '.', binary));
  for (const candidate of candidates)
    try {
      await fs.access(candidate, fs.constants.X_OK);
      if (!(await fs.stat(candidate)).isFile()) continue;
      return await fs.realpath(candidate);
    } catch {}
  return null;
}

export function nativeEnvironment(source: Readonly<NodeJS.ProcessEnv>, directory: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    TERM: 'dumb',
    NO_COLOR: '1',
    TMPDIR: directory,
    TMP: directory,
    TEMP: directory,
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    DO_NOT_TRACK: '1',
    DISABLE_ERROR_REPORTING: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // No background commands: their output would be spooled outside scratch and evidence.
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_MAX_RETRIES: '0',
    MAX_STRUCTURED_OUTPUT_RETRIES: '1',
    // Issue 28 B04: Node's module compile cache writes one file per compiled module into TMPDIR, which
    // is command-writable scratch/runtime counted against the file limit (a single `npm --version` writes
    // 72 entries on Node 24.12). This documented, process-scoped switch disables it for the harness and
    // the commands that inherit its environment; it changes no limit and no global configuration.
    NODE_DISABLE_COMPILE_CACHE: '1',
  };
  // Preserve native account locations, not API keys, endpoint overrides, NODE_OPTIONS, shell
  // startup or third-party billing routes. Credentials remain owned by the official CLI.
  for (const key of [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'LANG',
    'LC_ALL',
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_STATE_HOME',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'https_proxy',
    'http_proxy',
    'all_proxy',
    'no_proxy',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NODE_EXTRA_CA_CERTS',
  ])
    if (source[key]) env[key] = source[key];
  const auth = (source as KeyEnvironment)[credential];
  if (auth) env[auth.variable === 'OPENAI_API_KEY' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'] = auth.home;
  return env;
}
// Only the selected execution can supply a credential. Ordinary environment inheritance never opts in.
const credential = Symbol('native provider credential');
type KeyEnvironment = Readonly<NodeJS.ProcessEnv> & {
  [credential]?: { variable: string; value: string; home: string };
};
export async function nativeKeyEnvironment(
  source: Readonly<NodeJS.ProcessEnv>,
  plan: { mode: string; provider: string },
  key: string | null,
  directory: string,
  phase: 'preparation' | 'dispatch'
): Promise<KeyEnvironment> {
  if (plan.mode !== 'api_key') return source;
  if (!key || /[\s\x00-\x1f]/u.test(key)) throw new ProviderError('authentication');
  const home = path.join(directory, phase === 'preparation' ? '.native-config' : '.native-session');
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  if (phase === 'dispatch') await writeCredentialFingerprint(directory, key);
  const openai = plan.provider === 'openai';
  return {
    ...source,
    [credential]: { variable: openai ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY', value: key, home },
  };
}
export function nativeCliEnvironment(source: KeyEnvironment, directory: string): NodeJS.ProcessEnv {
  const env = nativeEnvironment(source, directory),
    auth = source[credential];
  if (auth) {
    env[auth.variable] = auth.value;
    if (auth.variable === 'ANTHROPIC_API_KEY') env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = '1';
  }
  return env;
}
// Native streams repeat these partial content events in complete item/message records.
function isContentFragment(frame: { method?: unknown; type?: unknown; event?: { type?: unknown } } | null): boolean {
  return (
    (typeof frame?.method === 'string' &&
      (/(?:delta|Delta)$/u.test(frame.method) || frame.method === 'item/mcpToolCall/progress')) ||
    frame?.event?.type === 'content_block_delta' ||
    frame?.type === 'content_block_delta'
  );
}
/** Shared by all jobs allowed to use one preparation or solve's writable paths. */
export interface MacSolveBinding {
  scratchGrant?: string;
  recoveryGrant?: string;
  unconfirmed: boolean;
}
export type MacDiskGuard = { directories: string[]; minFreeBytes: number; maxGrowthBytes: number };
export interface ProcessOptions {
  binary: string;
  /** Private execution directory for a computing adapter on macOS. */
  solveDirectory?: string | undefined;
  macBinding?: MacSolveBinding | undefined;
  macMemory?: { maxBytes: number; intervalMs: number; disk?: MacDiskGuard };
  /** V2: Linux memory limit for the process and everything it starts (a systemd user scope; see memory-scope.ts). */
  memoryLimitBytes?: number;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  timeoutMs: number;
  /** Explicit opt-in for installers whose active output is a progress signal. */
  idleTimeout?: boolean;
  capture?: string;
  deferCapture?: boolean;
  captureStderr?: boolean;
  maxBytes?: number;
  json?: boolean;
  /** Decode plain output across pipe chunks without a capture file. */
  strictUtf8?: boolean;
  // Retain bounded stderr text in memory (offline startup checks only; never provider output).
  keepStderr?: boolean;
  onMessage?: (message: unknown) => void;
  // Evidence only during the existing bounded drain: never authorize more work.
  onDrainMessage?: (message: unknown) => void;
}
/** #179 W8j: how long a harness that stated a failure has to write its own end (its result or completed turn). */
export const statedFailureDrain = { ms: 3_000 };

export class NativeProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly done: Promise<void>;
  readonly ready: Promise<void>;
  failure: FailureKind | null = null;
  deadlineExpired = false;
  stoppedAt: number | undefined;
  macMemoryExceeded = false;
  macControlFailed = false;
  macDiskLimit: 'free_space' | 'growth' | null = null;
  captureFailure = false;
  exitCode: number | null = null;
  exitSignal: NodeJS.Signals | null = null;
  stdout = '';
  stderr = '';
  private stopped = false;
  private stoppedAfterSubmission = false;
  /** An offered line found the input closed. */
  private inputLost = false;
  /** The turn's end was read and nothing after it is interpreted. */
  private restIgnored = false;
  private readonly options: ProcessOptions;
  private readonly streams: Promise<void>[];
  private deadline: NodeJS.Timeout;
  private killDeadline: NodeJS.Timeout | undefined;
  /** #179 W8j: the bounded wait after a failure the harness stated, before it is signalled. */
  private statedStop: NodeJS.Timeout | undefined;
  private readonly abort: () => void;
  private capturing: boolean;
  private partialStdoutBytes = 0;
  private captureTransition: { resolve: () => void; reject: (error: Error) => void } | undefined;
  private settled = false;
  private readonly jobReceipt?: string;
  private jobStopped = false;
  private jobNotCreated = false;
  private forcedCutoff = false;
  get localProcessStopped(): boolean {
    return (
      this.settled &&
      !this.forcedCutoff &&
      (!this.child.pid || (this.groupKilled && (!this.jobReceipt || this.jobStopped)))
    );
  }
  private nativeExited = false;
  private groupKilled = false;
  // macOS reports EPERM, not ESRCH, while every member of the group is already exiting. That is
  // not yet a failure: teardown rechecks the group once its leader has closed (settleGroup).
  private signalRefused = false;
  private readonly captureReady: Record<'stdout' | 'stderr', { resolve: () => void; reject: (error: Error) => void }>;
  private readonly parentExit: () => void;
  constructor(options: ProcessOptions) {
    if (process.platform === 'win32') throw new ProviderError('unsupported_capability');
    options.signal.throwIfAborted();
    this.options = options;
    this.capturing = !options.deferCapture;
    const supervisor = fileURLToPath(
      new URL(import.meta.url.endsWith('.ts') ? './supervisor.ts' : './supervisor.js', import.meta.url)
    );
    let command = [options.binary, ...options.args];
    // `systemd-run --scope` executes the command in place: the supervisor's child, its process group and pipes
    // are unchanged. #179 W8o: a binary already gone is not handed to a scope; the supervisor's spawn refuses it
    // before anything runs, as it does unscoped.
    if (process.platform === 'linux' && options.memoryLimitBytes && executable(options.binary))
      command = memoryScopedFor(command, options.memoryLimitBytes, options.env);
    if (process.platform === 'darwin' && options.solveDirectory) {
      this.jobReceipt = path.join(options.solveDirectory, 'macos-job-' + randomUUID() + '.stopped');
      command = [
        '--macos-solve-job',
        '/usr/bin/python3',
        '-I',
        fileURLToPath(new URL('./macos-job.py', import.meta.url)),
        this.jobReceipt,
        options.macBinding?.scratchGrant ?? '',
        options.macBinding?.recoveryGrant ?? '',
        JSON.stringify(options.macMemory ?? null),
        ...command,
      ];
    }
    const jobStart = this.jobReceipt ? Promise.withResolvers<void>() : undefined;
    const supervisorProcess = spawn(process.execPath, [supervisor, ...command], {
      cwd: options.cwd,
      env: this.jobReceipt ? { PATH: '/usr/bin:/bin' } : options.env,
      detached: true,
      stdio: this.jobReceipt ? ['pipe', 'pipe', 'pipe', 'ipc', 'pipe'] : ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    this.child = supervisorProcess as ChildProcessWithoutNullStreams;
    if (this.jobReceipt) {
      // The controller forwards the private environment to the selected executable.
      // Job control and its system utilities inherit only the system path.
      const environment = supervisorProcess.stdio[4] as Writable;
      environment.on('error', () => {}); // A pre-spawn refusal can close this pipe.
      environment.end(JSON.stringify(options.env));
    }
    this.parentExit = () => {
      if (!this.jobReceipt) this.kill('SIGKILL'); // macOS supervisor observes IPC EOF and drains its job.
    };
    process.once('exit', this.parentExit);
    this.child.on('message', (message: any) => {
      if (message?.kind === 'job_started') jobStart?.resolve();
      else if (message?.kind === 'job_memory_limit') this.macMemoryExceeded = true;
      else if (message?.kind === 'job_control_failed') this.macControlFailed = true;
      else if (message?.kind === 'job_disk_limit' && (message.reason === 'free_space' || message.reason === 'growth'))
        this.macDiskLimit = message.reason;
      else if (message?.kind === 'job_spawn_failed') {
        this.failure ??= 'missing_binary';
        jobStart?.reject(new ProviderError(this.failure));
      } else if (message?.kind === 'spawn_failure') {
        this.jobNotCreated = true;
        this.stop(
          message.reason === 'missing_binary'
            ? 'missing_binary'
            : message.reason === 'unsupported_capability'
              ? 'unsupported_capability'
              : 'transport'
        );
      } else if (message?.kind === 'native_exit') {
        this.nativeExited = true;
        this.exitCode = typeof message.code === 'number' ? message.code : null;
        this.exitSignal = typeof message.signal === 'string' ? message.signal : null;
        this.kill('SIGKILL');
      }
    });
    this.abort = () => this.stop('cancelled');
    this.deadline = setTimeout(() => {
      this.deadlineExpired = true;
      this.stop('timeout');
    }, options.timeoutMs);
    options.signal.addEventListener('abort', this.abort, { once: true });
    if (options.signal.aborted) this.abort();
    this.child.stdin.on('error', () => {
      if (!this.inputLost) this.stop('transport');
    });
    this.child.on('error', (error: NodeJS.ErrnoException) =>
      this.stop(error.code === 'ENOENT' ? 'missing_binary' : 'transport')
    );
    this.captureReady = {} as typeof this.captureReady;
    const capture = Promise.all(
      (['stdout', 'stderr'] as const).map(
        (stream) =>
          new Promise<void>((resolve, reject) => {
            this.captureReady[stream] = { resolve, reject };
          })
      )
    ).then(() => {});
    this.ready = Promise.all([capture, jobStart?.promise]).then(() => {});
    void this.ready.catch(() => {}); // Consumers also settle failures; callers may await readiness.
    this.streams = [this.consume('stdout'), this.consume('stderr')];
    // An inherited descriptor in a child must not keep the parent lane alive indefinitely.
    this.child.once('exit', (code) => {
      if (!this.nativeExited) this.exitCode = code;
      this.terminate();
    });
    this.done = new Promise<void>((resolve) => this.child.once('close', () => resolve())).then(async () => {
      // All child pipes have closed; a slow durable flush is not a forced stream cutoff.
      if (this.killDeadline) clearTimeout(this.killDeadline);
      clearTimeout(this.statedStop);
      await Promise.all(this.streams);
      // The run has ended: a deadline or cancellation during the group recheck cannot relabel it.
      clearTimeout(this.deadline);
      options.signal.removeEventListener('abort', this.abort);
      await this.settleGroup(); // Also settle descendants that closed their inherited descriptors.
      if (this.jobReceipt) {
        jobStart?.reject(new ProviderError(this.failure ?? 'unsupported_capability', 'macOS solve job startup'));
        this.jobStopped =
          this.jobNotCreated || (await fs.readFile(this.jobReceipt, 'utf8').catch(() => '')) === 'stopped\n';
        if (!this.jobStopped) this.failure ??= 'transport';
      }
      this.settled = true;
      if (this.jobReceipt && options.macBinding && !this.localProcessStopped) options.macBinding.unconfirmed = true;
      if (this.killDeadline) clearTimeout(this.killDeadline);
      process.removeListener('exit', this.parentExit);
      this.captureTransition?.reject(new ProviderError(this.failure ?? 'transport'));
      this.captureTransition = undefined;
    });
  }
  requireProbeStopped(): void {
    if (this.jobReceipt && !this.localProcessStopped)
      throw new ProviderError('transport', 'unconfirmed macOS readiness job teardown');
  }
  private kill(signal: NodeJS.Signals): void {
    if (!this.child.pid || this.groupKilled) return;
    try {
      process.kill(-this.child.pid, signal);
      if (signal === 'SIGKILL') this.groupKilled = true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') {
        if (signal === 'SIGKILL') this.groupKilled = true;
      } else if (code === 'EPERM') this.signalRefused = true;
      else this.failure ??= 'transport';
    }
  }
  // After the leader has closed, the group must be gone or killable. A refusal that persists
  // beyond a short bounded wait is a real loss of control over the group.
  private async settleGroup(): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      this.signalRefused = false;
      this.kill('SIGKILL');
      if (this.groupKilled || !this.signalRefused) return;
      if (attempt === 40) {
        this.failure ??= 'transport';
        return;
      }
      await delay(25);
    }
  }
  // After a completed app-server turn there are no more RPCs to send. Close the
  // input and let the group exit, with a separate bound for draining its final writes.
  /** `ignoreRest`: what the harness writes after this belongs to no turn the client asked for. It is captured only. */
  finishTurn(ignoreRest = false): void {
    if (this.stopped) return;
    this.restIgnored = ignoreRest;
    clearTimeout(this.deadline);
    this.child.stdin.end();
    this.terminate(true);
  }
  private terminate(completedTurn = false): void {
    clearTimeout(this.statedStop);
    if (this.stopped) return;
    this.stopped = true;
    this.stoppedAt = Date.now();
    clearTimeout(this.deadline);
    if (this.jobReceipt) {
      if (this.child.connected) this.child.send({ kind: 'stop' }, () => {}); // Disconnect also stops the job.
    } else this.kill('SIGTERM');
    this.killDeadline = setTimeout(
      () => {
        // A native descendant could leave the owned group while retaining a pipe. Keep
        // teardown bounded even after native_exit; never report a forced cutoff as success.
        // A refused kill here means the group is out of control, not merely slow.
        this.signalRefused = false;
        this.kill('SIGKILL');
        const failure = this.signalRefused ? 'transport' : 'timeout';
        const cutOff = () => {
          this.forcedCutoff = true;
          this.failure ??= failure;
          this.child.stdout.destroy();
          this.child.stderr.destroy();
          this.child.stdin.destroy();
        };
        // Escalating to SIGKILL does not establish that a pipe was truncated. If the group
        // was killed, wait for actual EOF before declaring the completed turn's drain lost.
        if (completedTurn && this.groupKilled) this.killDeadline = setTimeout(cutOff, 1000);
        else cutOff();
      },
      this.jobReceipt ? 6000 : 1000
    );
  }
  stopAfterSubmission(): void {
    if (!this.stopped) this.stoppedAfterSubmission = true;
    this.stop();
  }
  stop(reason?: FailureKind): void {
    this.failure ??= reason ?? null;
    this.terminate();
  }
  /**
   * #179 W8j: an error the harness stated that ends its exchange, which it closes with its own terminal frame and its
   * usage. Frames after it are drained as after any stop and nothing more is written to the harness, but it has
   * `graceMs` to write that end before it is signalled: a stop at once could cut the frame off. The adapter's drain
   * observer stops it as soon as the end is read; with no observer the end could not be read, so it stops at once.
   */
  stopAfterStatement(reason: FailureKind, graceMs: number): void {
    this.failure ??= reason;
    if (!this.options.onDrainMessage) return this.terminate();
    if (this.stopped || this.statedStop) return;
    this.statedStop = setTimeout(() => this.terminate(), graceMs);
  }
  send(value: unknown, beforeWrite?: () => void): void {
    if (this.inputLost) this.stop('transport');
    if (this.stopped || this.statedStop) throw new ProviderError(this.failure ?? 'transport', null, this.stoppedAt);
    const line = `${JSON.stringify(value)}\n`;
    beforeWrite?.();
    this.child.stdin.write(line);
  }
  /** One line of input, with the input left open for more (`endInput`). */
  write(line: string): void {
    if (this.stopped || this.statedStop) throw new ProviderError(this.failure ?? 'transport');
    this.child.stdin.write(line);
  }
  /**
   * One line the harness need not take. One that has closed its input is ending, which its last frame or its exit
   * tells: a failed offer stops nothing and loses nothing it still writes.
   */
  offer(line: string, written: () => void = () => {}): void {
    if (this.stopped || this.statedStop || this.inputLost) return;
    this.child.stdin.write(line, (error) => {
      if (error) this.inputLost = true;
      else written();
    });
  }
  /** Nothing more is written: the harness ends by itself. */
  endInput(): void {
    if (!this.stopped) this.child.stdin.end();
  }
  end(text: string | Buffer = ''): void {
    if (this.stopped || this.statedStop) throw new ProviderError(this.failure ?? 'transport');
    this.child.stdin.end(text);
  }
  async beginCapture(): Promise<void> {
    await this.ready;
    if (this.failure || this.stopped) throw new ProviderError(this.failure ?? 'transport');
    if (!this.partialStdoutBytes) this.capturing = true;
    else
      await new Promise<void>((resolve, reject) => {
        this.captureTransition = { resolve, reject };
      });
  }
  private async consume(stream: 'stdout' | 'stderr'): Promise<void> {
    let file: fs.FileHandle | undefined;
    let count = 0;
    let pending = Buffer.alloc(0);
    const decoder = stream === 'stdout' && this.options.strictUtf8 ? new TextDecoder('utf-8', { fatal: true }) : null;
    const key = this.options.env.OPENAI_API_KEY ?? this.options.env.ANTHROPIC_API_KEY;
    const max = this.options.maxBytes ?? providerLimits.streamBytes;
    try {
      if (this.options.capture && (stream !== 'stderr' || this.options.captureStderr !== false))
        file = await fs.open(path.join(this.options.capture, `${stream}.ndjson`), 'wx', 0o600);
      this.captureReady[stream].resolve();
      for await (const chunk of this.child[stream]) {
        if (this.options.idleTimeout && !this.deadlineExpired) this.deadline.refresh();
        const bytes = Buffer.from(chunk);
        const remaining = Math.max(0, max - count);
        if (!key && file && remaining && this.capturing) await file.writeFile(bytes.subarray(0, remaining));
        count += bytes.length;
        if (count > max) {
          this.stop('output_limit');
          continue;
        }
        if (stream === 'stderr' && !key && this.options.keepStderr && !this.failure)
          this.stderr += bytes.toString('utf8');
        if (stream !== 'stdout' || this.restIgnored || (this.failure && !this.options.onDrainMessage)) continue;
        if (!this.options.json) {
          if (this.failure) continue;
          this.stdout += decoder ? decoder.decode(bytes, { stream: true }) : bytes.toString('utf8');
          continue;
        }
        try {
          pending = Buffer.concat([pending, bytes]);
          let end: number;
          while (!this.restIgnored && (end = pending.indexOf(10)) >= 0) {
            const line = pending.subarray(0, end);
            pending = pending.subarray(end + 1);
            try {
              if (line.length > providerLimits.lineBytes) throw new ProviderError('output_limit');
              if (key) {
                if (containsEncodedText(line.toString('utf8'), [key])) throw new ProviderError('invalid_output');
                if (line.length && isContentFragment(JSON.parse(line.toString('utf8')))) continue;
                if (file && this.capturing) await file.writeFile(Buffer.concat([line, Buffer.from('\n')]));
              }
              if (line.length) {
                const observe = this.failure ? this.options.onDrainMessage : this.options.onMessage;
                observe?.(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(line)));
              }
            } catch (error) {
              this.stop(error instanceof ProviderError ? error.kind : 'invalid_output');
              // Complete frames already buffered after a bad frame are still terminal evidence.
              // Preserve the old discard behavior when no terminal-only observer was requested.
              if (!this.options.onDrainMessage) throw error;
            }
          }
          if (this.restIgnored) pending = Buffer.alloc(0);
          if (pending.length > providerLimits.lineBytes) throw new ProviderError('output_limit');
          this.partialStdoutBytes = pending.length;
          if (!this.failure && !pending.length && this.captureTransition) {
            this.capturing = true;
            this.captureTransition.resolve();
            this.captureTransition = undefined;
          }
        } catch (error) {
          // The iterator must stay open: later buffered bytes may be useful partial research.
          // Halt interpretation/execution, but keep bounded raw capture until the pipes close.
          pending = Buffer.alloc(0);
          this.stop(error instanceof ProviderError ? error.kind : 'invalid_output');
        }
      }
      if (decoder && !this.failure) this.stdout += decoder.decode();
      if (key && stream === 'stdout' && !this.options.json && containsEncodedText(this.stdout, [key])) {
        this.stdout = '';
        throw new ProviderError('invalid_output');
      }
      if (pending.length && !this.failure && !this.stoppedAfterSubmission && !this.restIgnored)
        throw new ProviderError('invalid_output');
    } catch (error) {
      this.captureReady[stream].reject(new ProviderError('storage'));
      if (
        this.options.capture &&
        !(error instanceof ProviderError) &&
        !(error instanceof SyntaxError) &&
        !(error instanceof TypeError) &&
        (error as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE'
      )
        this.captureFailure = true;
      if (!(this.stopped && (error as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE'))
        this.stop(
          error instanceof ProviderError
            ? error.kind
            : error instanceof SyntaxError || error instanceof TypeError
              ? 'invalid_output'
              : 'storage'
        );
    } finally {
      // Even truncated/invalid protocol output may be the only copy of useful partial work.
      await file?.sync().catch(() => {
        this.captureFailure = true;
        this.stop('storage');
      });
      await file?.close().catch(() => {
        this.captureFailure = true;
        this.stop('storage');
      });
    }
  }
}

// An offline startup check whose expected outcome is a nonzero exit: returns both streams instead.
export async function startupProbe(
  options: Omit<ProcessOptions, 'json' | 'capture' | 'timeoutMs' | 'keepStderr'>,
  input = ''
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const process = new NativeProcess({
    ...options,
    timeoutMs: providerLimits.probeMs,
    maxBytes: 512 * 1024,
    keepStderr: true,
  });
  try {
    process.end(input);
    await process.done;
    if (process.failure) throw new ProviderError(process.failure, null, process.stoppedAt);
    return { exitCode: process.exitCode, stdout: process.stdout, stderr: process.stderr };
  } finally {
    process.stop();
    await process.done;
    process.requireProbeStopped();
  }
}

export async function probe(
  options: Omit<ProcessOptions, 'json' | 'capture' | 'timeoutMs'>,
  exitFailure: FailureKind = 'unsupported_capability',
  detail: string | null = 'version probe'
): Promise<string> {
  const process = new NativeProcess({ ...options, timeoutMs: providerLimits.probeMs, maxBytes: 512 * 1024 });
  try {
    process.end();
    await process.done;
    if (process.failure || process.exitCode !== 0)
      throw new ProviderError(
        process.failure ?? exitFailure,
        process.failure || exitFailure !== 'unsupported_capability' ? null : detail,
        process.stoppedAt
      );
    return process.stdout;
  } finally {
    process.stop();
    await process.done;
    process.requireProbeStopped();
  }
}
