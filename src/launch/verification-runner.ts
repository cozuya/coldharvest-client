import { proofExportCommand } from './publish/proof-export.ts';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { constants as osConstants } from 'node:os';
import { NativeProcess, type ProcessOptions } from '../providers/process.ts';
import { memoryScopeAvailable, sessionMemoryBytes } from '../providers/memory-scope.ts';
import {
  withMacVerificationJob,
  samePrivateDirectory,
  removeVerificationScratch,
  type MacVerificationBinding,
} from './verification-macos.ts';
import {
  publicationBuildMount,
  publicationAuditResult,
  closePublicationAuditScope,
  publicationBuildBytes,
  publicationReplayScope,
  verificationBuildMemoryBytes,
  verificationPackageOverlay,
} from './publish/replay-limits.ts';
import { verificationDependencies } from './verification-pins.ts';
import type { VerificationToolchain } from './verification-toolchain.ts';

export type VerificationCommandOutcome = 'exited' | 'interrupted' | 'oom' | 'timeout' | 'unavailable';
const rawAuditStdout = new WeakMap<VerificationCommandRun, string>();

type AuditLimit = 'time' | 'memory' | 'tasks' | 'scratch' | 'file_size' | 'output';
type AuditObservation = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  elapsedMs: number;
  cgroupCounters: string;
  memoryLimit: boolean;
  scopeResult?: string | null;
  scopeStopUnconfirmed?: true;
};

export type VerificationCommandRun = {
  args: string[];
  stdout: string;
  stderr: string;
  outcome: VerificationCommandOutcome;
  exitCode: number | null;
  /** The command produced more output than the evidence bound; deterministic for a given source. */
  outputLimited: boolean;
  diskLimit?: 'free_space' | 'growth' | undefined;
  auditObservation?: AuditObservation;
};

export function verificationAuditDiagnostics(run: VerificationCommandRun) {
  const observation = run.auditObservation;
  const scopeResult = observation?.scopeResult ?? null;
  const exitCode = observation?.exitCode ?? run.exitCode;
  const signals = Object.entries(osConstants.signals) as [NodeJS.Signals, number][];
  // Bubblewrap encodes the signal of its child as 128 + signal.
  const signal =
    observation?.signal ??
    (exitCode === null ? null : (signals.find(([, number]) => number === exitCode - 128)?.[0] ?? null));
  const [before = '', after = ''] = (observation?.cgroupCounters ?? '').split('\n');
  const counts = (line: string) => line.split(' ').map((value) => (/^\d+$/u.test(value) ? Number(value) : null));
  const started = counts(before);
  const finished = counts(after);
  const sample = (index: number) => ({
    before: started[index] ?? null,
    after: finished[index] ?? null,
  });
  const cgroup = { oom: sample(0), oomKills: sample(1), deniedTasks: sample(2) };
  const increased = ({ before, after }: ReturnType<typeof sample>) =>
    before !== null && after !== null && after > before;
  const limits: AuditLimit[] = [];
  if (run.outcome === 'timeout' || scopeResult === 'timeout') limits.push('time');
  if (
    observation?.memoryLimit ||
    increased(cgroup.oom) ||
    /out of memory|cannot allocate memory|std::bad_alloc|failed to map segment from shared object/iu.test(run.stderr)
  )
    limits.push('memory');
  if (increased(cgroup.deniedTasks)) limits.push('tasks');
  if (run.diskLimit || /no space left on device/iu.test(run.stderr)) limits.push('scratch');
  if (signal === 'SIGXFSZ' || /file size limit exceeded/iu.test(run.stderr)) limits.push('file_size');
  if (run.outputLimited || run.stderr.includes('Lean declaration evidence exceeds the 8 MiB audit limit'))
    limits.push('output');
  const kernelOomKillObserved = increased(cgroup.oomKills);
  const confirmedMemory = limits.includes('memory') || kernelOomKillObserved || scopeResult === 'oom-kill';
  const outcome = limits.includes('time')
    ? 'timeout'
    : confirmedMemory
      ? 'oom'
      : run.outcome === 'oom'
        ? 'unavailable'
        : run.outcome;
  return {
    args: run.args,
    outcome,
    exitCode,
    signal,
    elapsedMs: observation?.elapsedMs ?? null,
    limits,
    diskLimit: run.diskLimit ?? null,
    cgroup,
    scopeResult,
    scopeStopUnconfirmed: observation?.scopeStopUnconfirmed ?? false,
    kernelOomKillObserved,
    stderrTail: run.stderr.slice(-8192).toWellFormed(),
    log: verificationCommandLog({ ...run, outcome, exitCode }).toString('utf8'),
  };
}

