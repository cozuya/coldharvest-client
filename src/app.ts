// Parse first, then dispatch. The go-v2 controller (src/launch/commands.ts) gates research entry locally and
// drives every research command.
import { parseArguments, type Command } from './args.ts';
import type { CliContext } from './context.ts';
import { EXIT } from './exit-codes.ts';
import path from 'node:path';
import { resolveResultsPath } from './paths.ts';
import { isWslWindowsPath, wslWindowsDriveMessage } from './windows.ts';
import { presentHelp, presentUsageError, presentWelcome, usesClack } from './presenter.ts';

import { launchCommand, type LaunchOptions } from './launch/commands.ts';
import { finalSummary } from './launch/run-summary.ts';
import { LocalUi, PromptCancelled } from './ui/local.ts';
import { withInterrupt } from './interrupt.ts';
import { launchJournalRoot } from './launch/journal.ts';
import {
  offerUpdate,
  registerCommand,
  updateColdHarvest,
  updateUnderWay,
  type UpdateOptions,
} from './launch/update.ts';
export type RunOptions = LaunchOptions & {
  /** 0.1.34: tests replace what `update` runs and downloads, where this copy is, and the day. */
  readonly update?: Pick<UpdateOptions, 'host' | 'cliPath'> & { readonly now?: Date };
};

/** `update` itself, or the once-a-day question before another command. Null: go on with that command. */
async function update(context: CliContext, options: RunOptions, asked: boolean): Promise<number | null> {
  const ui = new LocalUi(context);
  const state = path.dirname(launchJournalRoot(context.env, context.profile));
  try {
    return await withInterrupt(async (signal) => {
      try {
        return await (asked ? updateColdHarvest : offerUpdate)({ ...options.update, context, state, ui, signal });
      } catch (error) {
        if (signal.aborted || error instanceof PromptCancelled) return EXIT.interrupted;
        throw error;
      }
    });
  } finally {
    await ui.close();
  }
}
/** Commands that only print, or that take the update's own lock. */
const unregistered = ['welcome', 'version', 'help', 'alias', 'update'];
/**
 * Whether "Update now?" may come before this command: on a terminal, for a command that talks to the service, and
 * never where the person said not to be asked (`--yes`, `--json`, `--no-wait`).
 */
const mayOfferUpdate = (command: Command, context: CliContext) =>
  ![...unregistered, 'logout', 'seed', 'recritique'].includes(command.kind) &&
  !('yes' in command && command.yes) &&
  !('json' in command && command.json) &&
  !('noWait' in command && command.noWait) &&
  usesClack(context) &&
  context.stdin?.isTTY === true;

async function aliasCommand(action: string): Promise<number> {
  // The JS helper is intentionally dependency-free.
  const moduleUrl = new URL('../scripts/shortcut.mjs', import.meta.url).href;
  const { shortcutCommand } = (await import(moduleUrl)) as {
    shortcutCommand: (action: string | undefined) => Promise<number>;
  };
  return shortcutCommand(action);
}

/**
 * 0.1.25: a standard global install adds `ch` on its first command (npm runs no install script of ours). Optional: a
 * helper that cannot be loaded or fails changes nothing, and the command goes on. Whether `ch` was added.
 */
async function firstRunShortcut(context: CliContext): Promise<boolean> {
  const line = await import(new URL('../scripts/shortcut.mjs', import.meta.url).href)
    .then((helper: { firstRunShortcut: (options: { env: Readonly<NodeJS.ProcessEnv> }) => Promise<string | null> }) =>
      helper.firstRunShortcut({ env: context.env })
    )
    .catch(() => null);
  // Standard error, so a command's machine-readable output (`go --json`) stays exactly that.
  if (line) context.stderr.write(line + '\n');
  return line !== null;
}

