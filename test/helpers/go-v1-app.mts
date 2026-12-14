// The go-v1 controller behind the argument parser, for the go-v1 tests that remain until the go-v1 runtime
// is removed. The installed commands no longer run this code: `src/app.ts` dispatches every research
// command to the go-v2 controller (`src/launch/commands.ts`).
import { parseArguments } from '../../src/args.ts';
import type { CliContext } from '../../src/context.ts';
import { localCommand, type LocalOptions } from '../../src/development/commands.ts';
import { EXIT } from '../../src/exit-codes.ts';
import { presentUsageError } from '../../src/presenter.ts';

export type RunOptions = LocalOptions;
export async function run(argv: readonly string[], context: CliContext, options: RunOptions = {}): Promise<number> {
  const parsed = parseArguments(argv);
  if (!parsed.ok) {
    presentUsageError(context, parsed.message);
    return EXIT.usage;
  }
  const { command } = parsed;
  switch (command.kind) {
    case 'login':
    case 'setup':
    case 'logout':
    case 'go':
    case 'run':
    case 'target':
    case 'resume':
    case 'seed':
      return localCommand(command, context, options);
    case 'sync':
      return localCommand({ kind: 'sync', path: command.path }, context, options);
    default:
      throw new Error(`The go-v1 test entry does not run \`${command.kind}\`.`);
  }
}
