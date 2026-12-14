import {
  nativeTerminalSchema,
  type BudgetObservation,
  type ExecutionControl,
  type ProfileObservation,
} from '@coldharvest/contracts/go-v1';
import { ProviderError, type ExecutionIdentity, type FailureKind } from './types.ts';

export type NativeTerminal = NonNullable<ExecutionControl['terminal']>;
export type NativeControl = Pick<ExecutionControl, 'terminal' | 'localProcess' | 'localStop'>;

/** Only a terminal carrying the already observed native identity can settle its execution. */
export function boundNativeTerminal(identity: ExecutionIdentity, value: unknown): NativeTerminal {
  const parsed = nativeTerminalSchema.safeParse(value);
  if (
    !parsed.success ||
    identity.sessionId === null ||
    parsed.data.providerSessionId !== identity.sessionId ||
    parsed.data.providerRequestId !== identity.requestId
  )
    throw new ProviderError('invalid_output');
  return parsed.data;
}

export function localStopReason(failure: FailureKind | null): ExecutionControl['localStop'] {
  if (failure === 'cancelled') return 'cancelled';
  if (failure === 'storage') return 'storage_failure';
  if (failure === 'transport') return 'transport';
  if (failure === 'computation_budget') return 'computation_budget';
  if (
    failure &&
    [
      'timeout',
      'tool_limit',
      'output_limit',
      'output_budget',
      'reasoning_budget',
      'turn_limit',
      'continuation_limit',
    ].includes(failure)
  )
    return 'other_limit';
  return 'none';
}

export function executionControl(
  identity: Pick<ExecutionIdentity, 'executionId'>,
  native: NativeControl,
  observation: ProfileObservation,
  // Issue 28 B05: delivered status-file observations (bounded selection; see budget-status.ts).
  budget: readonly BudgetObservation[] = []
): ExecutionControl {
  const termination = observation.termination;
  return {
    format: 'execution-control-v1',
    clientExecutionId: identity.executionId,
    terminal: native.terminal,
    localProcess: native.localProcess,
    localStop:
      termination === 'task_timeout'
        ? 'deadline'
        : termination === 'computation_budget'
          ? 'computation_budget'
          : termination && ['tool_budget', 'output_budget', 'reasoning_budget'].includes(termination)
            ? 'other_limit'
            : native.localStop,
    budget: [...budget],
  };
}

export function hasSettledNativeControl(
  observation: ProfileObservation | undefined,
  identity: ExecutionIdentity
): boolean {
  const control = observation?.control,
    terminal = control?.terminal;
  return !!(
    terminal &&
    control?.clientExecutionId === identity.executionId &&
    control.localProcess === 'stopped' &&
    observation?.providerSubmission === 'submitted' &&
    terminal.providerSessionId === identity.sessionId &&
    terminal.providerRequestId === identity.requestId &&
    terminal.harness === (observation.provider === 'openai' ? 'codex' : 'claude_code')
  );
}

/** Withheld native identifiers remain in the original private receipt, never public control metadata. */
export function publicNativeControl(
  control: ExecutionControl,
  containsPrivate: (value: unknown) => boolean
): ExecutionControl {
  return containsPrivate(control.terminal) ? { ...control, terminal: null } : control;
}
