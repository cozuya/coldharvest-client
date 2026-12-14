// Source-only operator tool. Never run by check/test/CI or included in the installed package.
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { SubscriptionExecutor } from '../src/providers/subscription.ts';
import { readPrivate, validateRequest } from '../src/providers/storage.ts';
import { ProviderError } from '../src/providers/types.ts';
import { withInterrupt } from '../src/interrupt.ts';

export async function nativeSmoke(args: string[]): Promise<number> {
  // Parse the explicit operator authorization before reading private input or probing a CLI.
  if (
    args.length !== 5 ||
    args[0] !== '--authorize-native-usage' ||
    args[1] !== '--request' ||
    args[3] !== '--state' ||
    !path.isAbsolute(args[2]!) ||
    !path.isAbsolute(args[4]!)
  ) {
    process.stderr.write(
      'Usage: node scripts/native-smoke.mts --authorize-native-usage --request <absolute-private-json> --state <absolute-new-directory>\n'
    );
    return 2;
  }
  return withInterrupt(async (signal) => {
    try {
      const requestFile = args[2]!;
      const request = validateRequest(
        JSON.parse(await readPrivate(path.dirname(requestFile), path.basename(requestFile)))
      );
      const root = args[4]!;
      await fs.mkdir(root, { mode: 0o700 }); // Must be new, never an existing user/result directory.
      const executor = new SubscriptionExecutor({ root, timeoutMs: 60000 });
      const prepared = await executor.prepare(request, signal);
      const outcome = await executor.dispatch(prepared, signal);
      process.stdout.write(
        `NATIVE_SMOKE_${outcome.state === 'returned' && !outcome.failure ? 'PASS' : 'STOP'} provider=${request.task.model.provider} state=${outcome.state} reason=${outcome.failure ?? 'none'}\n`
      );
      return outcome.state === 'returned' && !outcome.failure ? 0 : signal.aborted ? 130 : 1;
    } catch (error) {
      process.stderr.write(
        `NATIVE_SMOKE_STOP reason=${signal.aborted ? 'cancelled' : error instanceof ProviderError ? error.kind : 'local_input_or_storage'}\n`
      );
      return signal.aborted ? 130 : 1;
    }
  });
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await nativeSmoke(process.argv.slice(2));