export function verificationAuditOutput(run: VerificationCommandRun) {
  return rawAuditStdout.get(run) ?? run.stdout;
}

export function verificationCommandRetryable(run: VerificationCommandRun): boolean {
  return !run.outputLimited && (run.outcome === 'interrupted' || run.outcome === 'unavailable');
}

const threadFailure = /failed to create thread: Resource temporarily unavailable/u;
/** #179 W8o: Lean aborted because it could not start a thread (Lake reports a module's stderr in its own output). */
export function leanThreadFailure(run: VerificationCommandRun) {
  return threadFailure.test(run.stdout) || threadFailure.test(run.stderr);
}

/**
 * #179 W8o: a build stopped by this machine's checker rather than by its proof: a Lean process that could not start
 * a thread, or one stopped for memory (by the build's scope, Lake then reports exit code 137, or by a per-process
 * limit). Said as such, never returned to the model as a proof failure.
 */
export function buildLimitCause(run: VerificationCommandRun | null): string | null {
  // A build that finished cleanly stopped on nothing, whatever its messages quote.
  if (!run || (run.outcome === 'exited' && run.exitCode === 0)) return null;
  if (leanThreadFailure(run))
    return 'Lean could not start a worker thread during the build: a limit of this machine’s checker, not a proof problem.';
  if (
    run.outcome === 'oom' ||
    // Lake's report of a Lean process the kernel stopped, and Lean's own allocation failures where per-process limits
    // still apply.
    /\bexited with code 137\b|INTERNAL PANIC: out of memory|std::bad_alloc/u.test(run.stdout + '\n' + run.stderr)
  )
    return 'The Lean build ran out of memory on this machine: a local resource limit, not a proof problem.';
  return null;
}

export function verificationCommandStop(phase: string, run: VerificationCommandRun) {
  if (run.diskLimit === 'free_space')
    return 'The verification volume ran below 4 GiB free. Free space before retrying.';
  // The macOS guard measures the volume's free space, so another program's writes count too (the owner's Mac: a
  // concurrent `ch run` on the same disk stopped a clean check). A proof round's rerun checks its saved files (verification-proof.ts).
  if (run.diskLimit === 'growth')
    return 'Lean checking paused: more than 2 GiB was written to this disk while it ran, often by another program (for example another coldharvest run). Let that finish first.';
  const reason = verificationUnavailableReason(run);
  return phase + ' ' + run.outcome + (reason ? ': ' + reason : '') + '.';
}

/**
 * CH-55532: why a command ended `unavailable`, kept beside its run and never in the run's persisted record (whose
 * schema is strict). Fixed text only: no path, argument or command output.
 */
const unavailableReasons = new WeakMap<VerificationCommandRun, string>();
export function unavailableBecause<T extends VerificationCommandRun>(run: T, reason: string): T {
  unavailableReasons.set(run, reason);
  return run;
}

/** A copy of a run keeps the reason recorded for the run it was made from. */
export function verificationRunCopy<T extends VerificationCommandRun>(copy: T, from: VerificationCommandRun): T {
  const reason = unavailableReasons.get(from);
  return reason ? unavailableBecause(copy, reason) : copy;
}

/**
 * CH-55532: why a command ended `unavailable`, in fixed text; null for any other outcome. A fixed diagnostic line the
 * client itself writes names the stage; otherwise the reason the runner recorded, the output bound or the signal.
 */
