// Solve-only computation in Claude Code's own sandbox (#15 C04): Bash only, under bubblewrap with a
// filtering proxy. Unlike Codex, nested read re-allows work, so the whole home directory is denied and
// only this solve's scratch and short runtime directory are writable there. Verification
// can also read the two pinned Lean directories from its toolchain.
import * as fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import path from 'node:path';
import { computationLimitBounds } from '@coldharvest/contracts/go-v1';
import { NativeProcess, startupProbe, type MacSolveBinding } from './process.ts';
import { ProviderError, providerLimits, SandboxUnavailableError } from './types.ts';
import { directoryHandlePath, resourceForkBytes, supportsDirectoryHandles } from '../persistence/directory-handle.ts';
import { publishImmutable, syncDirectory } from '../persistence/atomic-file.ts';
import {
  resolveSandboxFilesystem,
  proofFilesystem,
  prepareSandboxRuntimeRoot,
  withMacProbeJob,
  type Access,
  type SandboxLocations,
} from './codex-sandbox.ts';

// The acknowledged input binds these tokens; host paths are resolved at launch. Locations outside HOME
// that an environment variable may relocate (state, config, native and tool homes) are listed too.
export const claudeSandboxFilesystem: Readonly<Record<string, Access>> = Object.freeze({
  '<home>': 'deny',
  '<runtime-root>': 'deny',
  '<state>': 'deny',
  '<executions>': 'deny',
  '<scratch-root>': 'deny',
  '<config>': 'deny',
  '<codex-home>': 'deny',
  '<claude-config>': 'deny',
  '<gh-config>': 'deny',
  '<config-home>/gh': 'deny',
  '<gcloud-config>': 'deny',
  '<scratch>': 'write',
  '<runtime>': 'write',
});
export const claudeProofFilesystem = { ...claudeSandboxFilesystem, ...proofFilesystem };

// Claude Code `sandbox` settings for a computation solve. Fail closed when the sandbox cannot start,
// never retry unsandboxed (dangerouslyDisableSandbox is ignored), refuse every network host without
// prompting, and exclude no command from the sandbox.
export function claudeSandboxSettings(filesystem: Readonly<Record<string, Access>>): Record<string, unknown> {
  const paths = (access: Access) =>
    Object.entries(filesystem)
      .filter(([, value]) => value === access)
      .map(([location]) => location);
  // Claude's sandbox runtime adds convenience write grants of its own. On macOS
  // keep shared temporary and debug directories out of the physical launch policy.
  const deniedWrites = paths('read');
  if (process.platform === 'darwin' && paths('write').some((location) => path.isAbsolute(location)))
    deniedWrites.push(
      '/private/tmp/claude',
      '/private/tmp/claude-' + process.getuid!(),
      '~/.npm/_logs',
      '~/.claude/debug'
    );
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: true,
    excludedCommands: [],
    filesystem: {
      denyRead: paths('deny'),
      allowRead: [...paths('write'), ...paths('read')],
      allowWrite: paths('write'),
      ...(deniedWrites.length ? { denyWrite: deniedWrites } : {}),
    },
    network: { allowedDomains: [], strictAllowlist: true },
  };
}

export const resolveClaudeSandbox = (
  locations: SandboxLocations,
  env: Readonly<NodeJS.ProcessEnv>
): Record<string, Access> => {
  if (!locations.runtime) throw new ProviderError('unsupported_capability', 'sandbox runtime directory');
  // Denying a HOME of `/` would deny the whole system to every command.
  if (env.HOME && path.resolve(env.HOME) === '/')
    throw new ProviderError('unsupported_capability', 'home directory for sandbox read confinement');
  return resolveSandboxFilesystem(claudeSandboxFilesystem, locations, env);
};

// A fresh 0700 runtime directory with a short path, under the shared runtime root, named after its
// execution so a retained one can be traced. Removed after use.
export async function claudeRuntime(executionId = 'check'): Promise<string> {
  const root = await prepareSandboxRuntimeRoot();
  try {
    return await fs.mkdtemp(path.join(root, `r-${executionId.slice(0, 8)}-`));
  } catch {
    throw new ProviderError('storage');
  }
}

// The CLI loads managed policy independently of argv. Check its settled, effective
// settings in the process that will receive the prompt. Control frames stay private.
// On first-party routes Claude loads organization settings before replying to the
// first control request. That startup can exceed the timeout for a local CLI probe.
const managedSettingsTimeoutMs = 60_000;

