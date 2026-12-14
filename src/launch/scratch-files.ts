/**
 * Sandbox and tool scratch in a solve's captured workspace (server #148 P1, `isScratchRunFile` in the server's
 * `packages/db/src/accounts/public-files.ts`). Such a file is never research: the client leaves it out of the
 * snapshot it uploads, so the server's public file list and a solve's produced paths agree. The server applies the
 * same rule at read time to captures delivered before this one.
 */

/** Top-level directories that only hold a sandbox's or a tool's scratch, such as Codex's bubblewrap mount targets. */
const scratchRoots = new Set(['tmp', '.tmp']);
/** Directories anywhere in the path that hold caches or build products, never research. */
const scratchDirectories = new Set([
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.ipynb_checkpoints',
  'node_modules',
  '.git',
  '.lake',
]);
/** File names that only mark a lock or an editor's or a system's bookkeeping. */
const scratchNames = new Set(['lock', '.lock', '.DS_Store', 'Thumbs.db']);
/** Interpreter caches, lock and pid markers, editor swap and backup files. */
const scratchSuffix = /(\.(pyc|pyo|lck|pid|swp|swo)|~)$/u;

/** Whether a research file at this snapshot path is scratch. An empty file carries nothing to read. */
export function isScratchRunFile(relativePath: string, byteLength: number): boolean {
  if (byteLength === 0) return true;
  const segments = relativePath.split('/');
  const name = segments.at(-1) ?? '';
  return (
    (segments.length > 1 && scratchRoots.has(segments[0]!)) ||
    segments.slice(0, -1).some((segment) => scratchDirectories.has(segment)) ||
    scratchNames.has(name) ||
    scratchSuffix.test(name)
  );
}
