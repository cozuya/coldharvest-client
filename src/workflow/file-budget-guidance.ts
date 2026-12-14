// go-v1.8 (#46 Amendment 1): the file-budget guidance a v5 computation solve receives is server-owned text inside the
// acknowledged solve input (its `capability` component). Before any provider call the client verifies it is present
// and states the exact reserves of the pinned live limit; only then is it reported as acknowledged. It is guidance
// delivered to the model, never proof that the model read or followed it.
import { commandReserves, fileBudgetReserves, type ResearchTaskDto } from '@coldharvest/contracts/go-v1';
import { commandAllowanceProfile, fileBudgetProfile } from '../providers/profile-format.ts';
import type { ExecutionRequest } from '../providers/types.ts';
import { ServiceError } from '../service/messages.ts';

type SolveInputAssembly = NonNullable<ResearchTaskDto['solveInput']>;

export interface FileBudgetGuidance {
  readonly maxFiles: number;
  readonly salvageFiles: number;
  readonly retainedBytes: number;
  readonly reserves: { checkpointAt: number; finalizeAt: number };
  readonly instructions: number;
  // go-v1.9 (#48): a command-allowance (v6) solve's allowance and reserves, and its round-trip guidance; null before v6.
  readonly commands: {
    readonly maxCommands: number;
    readonly reserves: { checkpointAt: number; finalizeAt: number };
    readonly instructions: number;
    readonly roundTripInstructions: number;
  } | null;
}

/** The pinned budget of a v5 native computation solve, or null for every other task. */
export function fileBudgetLimits(task: Pick<ExecutionRequest['task'], 'profile' | 'kind'>) {
  const profile = task.profile;
  if (task.kind !== 'solve' || !fileBudgetProfile(profile) || !profile.computation) return null;
  return profile.computation.limits;
}

/**
 * Verifies the server's file-budget guidance in the exact solve input bytes. Throws INVALID_RESPONSE when a v5
 * computation solve's capability component lacks it or states other reserves; returns null for other tasks.
 */
export function verifyFileBudgetGuidance(
  task: Pick<ExecutionRequest['task'], 'profile' | 'kind'> & { solveInput?: SolveInputAssembly | null | undefined },
  bytes: Uint8Array
): FileBudgetGuidance | null {
  const limits = fileBudgetLimits(task);
  if (!limits) return null;
  const component = task.solveInput?.components.find((value) => value.kind === 'capability');
  if (!component) throw new ServiceError('INVALID_RESPONSE');
  let spec: {
    fileBudget?: { reserves?: unknown; instructions?: unknown };
    commandAllowance?: { reserves?: unknown; instructions?: unknown };
    roundTrips?: { instructions?: unknown };
  };
  try {
    const text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(component.offset, component.offset + component.byteLength)
    );
    spec = JSON.parse(text.slice(text.indexOf('\n') + 1));
  } catch {
    throw new ServiceError('INVALID_RESPONSE');
  }
  const reserves = fileBudgetReserves(limits.maxFiles);
  const instructions = spec?.fileBudget?.instructions;
  const lines = (value: unknown): value is string[] =>
    Array.isArray(value) && value.length > 0 && value.every((line) => typeof line === 'string' && line.length > 0);
  if (JSON.stringify(spec?.fileBudget?.reserves) !== JSON.stringify(reserves) || !lines(instructions))
    throw new ServiceError('INVALID_RESPONSE');
  // go-v1.9: a v6 solve also states the command allowance's exact reserves and the round-trip guidance.
  let commands: FileBudgetGuidance['commands'] = null;
  if (commandAllowanceProfile(task.profile)) {
    const maxCommands = (limits as { maxCommands: number }).maxCommands;
    const commandReserve = commandReserves(maxCommands);
    const allowance = spec?.commandAllowance?.instructions;
    const roundTrips = spec?.roundTrips?.instructions;
    if (
      JSON.stringify(spec?.commandAllowance?.reserves) !== JSON.stringify(commandReserve) ||
      !lines(allowance) ||
      !lines(roundTrips)
    )
      throw new ServiceError('INVALID_RESPONSE');
    commands = {
      maxCommands,
      reserves: commandReserve,
      instructions: allowance.length,
      roundTripInstructions: roundTrips.length,
    };
  }
  return {
    maxFiles: limits.maxFiles,
    salvageFiles: limits.salvageFiles,
    retainedBytes: limits.retainedBytes,
    reserves,
    instructions: instructions.length,
    commands,
  };
}

/**
 * Operator text for a v5 computation solve, shown before execution: the pinned limits and reserves, and the check that
 * runs before any provider call. It never claims the check already passed (a refused solve reports its own failure).
 */
export function fileBudgetLine(task: Pick<ExecutionRequest['task'], 'profile' | 'kind'>): string | null {
  const limits = fileBudgetLimits(task);
  if (!limits) return null;
  const { checkpointAt, finalizeAt } = fileBudgetReserves(limits.maxFiles);
  const gib = (bytes: number) =>
    bytes % 1024 ** 3 === 0 ? `${bytes / 1024 ** 3} GiB` : `${Math.floor(bytes / 1024 ** 2)} MiB`;
  return (
    `File budget: ${limits.maxFiles.toLocaleString('en-US')} live files (status advice checkpoint at ` +
    `${checkpointAt.toLocaleString('en-US')}, stop at ${finalizeAt.toLocaleString('en-US')}); after a stop, up to ` +
    `${limits.salvageFiles.toLocaleString('en-US')} files and ${gib(limits.retainedBytes)} are kept as evidence. ` +
    'Before any provider call the server’s evidence guidance is checked in the solve input, and a solve without it ' +
    'is refused; the guidance is advice, not enforcement.' +
    (commandAllowanceProfile(task.profile)
      ? (() => {
          const maxCommands = (limits as { maxCommands: number }).maxCommands;
          const { checkpointAt: commandCheckpoint, finalizeAt: commandFinalize } = commandReserves(maxCommands);
          return (
            ` Command allowance: ${maxCommands.toLocaleString('en-US')} command starts (status advice checkpoint at ` +
            `${commandCheckpoint.toLocaleString('en-US')}, stop at ${commandFinalize.toLocaleString('en-US')}); command ` +
            `start number ${(maxCommands + 1).toLocaleString('en-US')} ends the attempt.`
          );
        })()
      : '')
  );
}