export class ClaudePolicyCheck {
  readonly args: string[];
  private readonly expected: unknown;
  private requestId = '';
  private reply = Promise.withResolvers<'pending' | 'approved' | 'refused'>();

  constructor(args: readonly string[]) {
    this.args = [...args];
    this.args[this.args.indexOf('--input-format') + 1] = 'stream-json';
    this.expected = JSON.parse(this.args[this.args.indexOf('--settings') + 1]!);
  }

  observe(frame: any): void {
    if (frame?.type !== 'control_response' || frame.response?.request_id !== this.requestId) return;
    const settings = frame.response.response;
    const state = settings?.served_settings_state;
    if (frame.response.subtype === 'success' && state === 'pending') this.reply.resolve('pending');
    else
      this.reply.resolve(
        frame.response.subtype === 'success' &&
          (state === 'ok' || state === 'ineligible') &&
          isDeepStrictEqual(settings.effective, this.expected)
          ? 'approved'
          : 'refused'
      );
  }

  async verify(native: NativeProcess, taskDeadline = Infinity): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), managedSettingsTimeoutMs);
    });
    // send() may synchronously refuse an already-stopped CLI before the first race.
    const stopped = native.done.then(() => 'stopped' as const);
    const deadline = Math.min(taskDeadline, Date.now() + managedSettingsTimeoutMs);
    let pollMs = 250;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      for (;;) {
        this.reply = Promise.withResolvers();
        this.requestId = randomUUID();
        native.send({ type: 'control_request', request_id: this.requestId, request: { subtype: 'get_settings' } });
        let result = await Promise.race([this.reply.promise, stopped, timeout]);
        if (result === 'approved') return;
        if (result === 'pending') {
          result = await Promise.race([
            stopped,
            timeout,
            new Promise<'pending'>((resolve) => {
              const remaining = deadline - Date.now();
              const wait = Math.min(pollMs, Math.max(250, Math.floor(remaining / 2)));
              pollTimer = setTimeout(() => resolve('pending'), wait);
            }),
          ]);
          if (result === 'pending') {
            // Pending replies can each include the full settings document. Keep
            // room for the settled reply within the private probe's byte limit.
            pollMs = Math.min(pollMs * 2, 5000);
            continue;
          }
        }
        if (result === 'timeout')
          throw new ProviderError('unsupported_capability', 'settled Claude sandbox policy (settings timed out)');
        if (result === 'stopped') throw new ProviderError(native.failure ?? 'transport');
        throw new ProviderError('unsupported_capability', 'effective Claude sandbox policy');
      }
    } catch (error) {
      if (native.failure) throw new ProviderError(native.failure);
      throw error;
    } finally {
      clearTimeout(timer);
      clearTimeout(pollTimer);
    }
  }

  userFrame(text: string): string {
    return claudeUserFrame(text);
  }
}
/** One user message as Claude Code reads it with `--input-format stream-json`. */
export function claudeUserFrame(text: string): string {
  return (
    JSON.stringify({
      type: 'user',
      session_id: '',
      parent_tool_use_id: null,
      message: { role: 'user', content: text },
    }) + '\n'
  );
}