export function verificationUnavailableReason(run: VerificationCommandRun): string | null {
  if (run.outcome !== 'unavailable') return null;
  // The macOS controller's line can follow a child's unfinished stderr line, so it is matched where a line ends.
  const stage =
    /ColdHarvest macOS solve job failed during (admission|footprint sampling|disk sampling|exit reporting|teardown)\.$/mu.exec(
      run.stderr
    )?.[1];
  if (stage) return 'the macOS job failed during ' + stage;
  if (/ColdHarvest could not start or confirm cleanup of the macOS solve job\.$/mu.test(run.stderr))
    return 'the macOS job could not start or confirm its cleanup';
  if (/^sandbox-exec:/mu.test(run.stderr)) return 'the macOS sandbox refused to run it';
  if (/^bwrap:/mu.test(run.stderr)) return 'Bubblewrap refused to run it';
  if (/^Failed to (?:start transient scope unit|connect to bus|create bus connection)/mu.test(run.stderr))
    return 'its memory scope could not be started';
  const recorded = unavailableReasons.get(run);
  if (recorded) return recorded;
  if (run.outputLimited) return 'its output exceeded the evidence bound';
  return 'no cause was reported';
}

function signalName(number: number): NodeJS.Signals | null {
  return (Object.entries(osConstants.signals) as [NodeJS.Signals, number][]).find(([, n]) => n === number)?.[0] ?? null;
}

/** The reason a finished process left a command `unavailable`, from its fixed state. */
export function processReason(
  child: Pick<NativeProcess, 'localProcessStopped' | 'macControlFailed' | 'failure' | 'exitSignal' | 'exitCode'>
): string {
  if (!child.localProcessStopped) return 'its process could not be confirmed stopped';
  if (child.macControlFailed) return 'the macOS job reported a control failure';
  if (child.failure === 'missing_binary') return 'its sandbox or Lean program could not be started';
  if (child.failure === 'output_limit') return 'its output exceeded the evidence bound';
  if (child.failure) return 'its process failed (' + child.failure + ')';
  if (child.exitSignal) return 'Lean ended by ' + child.exitSignal;
  // Bubblewrap reports a signal-killed child as 128 + signal.
  if (child.exitCode !== null && child.exitCode > 128)
    return 'Lean ended by ' + (signalName(child.exitCode - 128) ?? 'exit code ' + child.exitCode);
  return 'no cause was reported';
}

export type VerificationAuditFormat = 'legacy' | 'compact' | 'qualified' | 'elided';

export type LeanAction =
  /** `supplied`: the first pass over a person's own main file (`--proof`), a complete proof rather than a draft. */
  | { kind: 'build'; draft: boolean; supplied?: true }
  | {
      kind: 'inspect';
      draft: boolean;
      format: VerificationAuditFormat;
      historicalLayout?: boolean;
      displayOnly?: boolean;
      generatedDraft?: boolean;
      citedBinders?: number[][];
      module: string;
      declaration: string;
      modules: string[];
      libraryModule?: string;
    }
  | { kind: 'signature'; declaration: string; timeoutMs?: number }
  | { kind: 'exportRoots'; module: string; declaration: string; modules: string[]; helpers: string[] }
  | { kind: 'export'; declarations: string[] }
  | { kind: 'replay'; modules: string[]; timeoutMs?: number }
  | { kind: 'publication' }
  | { kind: 'readerBuild'; verificationSettings?: boolean };

const lake = '/lean/bin/lake';
// The build writes `.lake`, including Lake's cached configuration and `.lake/build/bin`, so the
// audit and replay never go through `lake env`. They run the pinned executables by absolute path
// over the read-only pinned packages first and the checked project build last.
const auditLeanPath = [
  ...verificationDependencies.map(({ name }) => `/work/.lake/packages/${name}/.lake/build/lib/lean`),
  '/work/.lake/build/lib/lean',
].join(':');
const commandLimit = 1024 * 1024;
/** A drafted statement's build, and the statement check's own limit. */
export const verificationBuildTimeoutMs = 5 * 60_000;
/**
 * #179 W8o: the build of a proof, when it is checked and when its package is read for publication. CH-55352's proof
 * attempt 4 (87 files) was stopped at the earlier 5 minutes with 9,119 of 9,128 Lake jobs done and about 15 project
 * modules still to build, which needed 10 to 12 minutes at the rate observed. It is the only build the owner's saved
 * checks show stopped by time; whole checks there (build, audit and replay) took up to 1,696,754 ms. A copy of that
 * project, built on an idle PC under these limits: verify's build in 475,932 ms and the publication reader build, with
 * one Lean worker, in 711,959 ms, which leaves 30 minutes about 2.5 times the slower.
 */
