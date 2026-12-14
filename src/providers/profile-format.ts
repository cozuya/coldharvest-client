// Profile-format families. go-v1.8 (#46) pins `execution-profile-v5` for every role: the v4 compact profile with a
// larger native computation file budget. Everything v4 does (compact solves, execution controls, the 400-minute
// solve deadline, settled native terminals), v5 does too; only its file-budget limits differ.
// go-v1.9 (#48) pins `execution-profile-v6`: the v5 profile with a native computation command allowance (≤ 400).
// go-v1.10 (#54) pins `execution-profile-v7`: the v6 controls, settled definite failures, native joint screen budgets
// and the go-v1.10 output grammar with rule descriptions.
type Compact = 'execution-profile-v4' | 'execution-profile-v5' | 'execution-profile-v6' | 'execution-profile-v7';
type Reliable = 'execution-profile-v3' | Compact;

/**
 * The compact profile family: execution-profile-v4 (go-v1.6/go-v1.7), execution-profile-v5 (go-v1.8) and
 * execution-profile-v6 (go-v1.9).
 */
export function compactProfile<P extends { format: string }>(
  profile: P | null | undefined
): profile is Extract<P, { format: Compact }> {
  return (
    profile?.format === 'execution-profile-v4' ||
    profile?.format === 'execution-profile-v5' ||
    profile?.format === 'execution-profile-v6' ||
    profile?.format === 'execution-profile-v7'
  );
}
/** Profiles that use the reliability fields (execution-profile-v3 and later). */
export function reliableProfile<P extends { format: string }>(
  profile: P | null | undefined
): profile is Extract<P, { format: Reliable }> {
  return profile?.format === 'execution-profile-v3' || compactProfile(profile);
}
/**
 * A file-budget profile (go-v1.8 Amendment 1): live/salvage/retained limits. execution-profile-v5 and the go-v1.9
 * execution-profile-v6 carry the same file budget.
 */
export function fileBudgetProfile<P extends { format: string }>(
  profile: P | null | undefined
): profile is Extract<P, { format: 'execution-profile-v5' | 'execution-profile-v6' | 'execution-profile-v7' }> {
  return (
    profile?.format === 'execution-profile-v5' ||
    profile?.format === 'execution-profile-v6' ||
    profile?.format === 'execution-profile-v7'
  );
}
/**
 * A go-v1.9 (#48) command-allowance profile: execution-profile-v6, with its own command limit (≤ 400), status format
 * (task-budget-v3), computation record (v4) and log (computation-log-v4).
 */
export function commandAllowanceProfile<P extends { format: string }>(
  profile: P | null | undefined
): profile is Extract<P, { format: 'execution-profile-v6' | 'execution-profile-v7' }> {
  return profile?.format === 'execution-profile-v6' || profile?.format === 'execution-profile-v7';
}
/**
 * A go-v1.10 (#54) profile: execution-profile-v7. Its definite failures settle (`executionStatus: 'failed'` with the
 * evidence), and its preparations carry the go-v1.10 output grammar and rule descriptions. Every older format keeps its
 * exact receipt semantics and grammar bytes.
 */
export function settledFailureProfile<P extends { format: string }>(
  profile: P | null | undefined
): profile is Extract<P, { format: 'execution-profile-v7' }> {
  return profile?.format === 'execution-profile-v7';
}