// A behaviour check, not a version gate. Claude Code has no offline sandbox command and starts its
// sandbox lazily, but with failIfUnavailable it checks the sandbox dependencies at startup, before it
// reads input or contacts the provider. An empty-input print run with the exact launch flags therefore
// either refuses for the sandbox or reaches the missing-input error, with no request (2.1.284/2.1.314).
export async function checkClaudeSandbox(
  binary: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  macBinding?: MacSolveBinding,
  taskDeadline = Infinity
): Promise<void> {
  const common = {
    binary,
    macBinding,
    cwd,
    signal,
    env: process.platform === 'darwin' ? { ...env, CLAUDE_CODE_TMPDIR: env.TMPDIR } : env,
  };
  const { exitCode, stdout, stderr } = await withMacProbeJob(async (solveDirectory) => {
    if (solveDirectory) {
      // CLI flags rank below managed settings. Read the merged sandbox privately
      // without a user message, model call, transcript or durable settings capture.
      const policy = new ClaudePolicyCheck(args);
      const native = new NativeProcess({
        ...common,
        args: policy.args,
        solveDirectory,
        json: true,
        // Allow the job to start and exit around the private readback. The solve
        // deadline still bounds the whole process, including those phases.
        timeoutMs: managedSettingsTimeoutMs + 2 * providerLimits.probeMs,
        maxBytes: 512 * 1024,
        onMessage: (frame) => policy.observe(frame),
      });
      try {
        const startupTimer = setTimeout(() => native.stop('unsupported_capability'), providerLimits.probeMs);
        try {
          await native.ready;
        } finally {
          clearTimeout(startupTimer);
        }
        await policy.verify(native, taskDeadline);
        native.end();
        const exitTimer = setTimeout(() => native.stop('unsupported_capability'), providerLimits.probeMs);
        try {
          await native.done;
        } finally {
          clearTimeout(exitTimer);
        }
        if (native.failure === 'unsupported_capability')
          throw new ProviderError(native.failure, 'Claude sandbox settings probe exit', native.stoppedAt);
        if (native.failure || native.exitCode !== 0)
          throw new ProviderError(native.failure ?? 'unsupported_capability', null, native.stoppedAt);
      } finally {
        native.stop();
        await native.done;
        native.requireProbeStopped();
      }
    }
    const emptyInput = [...args];
    emptyInput[emptyInput.indexOf('--input-format') + 1] = 'text';
    return startupProbe({ ...common, args: emptyInput, solveDirectory });
  });
  // #192: Claude Code names its missing sandbox prerequisites; the caller may then run the solve without computation.
  // Any other startup error, an unnamed `error_during_execution` included, fails closed.
  if (/sandbox required but unavailable/i.test(stderr) || /sandbox required but unavailable/i.test(stdout))
    throw new SandboxUnavailableError('native sandbox prerequisites (sandbox.failIfUnavailable)');
  if (exitCode === 0 || stdout.trim() || !/Input must be provided/.test(stderr))
    throw new ProviderError('unsupported_capability', 'native sandbox startup check (empty-input print run)');
}

// The runtime is the commands' TMPDIR as well as Claude Code's own: commands may leave useful files there,
// and a cutoff can leave a running command's only output spool. After the run the whole tree is copied
// into the private evidence (links copied as links and never followed; sockets and pipes skipped) as
// `runtime.partial`, renamed to `runtime` only when complete, and only then is the runtime removed. A
// failure or a tree over the bound keeps the runtime and records where it is (`runtime-retained.json`).
export async function retireRuntime(
  runtime: string,
  evidence: string,
  bound: number = computationLimitBounds.scratchBytes,
  // go-v1.8 (#46): a file-budget profile's runtime may hold as many entries as its traversal allows (8,192,
  // directories included) and needs more time to copy; earlier profiles keep 4,096 entries and 30 s.
  walk: RuntimeWalk = legacyRuntimeWalk,
  boundedCopy = false
): Promise<void> {
  let copied = false;
  let copy = 'runtime.partial';
  try {
    const omitted = await copyRuntime(
      runtime,
      evidence,
      bound,
      () => {
        copy = 'runtime';
      },
      walk,
      boundedCopy
    );
    if (omitted.files)
      await publishImmutable(
        evidence,
        'runtime-omissions.json',
        Buffer.from(JSON.stringify({ reason: 'retention_limit', bound, ...omitted }) + '\n')
      );
    copied = true;
    await removeRuntime(runtime, walk);
  } catch (error) {
    // A command can leave a tree its owner cannot remove (a read-only directory); the copy may still be whole.
    await fs
      .writeFile(
        path.join(evidence, 'runtime-retained.json'),
        JSON.stringify({ retainedRuntime: runtime, copy, complete: copied }) + '\n',
        { mode: 0o600, flag: 'wx' }
      )
      .catch(() => {});
    throw error;
  }
}
const runtimeChild = (parent: string | Buffer, name: Buffer) =>
  Buffer.concat([Buffer.from(parent), Buffer.from(path.sep), name]);
