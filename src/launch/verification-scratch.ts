import { redactMacVerificationPaths } from './verification-macos.ts';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { verificationDependencies, verificationScratchFlags, verificationScratchThreads } from './verification-pins.ts';
import type { VerificationToolchain } from './verification-toolchain.ts';
import { withMacProbeJob } from '../providers/codex-sandbox.ts';
import { verificationMacMemory } from './verification-pins.ts';
import { NativeProcess, type MacSolveBinding } from '../providers/process.ts';

// A durable adapter rejection can carry this fixed, path-free cause across a restart.
export const proofScratchUnavailable = 'the private proof scratch could not be prepared';

export class VerificationProofSetupError extends Error {
  readonly diagnostic: string;
  constructor(message: string, diagnostic = '') {
    super(message);
    this.diagnostic = diagnostic;
  }
}

// Only failures from an actual local sandbox/compiler check should preserve an undispatched round.
export function proofSandboxFailure(error: unknown, toolchain?: VerificationToolchain): never {
  if (!toolchain || error instanceof VerificationProofSetupError) throw error;
  throw new VerificationProofSetupError('local proof sandbox check failed', String(error));
}

export async function seedVerificationScratch(directory: string, toolchain: VerificationToolchain) {
  const mac = process.platform === 'darwin';
  const lean = path.join(toolchain.bin, 'lean');
  if (mac && (await fs.realpath(lean)) !== lean)
    throw new VerificationProofSetupError('the pinned Lean executable does not have a canonical path');
  await fs.symlink(path.dirname(toolchain.bin), path.join(directory, '.ch-lean-runtime'));
  await fs.symlink(toolchain.packages, path.join(directory, '.ch-lean-packages'));
  // All interpolated names and flags are application constants from the immutable pins.
  const libraries = verificationDependencies.map(({ name }) => '.ch-lean-packages/' + name + '/.lake/build/lib/lean');
  const script = [
    'set -eu',
    'case "${1-}" in /*|../*|*/../*|-*) exit 1;; *.lean) ;; *) exit 1;; esac',
    'test "$#" -eq 1',
    'unset LEAN_PATH',
    // Darwin's Lean runtime resolves the path used to launch it. Native sandbox
    // rules can mask the parents of the scratch link even though its target is readable.
    ...(mac ? ['runtime=$(/usr/bin/readlink .ch-lean-runtime)'] : []),
    'status=0',
    (mac ? '"$runtime/bin/lean"' : '.ch-lean-runtime/bin/lean') +
      ' ' +
      verificationScratchThreads +
      ' --run .ch-lean-check "$1" "' +
      [...libraries, '.'].join(':') +
      '" ' +
      verificationScratchFlags.join(' ') +
      ' || status=$?',
    // V2: a command stopped at the session's memory limit ends with SIGKILL; say so in words the model can act on.
    'if [ "$status" -eq 137 ]; then echo "check-lean.sh: Lean was stopped with SIGKILL (status 137), most likely for running out of memory. Split large proofs or check fewer modules at once." >&2; fi',
    'exit "$status"',
    '',
  ].join('\n');
  await fs.writeFile(path.join(directory, 'check-lean.sh'), script, { flag: 'wx', mode: 0o600 });
  await fs.copyFile(
    new URL('./verification-scratch-check.lean', import.meta.url),
    path.join(directory, '.ch-lean-check'),
    fs.constants.COPYFILE_EXCL
  );
  return lean;
}

export async function checkScratchCompiler(
  scratch: string,
  toolchain: VerificationToolchain,
  binary: string,
  sandboxArgs: string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  macBinding?: MacSolveBinding
) {
  const lean = await seedVerificationScratch(scratch, toolchain);
  await fs.writeFile(
    path.join(scratch, 'Probe.lean'),
    'module\nimport Mathlib.Data.Nat.Basic\nexample (n : Nat) : n + 0 = n := Nat.add_zero n\n',
    { flag: 'wx', mode: 0o600 }
  );
  const run = (command: string[], check: 'startup' | 'compile', timeoutMs: number) =>
    withMacProbeJob(async (solveDirectory) => {
      const proc = new NativeProcess({
        binary,
        solveDirectory,
        macBinding,
        ...(solveDirectory && { macMemory: verificationMacMemory }),
        args: [...sandboxArgs, ...(binary === '/usr/bin/sandbox-exec' ? [] : ['--']), ...command],
        cwd: scratch,
        env,
        signal,
        timeoutMs,
        maxBytes: 512 * 1024,
        keepStderr: true,
      });
      try {
        if (solveDirectory) await proc.ready;
        if (!signal.aborted) proc.end();
        await proc.done;
        if (
          proc.failure ||
          proc.macMemoryExceeded ||
          !proc.localProcessStopped ||
          proc.exitCode !== 0 ||
          (check === 'startup'
            ? !proc.stdout.startsWith('Lean (version ')
            : !(await fs.stat(path.join(scratch, 'Probe.olean')).catch(() => null))?.isFile())
        ) {
          throw new VerificationProofSetupError(
            (check === 'startup'
              ? 'pinned Lean could not start under confinement'
              : 'pinned Lean and Mathlib compiler check failed') + (proc.failure ? ' (' + proc.failure + ')' : ''),
            process.platform === 'darwin'
              ? redactMacVerificationPaths(
                  [proc.failure ?? 'exit ' + proc.exitCode, proc.stdout, proc.stderr].join('\n'),
                  [
                    [scratch, '/work'],
                    [toolchain.directory, '/lean-install'],
                    ...(env.TMPDIR ? ([[env.TMPDIR, '/tmp']] as const) : []),
                  ]
                )
              : [proc.failure ?? 'exit ' + proc.exitCode, proc.stdout, proc.stderr].join('\n')
          );
        }
      } finally {
        proc.stop();
        await proc.done;
      }
    });
  if (process.platform === 'darwin') await run([lean, '--version'], 'startup', 30_000);
  // This loads the pinned Mathlib import closure, including on the first build after installation.
  await run(['/bin/sh', 'check-lean.sh', 'Probe.lean'], 'compile', 5 * 60_000);
}