async function dispatch(command: Command, context: CliContext, options: RunOptions): Promise<number> {
  switch (command.kind) {
    case 'version':
      context.stdout.write(`${context.version}\n`);
      return EXIT.ok;
    case 'welcome':
      await presentWelcome(context);
      return EXIT.ok;
    case 'help':
      presentHelp(context);
      return EXIT.ok;
    case 'alias':
      return aliasCommand(command.action);
    case 'update':
      return (await update(context, options, true))!;
    case 'login':
    case 'setup':
    case 'logout':
    case 'go':
    case 'target':
    case 'close':
    case 'resume':
    case 'helpers':
    case 'check':
    case 'novelty':
    case 'verify':
    case 'publish':
    case 'seed':
    case 'recritique':
    case 'sync':
      return launchCommand(command, context, options);
    case 'run':
      return launchCommand(
        {
          kind: 'run',
          target: command.problem.kind === 'number' ? command.problem.problemNo : command.problem.problemId,
          fresh: command.fresh,
          ...(command.afterSolve && { afterSolve: command.afterSolve }),
          ...(command.slot !== undefined && { slot: command.slot }),
          ...(command.yes && { yes: true as const }),
          ...(command.hint && { hint: command.hint }),
          ...(command.providers && { providers: command.providers }),
        },
        context,
        options
      );
  }
}

/** A command refused before it began. What `--json` promises on standard output is still written. */
function refusedSummary(command: Command, context: CliContext, message: string): number {
  // #192 (W5): `go --json` ends with its one-line summary whatever stops it, this refusal included.
  if (command.kind === 'go' && command.json)
    context.stdout.write(
      `${JSON.stringify(finalSummary({ outcome: 'needs_setup', message }, EXIT.setup, `${context.commandName} login`))}\n`
    );
  // #192 W8: so does `login --json`.
  if (command.kind === 'login' && command.json)
    context.stdout.write(`${JSON.stringify({ outcome: 'failed', exitCode: EXIT.setup })}\n`);
  return EXIT.setup;
}

export async function run(argv: readonly string[], context: CliContext, options: RunOptions = {}): Promise<number> {
  const parsed = parseArguments(argv);
  if (!parsed.ok) {
    presentUsageError(context, parsed.message);
    return EXIT.usage;
  }
  const { command } = parsed;
  const cwd = context.invocationCwd;
  const supplied = command.kind === 'go' || command.kind === 'sync' ? command.path : null;
  const result =
    supplied === null || (!cwd && !path.isAbsolute(supplied))
      ? null
      : resolveResultsPath(cwd ?? path.parse(supplied).root, supplied);
  // #114: an explicit results folder is also refused when a Windows drive is mounted below it.
  let onWindowsDrive = false;
  if ((await isWslWindowsPath(cwd, context.env)) || (await isWslWindowsPath(result, context.env, { within: true }))) {
    onWindowsDrive = true;
    context.stderr.write(wslWindowsDriveMessage + '\n');
    const readOnly =
      command.kind === 'welcome' ||
      command.kind === 'version' ||
      command.kind === 'help' ||
      (command.kind === 'alias' && command.action === 'status');
    if (!readOnly) {
      const retry = 'Change to a Linux directory and choose a Linux results path before retrying.';
      context.stderr.write(retry + '\n');
      return refusedSummary(command, context, `${wslWindowsDriveMessage} ${retry}`);
    }
    if (usesClack(context) && context.stdin?.isTTY) {
      try {
        const proceed = await new LocalUi(context).confirm(
          'Continue with this read-only command?',
          new AbortController().signal
        );
        if (proceed !== true) return EXIT.ok;
      } catch (error) {
        if (error instanceof PromptCancelled) return EXIT.interrupted;
        throw error;
      }
    }
  }
  // A read-only command allowed on a Windows drive changes nothing, the shortcut included.
  // The `ch` just added (first on PATH, running this CLI) is the name this command's own lines then say.
  if (command.kind !== 'alias' && command.kind !== 'version' && !onWindowsDrive && (await firstRunShortcut(context)))
    if (context.commandName === 'coldharvest') context = { ...context, commandName: 'ch' };
  const offered = async () =>
    (!onWindowsDrive && mayOfferUpdate(command, context) ? await update(context, options, false) : null) ??
    dispatch(command, context, options);
  // 0.1.34: an installed copy's files are never replaced under a command, from its first question on, whatever it does.
  if (context.profile.kind !== 'release' || unregistered.includes(command.kind)) return offered();
  const release = await registerCommand(path.dirname(launchJournalRoot(context.env, context.profile)));
  if (!release) {
    context.stderr.write(updateUnderWay + '\n');
    return refusedSummary(command, context, updateUnderWay);
  }
  try {
    return await offered();
  } finally {
    await release();
  }
}
