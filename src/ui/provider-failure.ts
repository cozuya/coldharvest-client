import { nativeJointBudget, type ExecutionControl, type ExecutionProfile } from '@coldharvest/contracts/go-v1';
import type { FailureKind } from '../providers/types.ts';

// Retained legacy output_limit receipts were also used for tool/continuation limits.
// Keep their label broad; new executions record those limits separately.
export function providerFailure(reason: FailureKind, control?: ExecutionControl, profile?: ExecutionProfile): string {
  switch (reason) {
    case 'tool_limit':
      return 'tool-call limit reached';
    case 'turn_limit':
      return 'provider turn limit reached';
    case 'timeout':
      return control?.localStop === 'other_limit'
        ? 'local process or cleanup timeout'
        : 'task execution deadline reached';
    case 'output_limit':
      if (control)
        return control.localStop === 'other_limit'
          ? 'local output capture limit reached'
          : // Native output_limit also covers context-window and session-size errors (issue 28 B03-R2-P3b).
            'provider output or context limit reached';
      return 'output-size or provider output limit reached';
    case 'output_budget':
      // go-v1.10 (#54): a native screen or resolver whose harness reports no separate reasoning has one joint budget.
      return profile?.format === 'execution-profile-v7' && nativeJointBudget(profile)
        ? `reported token budget exceeded (one ${profile.limits.maxOutputTokens!.toLocaleString('en-US')}-token budget for output and reasoning together)`
        : 'reported output-token budget exceeded';
    case 'reasoning_budget':
      return 'reported reasoning-token budget exceeded';
    case 'computation_budget':
      return 'observed computation limit exceeded';
    case 'continuation_limit':
      return 'HTTP continuation limit reached';
    case 'refusal':
      return 'provider policy rejection';
    default:
      return reason.replaceAll('_', ' ');
  }
}
