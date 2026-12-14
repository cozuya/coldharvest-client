// Shared Codex/Claude Stop hook; adapted from one-time-research-original c0bf3d31.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A harness Stop hook event. Every field is checked or compared before it is used.
interface StopHookEvent {
  readonly hook_event_name?: unknown;
  readonly cwd?: unknown;
  readonly stop_hook_active?: unknown;
}

// What the hook process reports back to its harness.
export interface HookFailureResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function failureResult(error: Error, active = false): HookFailureResult {
  const reason = `CH_FORMAT_FAILED: ${error.message}\nFix the formatter error and run pnpm format:check. Formatting is incomplete.`;
  // One repair continuation, then a visible terminal failure. Never silently skip verification
  // merely because another Stop already continued this turn, and never request an infinite loop.
  return active
    ? {
        code: 0,
        stdout: JSON.stringify({ continue: false, stopReason: reason, systemMessage: reason }),
        stderr: reason,
      }
    : { code: 2, stdout: '', stderr: reason };
}

export async function main(): Promise<void> {
  let event: StopHookEvent | null = {};
  try {
    const input = process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8');
    if (input.trim()) event = JSON.parse(input) as StopHookEvent | null;
    if (!event || typeof event !== 'object' || Array.isArray(event))
      throw new Error('Expected a JSON hook event object.');
    if (event.hook_event_name && event.hook_event_name !== 'Stop') return;
    if (event.cwd !== undefined && (typeof event.cwd !== 'string' || !path.isAbsolute(event.cwd)))
      throw new Error('Hook cwd must be an absolute checkout path.');
    // Loaded after the event is known so a broken formatter module still follows the bounded
    // repair-then-stop protocol below instead of failing before stop_hook_active is read.
    const { formatterRoot, formatFiles } = await import('./format-scope.mts');
    const { runFormatter } = await import('./format.mts');
    const root = formatterRoot(event.cwd ?? process.cwd(), { developmentOnly: true });
    if (!root) return;
    const files = formatFiles(root, { changed: true });
    runFormatter(root, files, { write: true });
  } catch (error) {
    const result = failureResult(error as Error, event?.stop_hook_active === true);
    if (result.stdout) console.log(result.stdout);
    console.error(result.stderr);
    process.exitCode = result.code;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