export const verificationProofBuildTimeoutMs = 30 * 60_000;
/** The kernel replay's limit, shared by all of a project's modules (as the publication reader shares it). */
export const verificationReplayTimeoutMs = 60 * 60_000;
/**
 * The publication declaration audit (`export-qualified-check`: declaration types and transitive axioms, and the root
 * names the proof export starts from) has its own limit. CH-55532's eight-module Mathlib proof took about 8–8.5 minutes on an idle
 * PC (a 9m28s publication check with a one-minute build) and was stopped at 600,176 ms under other load; 30 minutes
 * leaves about 3.5 times that. The task, memory and disk limits are unchanged. Verify's audit keeps `inspect`.
 */
export const publicationAuditTimeoutMs = 30 * 60_000;
const limits = {
  build: verificationBuildTimeoutMs,
  inspect: 10 * 60_000,
  signature: 60_000,
  exportRoots: 10 * 60_000,
  export: 10 * 60_000,
  // A fresh replay of all of Mathlib took 22 minutes and 8.7 GB on the 24-core reference host; the project's
  // modules alone take far less (V2).
  replay: verificationReplayTimeoutMs,
  publication: 60 * 60_000,
  readerBuild: verificationProofBuildTimeoutMs,
} as const;

/**
 * Whether a build has a proof's limits: 30 minutes, held to its memory by a scope where one can be started. Only a
 * drafted statement's single-file build does not. A supplied proof has them from its first pass (#179, Kourovka 21.128):
 * its main file holds the whole proof, and one of 50 modules' work aborted at random under a draft's data limit, which
 * counts every thread's reserved stack.
 */
export function proofBuildLimits(action: LeanAction): boolean {
  return action.kind === 'build' && (!action.draft || action.supplied === true);
}

/** A Lean command's time limit: the publication declaration audit has its own (`publicationAuditTimeoutMs`). */
export function leanActionTimeoutMs(action: LeanAction, forPublication: boolean): number {
  if (action.kind === 'signature' || action.kind === 'replay') return action.timeoutMs ?? limits[action.kind];
  if (proofBuildLimits(action)) return verificationProofBuildTimeoutMs;
  if (action.kind === 'inspect' && forPublication && !action.draft) return publicationAuditTimeoutMs;
  return limits[action.kind];
}

// The receipt records at most 48 command arguments.
const recordedArguments = 48;
/**
 * The replay as its receipt records it: the command in full, or, for a project with more modules than the receipt
 * can list, its first modules and a count of the rest. The replay itself always names every module.
 */
export function replayRecord(modules: readonly string[]): string[] {
  const command = ['/lean/bin/leanchecker', ...modules];
  if (command.length <= recordedArguments) return command;
  const shown = command.slice(0, recordedArguments - 1);
  return [...shown, '(and ' + (command.length - shown.length) + ' more project modules)'];
}