// Cleanup is unconfined client code too: recursive rm by path would reintroduce the parent-link
// race after a safe copy. Unlink through pinned parents; a changed directory leaf makes rmdir fail.
export interface RuntimeWalk {
  readonly entries: number;
  readonly deadlineMs: number;
}
export const legacyRuntimeWalk: RuntimeWalk = { entries: 4096, deadlineMs: 30000 };
async function removeRuntime(runtime: string, walk: RuntimeWalk = legacyRuntimeWalk): Promise<void> {
  let visited = 0;
  const deadline = performance.now() + walk.deadlineMs;
  const visit = async (location: string | Buffer, depth: number): Promise<void> => {
    if (depth >= 32 || performance.now() >= deadline) throw new ProviderError('storage');
    const handle = supportsDirectoryHandles
      ? await fs.open(
          location,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        )
      : null;
    try {
      const source = handle ? await directoryHandlePath(handle) : location;
      for await (const entry of await fs.opendir(source, { encoding: 'buffer' as BufferEncoding })) {
        if (++visited > walk.entries || performance.now() >= deadline) throw new ProviderError('storage');
        const name: unknown = entry.name;
        if (!Buffer.isBuffer(name)) throw new ProviderError('storage');
        const child = runtimeChild(source, name);
        if ((await fs.lstat(child)).isDirectory()) {
          await visit(child, depth + 1);
          await fs.rmdir(child);
        } else await fs.unlink(child);
      }
    } finally {
      await handle?.close();
    }
  };
  await visit(runtime, 0);
  await fs.rmdir(runtime);
}
async function copyRuntime(
  runtime: string,
  evidence: string,
  bound: number,
  renamed: () => void,
  walk: RuntimeWalk,
  boundedCopy: boolean
) {
  const omitted = { files: 0, bytes: 0 };
  let total = 0;
  let visited = 0;
  const deadline = performance.now() + walk.deadlineMs;
  const partial = path.join(evidence, 'runtime.partial');
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const checkTime = () => {
    if (performance.now() >= deadline) throw new ProviderError('storage');
  };
  const visit = async (
    location: string | Buffer,
    destination: string | Buffer,
    relative: Buffer,
    depth: number
  ): Promise<void> => {
    checkTime();
    if (depth >= 32) throw new ProviderError('storage');
    // Pin the source before copying children. The portable branch serves offline fixtures.
    const handle = supportsDirectoryHandles ? await fs.open(location, flags | constants.O_DIRECTORY) : null;
    try {
      if (!handle && !(await fs.lstat(location)).isDirectory()) throw new ProviderError('storage');
      const source = handle ? await directoryHandlePath(handle) : location;
      await fs.mkdir(destination, { mode: 0o700 });
      for await (const entry of await fs.opendir(source, { encoding: 'buffer' as BufferEncoding })) {
        checkTime();
        if (++visited > walk.entries) throw new ProviderError('storage');
        const name: unknown = entry.name;
        if (!Buffer.isBuffer(name)) throw new ProviderError('storage');
        const next = relative.length ? runtimeChild(relative, name) : name;
        if (next.length > 4096) throw new ProviderError('storage');
        const from = runtimeChild(source, name),
          to = runtimeChild(destination, name);
        const info = await fs.lstat(from);
        if (info.isDirectory()) await visit(from, to, next, depth + 1);
        else if (info.isSymbolicLink()) await fs.symlink(await fs.readlink(from, { encoding: 'buffer' }), to);
        else if (info.isFile()) {
          const input = await fs.open(from, flags);
          try {
            const opened = await input.stat();
            // Runtime retirement must preserve the original if copying the data stream
            // would silently discard a resource fork. The catch records its surviving location.
            if (!opened.isFile() || (await resourceForkBytes(input))) throw new ProviderError('storage');
            if (opened.size > bound - total) {
              if (!boundedCopy) throw new ProviderError('storage');
              omitted.files++;
              omitted.bytes += opened.size;
              continue;
            }
            const output = await fs.open(to, 'wx', 0o600);
            try {
              const buffer = Buffer.alloc(64 * 1024);
              for (;;) {
                checkTime();
                const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, bound - total + 1), null);
                if (!bytesRead) break;
                total += bytesRead;
                if (total > bound) throw new ProviderError('storage');
                for (let offset = 0; offset < bytesRead; ) {
                  const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset, null);
                  if (!bytesWritten) throw new ProviderError('storage');
                  offset += bytesWritten;
                }
              }
              await output.sync();
            } finally {
              await output.close();
            }
          } finally {
            await input.close();
          }
        }
        // Sockets and pipes have no durable file bytes and are deliberately skipped.
      }
      // Flush each child directory before its parent. File closes and rename alone do not
      // make this replacement durable enough to delete interrupted output from the source.
      const directory = await fs.open(destination, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } finally {
      await handle?.close();
    }
  };
  await visit(runtime, partial, Buffer.alloc(0), 0);
  await fs.rename(partial, path.join(evidence, 'runtime'));
  renamed();
  await syncDirectory(evidence);
  return omitted;
}
