import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';

export const diagnosticInstruction =
  'The plan gives the maximum scratch space. Free disk space and other solves can lower the local allowance. ' +
  'Before a large command, if diagnostic.json is readable beside COLDHARVEST_BUDGET_STATUS, check workspaceAllowance and runtimeAllowance (bytes). ' +
  'When COLDHARVEST_BUDGET_STATUS is set and diagnostic.py is readable beside it, run noisy diagnostics and negative controls with this guard. From the workspace, use ' +
  'python3 -I "${COLDHARVEST_BUDGET_STATUS%/*}/diagnostic.py" OUTPUT -- COMMAND [ARG ...]. ' +
  'OUTPUT is the workspace-relative file the command writes. For shell redirection, put it inside the command, ' +
  "for example -- sh -c 'python3 control.py > proof/fail.txt'. The guard checks the declared file and total scratch growth. " +
  'If it stops a writer, read the reported path and size, then clean up, checkpoint, or submit in this solve. ' +
  'Write required complete proof certificates normally. If the guard is unavailable, bound diagnostic output yourself.';

export async function installDiagnostic(
  status: string,
  config: {
    workspace: string;
    runtime?: string;
    pinned: number;
    workspaceAllowance: number;
    sharedRuntime: boolean;
    runtimeAllowance?: number | undefined;
  }
) {
  const directory = path.dirname(status);
  const stopFile = path.join(config.workspace, '.coldharvest-diagnostic-stop-' + randomUUID());
  await fs.writeFile(path.join(directory, 'diagnostic.json'), JSON.stringify({ ...config, stopFile }), {
    mode: 0o600,
    flag: 'wx',
  });
  // The optional per-command diagnostic uses Linux subreaper and procfs APIs.
  // The solve-wide wall, file and scratch monitors run independently on macOS.
  if (process.platform === 'darwin') return stopFile;
  await fs.copyFile(
    new URL('./diagnostic.py', import.meta.url),
    path.join(directory, 'diagnostic.py'),
    fs.constants.COPYFILE_EXCL
  );
  return stopFile;
}

// Only a one-way request to stop the existing execution. The helper cannot grant a new allowance.
export type DiagnosticStop = 'cleanup_unconfirmed' | 'hard_limit';
export async function diagnosticStopRequested(
  file: string | undefined,
  consume = false
): Promise<DiagnosticStop | undefined> {
  if (!file) return undefined;
  let found: DiagnosticStop | undefined;
  for (const reason of ['cleanup_unconfirmed', 'hard_limit'] as const) {
    const marker = reason === 'cleanup_unconfirmed' ? file : file + '.limit';
    try {
      if ((await fs.lstat(marker)).isFile()) {
        found ??= reason;
        // Retain the observed stop even if capture-time removal fails.
        if (consume) await fs.unlink(marker).catch(() => undefined);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return found;
}