function commandFor(action: LeanAction, forPublication: boolean): string[] {
  switch (action.kind) {
    case 'readerBuild':
      return [lake, '--no-ansi', '--no-cache', '--wfail', 'build'];
    case 'build':
      return [lake, '--no-ansi', '--no-cache', ...(action.draft ? [] : ['--wfail']), 'build'];
    case 'inspect':
      return [
        '/lean/bin/lean',
        '--threads=2',
        '--run',
        '/audit.lean',
        (forPublication && !action.draft ? 'export-' : '') +
          (action.displayOnly ? 'display-' : '') +
          (action.historicalLayout ? 'historical-layout-' : '') +
          (action.format === 'legacy' ? '' : action.format + '-') +
          (action.draft ? (action.generatedDraft ? 'generated-draft' : 'draft') : 'check') +
          (action.libraryModule ? '-import' : ''),
        action.module,
        action.declaration,
        ...(action.citedBinders?.length ? ['--cited-binders', JSON.stringify(action.citedBinders)] : []),
        ...(action.libraryModule ? [action.libraryModule] : []),
        ...action.modules,
      ];
    case 'signature':
      return ['/lean/bin/lean', '--threads=2', '--run', '/audit.lean', 'signature', 'Verification', action.declaration];
    case 'exportRoots':
      return [
        '/lean/bin/lean',
        '--threads=2',
        '--run',
        '/audit.lean',
        action.module,
        action.declaration,
        ...action.modules,
        '--',
        ...action.helpers,
      ];
    case 'export':
      return ['/usr/bin/bash', '-c', proofExportCommand, 'proof-export', ...action.declarations];
    case 'replay':
      // V2 (CH-119): every project declaration is replayed through the kernel, over the pinned Mathlib build. A
      // `--fresh` replay of the whole import closure needed more than the 23 GB of the machine that ran CH-119.
      return ['/lean/bin/leanchecker', ...action.modules];
    case 'publication':
      return [
        '/usr/bin/bash',
        '-c',
        [
          'set -euo pipefail',
          '/lean/bin/lake --no-ansi --no-cache --wfail build </dev/null >&2',
          'test -f .lake/build/lib/lean/Verification.olean',
          'tar --create --file=- --sort=name --format=gnu --mtime=@0 --owner=0 --group=0 --numeric-owner --directory=.lake/build/lib/lean . | sha256sum',
        ].join('\n'),
      ];
  }
}

/**
 * The per-process limits of a sandboxed Lean command. #179 W8o: a build held to its memory by a scope has no address
 * or data limit, which would count every thread's 256 MiB stack reservation.
 */
/**
 * #179 W8o: the memory of a verify proof build's scope, the publication build's limit. Only a test changes it, to stop
 * one small build on a real limit.
 */
export const verificationBuildScope = { memoryBytes: verificationBuildMemoryBytes };

export function verificationProcessLimits(memoryScoped: boolean, addressLimitBytes: number): string[] {
  return [
    ...(memoryScoped
      ? []
      : [
          '--as=' + addressLimitBytes,
          // The limit counts reserved private memory, including the 256 MiB thread stacks: an audit
          // with a heavy native computation reserved 8.3 GiB and a fresh full-Mathlib replay 8.7 GB.
          '--data=' + 16 * 1024 ** 3,
        ]),
    '--core=0',
    '--fsize=' + 2 * 1024 ** 3,
  ];
}

export async function runVerificationSandbox(
  project: string,
  driver: string | null,
  toolchain: VerificationToolchain,
  action: LeanAction,
  signal: AbortSignal,
  addressLimitBytes = 32 * 1024 ** 3,
  limitPublicationResources = false,
  macBinding: MacVerificationBinding = { unconfirmed: false }
): Promise<VerificationCommandRun> {
  const args = commandFor(action, limitPublicationResources);
  const recorded = action.kind === 'replay' ? replayRecord(action.modules) : args;
  const interrupted = {
    args: recorded,
    stdout: '',
    stderr: '',
    outcome: 'interrupted',
    exitCode: null,
    outputLimited: false,
  } as const;
  if (signal.aborted) return interrupted;
  const publication = action.kind === 'publication';
  const readerBuild = action.kind === 'readerBuild';
  const verificationBuild = action.kind === 'readerBuild' && action.verificationSettings;
  const boundedBuild = publication || readerBuild;
  const writableBuild = action.kind === 'build' || boundedBuild;
  const capture = await fs.realpath(await fs.mkdtemp(path.join(path.dirname(project), 'lean-command-')));
  const captureIdentity = await fs.lstat(capture);
  const audit =
    process.platform === 'linux' && action.kind === 'inspect' && limitPublicationResources
      ? {
          unit: path.basename(capture) + '.scope',
          counterFile: path.join(capture, 'audit-limits'),
        }
      : undefined;
  const run = async (
    launch: Pick<
      ProcessOptions,
      'binary' | 'args' | 'env' | 'cwd' | 'solveDirectory' | 'macMemory' | 'macBinding' | 'memoryLimitBytes'
    >
  ): Promise<VerificationCommandRun> => {
    if (signal.aborted) return interrupted;
    const started = performance.now();
    const child = new NativeProcess({
      ...launch,
      signal,
      timeoutMs: leanActionTimeoutMs(action, limitPublicationResources),
      maxBytes: action.kind === 'inspect' ? 8 * commandLimit : commandLimit,
      capture,
    });
    try {
      if (!signal.aborted) child.end();
    } finally {
      await child.done;
    }
    const elapsedMs = Math.round(performance.now() - started);
    const [stdout = '', stderr = ''] = await Promise.all(
      ['stdout', 'stderr'].map((stream) => fs.readFile(path.join(capture, stream + '.ndjson'), 'utf8').catch(() => ''))
    );
    const auditEvidence =
      action.kind === 'inspect'
        ? {
            auditObservation: {
              exitCode: child.exitCode,
              signal: child.exitSignal,
              elapsedMs,
              cgroupCounters: audit ? await fs.readFile(audit.counterFile, 'utf8').catch(() => '') : '',
              memoryLimit: child.macMemoryExceeded,
              ...(audit && { scopeResult: await publicationAuditResult(audit.unit) }),
            },
          }
        : {};
    if (launch.solveDirectory && !child.localProcessStopped)
      return unavailableBecause(
        { ...interrupted, stdout, stderr, outcome: 'unavailable', ...auditEvidence },
        'its process could not be confirmed stopped'
      );
    if (child.macDiskLimit)
      return {
        ...interrupted,
        stdout,
        stderr,
        outcome: 'unavailable',
        diskLimit: child.macDiskLimit,
        ...auditEvidence,
      };
    const outcome =
      child.macControlFailed && !signal.aborted && !child.deadlineExpired
        ? 'unavailable'
        : child.macMemoryExceeded && !signal.aborted && child.localProcessStopped
          ? 'oom'
          : verificationCommandOutcome({
              aborted: signal.aborted,
              timedOut: child.deadlineExpired || child.failure === 'timeout',
              failed: Boolean(child.failure) || child.macControlFailed || !child.localProcessStopped,
              exitCode: launch.solveDirectory && child.exitCode === 137 ? null : child.exitCode,
              stderr,
            });
    const result: VerificationCommandRun = {
      args: recorded,
      stdout,
      stderr,
      outcome,
      exitCode: outcome === 'exited' ? child.exitCode : null,
      outputLimited: child.failure === 'output_limit',
      ...auditEvidence,
    };
    return outcome === 'unavailable' ? unavailableBecause(result, processReason(child)) : result;
  };
  if (process.platform === 'darwin') {
    try {
      if (process.arch !== 'arm64' || boundedBuild || limitPublicationResources || macBinding.unconfirmed)
        return unavailableBecause(
          { ...interrupted, outcome: 'unavailable' },
          macBinding.unconfirmed
            ? 'an earlier macOS job could not be confirmed stopped'
            : 'this Mac cannot run it in the verification sandbox'
        );
      if (writableBuild) await fs.mkdir(path.join(project, '.lake', 'packages'), { recursive: true, mode: 0o700 });
      return await withMacVerificationJob(
        await fs.realpath(project),
        driver ? await fs.realpath(driver) : null,
        toolchain,
        await fs.realpath(capture),
        args,
        writableBuild,
        addressLimitBytes,
        macBinding,
        signal,
        async (launch, publicDiagnostics) => {
          const result = await run(launch);
          const isAudit = action.kind === 'inspect' || action.kind === 'exportRoots' || action.kind === 'signature';
          const sanitized = {
            ...result,
            stdout: publicDiagnostics(result.stdout),
            stderr: publicDiagnostics(result.stderr),
          };
          if (isAudit && result.exitCode === 0) rawAuditStdout.set(sanitized, result.stdout);
          const reason = unavailableReasons.get(result);
          return reason ? unavailableBecause(sanitized, reason) : sanitized;
        }
      );
    } catch {
      return signal.aborted
        ? interrupted
        : unavailableBecause({ ...interrupted, outcome: 'unavailable' }, 'the macOS job could not be started');
    } finally {
      if (!macBinding.unconfirmed && (await samePrivateDirectory(capture, captureIdentity)))
        await removeVerificationScratch(capture);
    }
  }
  let buildMount: Awaited<ReturnType<typeof publicationBuildMount>> | undefined;
  let auditStopAttempted = false;
  try {
    const libraries: string[] = [];
    if (readerBuild) {
      for (const { name } of verificationDependencies) {
        const relative = name + '/.lake/build/lib';
        const source = path.join(toolchain.packages, relative);
        const target = '/work/.lake/packages/' + relative;
        const stat = await fs.stat(source).catch((error) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw error;
        });
        libraries.push(
          ...(stat?.isDirectory() ? ['--ro-bind', source, target] : ['--tmpfs', target, '--remount-ro', target])
        );
      }
    }
    const mounts = [
      '--unshare-all',
      '--die-with-parent',
      '--new-session',
      '--clearenv',
      ...(boundedBuild ? ['--unshare-user', '--disable-userns'] : []),
      '--ro-bind',
      '/usr/lib',
      '/usr/lib',
      '--ro-bind',
      '/lib',
      '/lib',
      '--ro-bind',
      '/lib64',
      '/lib64',
      ...(publication
        ? ['--ro-bind', '/usr/bin', '/usr/bin', '--symlink', '/usr/bin', '/bin']
        : ['--ro-bind', '/usr/bin/git', '/usr/bin/git', '--ro-bind', '/usr/bin/prlimit', '/usr/bin/prlimit']),
      ...(action.kind === 'export'
        ? ['--ro-bind', '/usr/bin/bash', '/usr/bin/bash', '--ro-bind', '/usr/bin/sha256sum', '/usr/bin/sha256sum']
        : []),
      '--ro-bind',
      path.dirname(toolchain.bin),
      '/lean',
      '--ro-bind',
      project,
      '/work',
      ...(driver ? ['--ro-bind', driver, '/audit.lean'] : []),
      ...(readerBuild
        ? ['--bind', '.', '/work/.lake']
        : publication
          ? ['--size', String(publicationBuildBytes), '--tmpfs', '/work/.lake', '--dir', '/work/.lake/packages']
          : [writableBuild ? '--bind' : '--ro-bind', path.join(project, '.lake'), '/work/.lake']),
      // Lake records cache files inside pinned packages while building (for example ProofWidgets'
      // widget lock hash). The build sees the packages through an overlay whose writes go to a tmpfs
      // discarded with the sandbox; the audit and replay read the unmodified read-only packages.
      ...(writableBuild
        ? verificationPackageOverlay(toolchain.packages, '/work/.lake/packages')
        : ['--ro-bind', toolchain.packages, '/work/.lake/packages']),
      ...libraries,
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--tmpfs',
      '/tmp',
      '--dir',
      '/tmp/home',
      '--setenv',
      'LANG',
      'C',
      '--setenv',
      'HOME',
      '/tmp/home',
      '--setenv',
      'TMPDIR',
      '/tmp',
      '--setenv',
      'GIT_CONFIG_NOSYSTEM',
      '1',
      '--setenv',
      'GIT_TERMINAL_PROMPT',
      '0',
      '--setenv',
      'LEAN_NUM_THREADS',
      // Lake and all publication build processes share one bounded task group.
      writableBuild && (publication || limitPublicationResources) ? '1' : '2',
      // Lean's default thread stacks cannot be created under the address limit, while 64 MiB is
      // too shallow for kernel reduction of a moderate native_decide computation.
      '--setenv',
      'LEAN_STACK_SIZE_KB',
      '262144',
      ...(writableBuild ? [] : ['--setenv', 'LEAN_PATH', auditLeanPath]),
      '--setenv',
      'PATH',
      '/lean/bin:/usr/bin',
      '--chdir',
      '/work',
    ];
    if (signal.aborted) return interrupted;
    if (readerBuild) buildMount = await publicationBuildMount();
    // #179 W8o: a build is held to its memory by a scope, not by per-process address and data limits. Those count
    // every thread's 256 MiB stack reservation, and Lean starts threads beyond LEAN_NUM_THREADS: CH-55352's proof
    // attempt 4 lost the two modules with the most kernel decisions (64 and 38) to "failed to create thread" under
    // the 16 GiB data limit, while the proof session had built them. Where no scope can be started, a verify build
    // keeps the per-process limits, and so does a drafted statement's single-file build, whose failure is the draft's.
    // The publication builds always run in their own memory scope, so they have neither limit.
    const scopedBuild = proofBuildLimits(action) && !limitPublicationResources && (await memoryScopeAvailable());
    const sandboxArgs = [
      ...mounts,
      '--',
      '/usr/bin/prlimit',
      ...verificationProcessLimits(scopedBuild || publication || readerBuild, addressLimitBytes),
      '--',
      ...args,
    ];
    // V2: the kernel replay is held to the same memory limit as a proof session's commands.
    const scopeLimit = scopedBuild
      ? verificationBuildScope.memoryBytes
      : action.kind === 'replay' && !limitPublicationResources && (await memoryScopeAvailable())
        ? sessionMemoryBytes()
        : undefined;
    const checked = await run({
      ...(publication || readerBuild || limitPublicationResources
        ? publicationReplayScope(
            sandboxArgs,
            buildMount
              ? {
                  ...buildMount,
                  project,
                  packages: toolchain.packages,
                  timeoutMs: leanActionTimeoutMs(action, limitPublicationResources),
                  ...(verificationBuild && { umask: process.umask() }),
                }
              : undefined,
            audit
          )
        : {
            binary: '/usr/bin/bwrap',
            args: sandboxArgs,
            env: {
              PATH: '/usr/bin:/bin',
              LANG: 'C',
              // systemd-run reaches the user manager as the availability probe did.
              ...(scopeLimit && process.env.XDG_RUNTIME_DIR && { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }),
              ...(scopeLimit &&
                process.env.DBUS_SESSION_BUS_ADDRESS && {
                  DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
                }),
            },
            ...(scopeLimit && { memoryLimitBytes: scopeLimit }),
          }),
      cwd: project,
    });
    if (!audit) return checked;
    auditStopAttempted = true;
    if (await closePublicationAuditScope(audit.unit)) return checked;
    if (checked.auditObservation) checked.auditObservation.scopeStopUnconfirmed = true;
    return unavailableBecause(
      { ...checked, outcome: 'unavailable', exitCode: null },
      'its memory scope could not be confirmed stopped'
    );
  } finally {
    try {
      if (audit && !auditStopAttempted) await closePublicationAuditScope(audit.unit);
      await buildMount?.close();
    } finally {
      await fs.rm(capture, { recursive: true, force: true });
    }
  }
}

/** Classify a finished sandbox command. Bubblewrap reports a signal-killed child as 128 + signal. */
export function verificationCommandOutcome(observed: {
  aborted: boolean;
  timedOut: boolean;
  failed: boolean;
  exitCode: number | null;
  stderr: string;
}): VerificationCommandOutcome {
  const { aborted, timedOut, failed, exitCode, stderr } = observed;
  if (aborted) return 'interrupted';
  if (timedOut) return 'timeout';
  if (
    exitCode !== 0 &&
    (exitCode === 137 ||
      /out of memory|cannot allocate memory|std::bad_alloc|failed to map segment from shared object/iu.test(stderr))
  )
    return 'oom';
  if (
    failed ||
    exitCode === null ||
    exitCode > 128 ||
    // A memory scope that systemd-run could not start never ran Lean (V2).
    /^(?:bwrap:|sandbox-exec:|Failed to (?:start transient scope unit|connect to bus|create bus connection)|ColdHarvest could not start or confirm cleanup of the macOS solve job\.|ColdHarvest macOS solve job failed during (?:admission|footprint sampling|disk sampling|exit reporting|teardown)\.)/mu.test(
      stderr
    )
  )
    return 'unavailable';
  return 'exited';
}

export function verificationCommandLog(run: VerificationCommandRun): Buffer {
  const metadata = JSON.stringify({ args: run.args, outcome: run.outcome, exitCode: run.exitCode });
  return Buffer.from([metadata, 'stdout:', run.stdout, 'stderr:', run.stderr, ''].join('\n'));
}
