import { supportsNativeComputation } from '../src/providers/computation-platform.ts';
// #46 B09: the client adopts go-v1.8. New work advertises go-v1.8, older pinned plans resume under their own
// revision, execution-profile-v5 belongs to the compact family, and the decision-(a) joint-cap OpenAI API-key screen
// and resolver are accepted only as the contract admits them (go-v1.8 plans). Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  invocationPlanSchema,
  resolutionJointCapLimits,
  screenJointCapLimits,
  type ExecutionProfile,
} from '@coldharvest/contracts/go-v1';
import { researchProfileFixtures, researchSelectedFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { clientCapabilities, planClientRevision, supportsPlan } from '../src/service/profiles.ts';
import { requireNativeProfile } from '../src/providers/profile-budget.ts';
import { compactProfile, fileBudgetProfile, reliableProfile } from '../src/providers/profile-format.ts';
import { ProviderError } from '../src/providers/types.ts';

const capability = (error: unknown, detail?: string) =>
  error instanceof ProviderError &&
  error.kind === 'unsupported_capability' &&
  (detail === undefined || error.detail === detail);

const selected = await researchSelectedFixtures();
const plan18 = selected.operations.restartTarget.response.workflow.plan;
const api = (await researchProfileFixtures('openai', 'api_key')).profile;
/** The decision-(a) route for a role: gpt-6-luna at effort low reasoning inside one provider output cap. */
const jointCap = (role: 'novelty' | 'target_resolution'): ExecutionProfile => {
  const base = plan18.roleProfiles!.find((profile) => profile.role === role)!;
  return {
    ...base,
    model: { ...api.model, effort: 'low' },
    thinking: 'provider_default',
    limits: { ...(role === 'novelty' ? screenJointCapLimits : resolutionJointCapLimits) },
  } as ExecutionProfile;
};
const withProfile = (plan: typeof plan18, profile: ExecutionProfile) => ({
  ...plan,
  roleProfiles: plan.roleProfiles!.map((existing) => (existing.role === profile.role ? profile : existing)),
});

test('go-v1.8 plans and go-v1.4–v1.7 plans resume under their own revision (new work advertises go-v1.10)', () => {
  assert.equal(clientCapabilities('0.0.0-dev.0').contractRevision, 'go-v1.10');
  assert.equal(planClientRevision(plan18), 'go-v1.8');
  assert.equal(supportsPlan(plan18), true);
  assert.equal(planClientRevision(selected.targetPlan), 'go-v1.7');
  assert.equal(supportsPlan(selected.targetPlan), true);
  for (const revision of ['go-v1.4', 'go-v1.5', 'go-v1.6', 'go-v1.7'] as const)
    assert.equal(planClientRevision({ contractRevision: revision }), revision);
});

test('execution-profile-v5 belongs to the compact family and is a file-budget profile; v4 is not', () => {
  const solve = plan18.roleProfiles!.find((profile) => profile.role === 'solve')!;
  assert.equal(solve.format, 'execution-profile-v5');
  assert.deepEqual([compactProfile(solve), reliableProfile(solve), fileBudgetProfile(solve)], [true, true, true]);
  const v4 = selected.targetPlan.roleProfiles!.find((profile) => profile.role === 'solve')!;
  assert.deepEqual([compactProfile(v4), reliableProfile(v4), fileBudgetProfile(v4)], [true, true, false]);
  assert.deepEqual([compactProfile(api), reliableProfile(api), compactProfile(undefined)], [false, false, false]);
  // Non-computation v5 roles run like v4 roles.
  for (const profile of plan18.roleProfiles!.filter((p) => !('computation' in p) || !p.computation))
    if (supportsNativeComputation() || !('computation' in profile && profile.computation))
      requireNativeProfile(profile);
});

test('a v5 native computation solve runs like v4 on a supported native host', () => {
  const solve = plan18.roleProfiles!.find(
    (profile) => profile.role === 'solve' && 'computation' in profile && profile.computation
  )!;
  assert.ok(solve, 'the go-v1.8 fixture solve declares computation');
  if (supportsNativeComputation()) requireNativeProfile(solve);
  else
    assert.throws(
      () => requireNativeProfile(solve),
      (error) => capability(error, 'native sandbox computation requires Linux, WSL2, or Apple silicon macOS')
    );
});

test('joint-cap OpenAI API-key screens and resolvers are accepted only as go-v1.8 plans admit them', () => {
  for (const role of ['novelty', 'target_resolution'] as const) {
    const profile = jointCap(role);
    // The contract admits the shape only in a go-v1.8 plan: a go-v1.7 plan carrying it is invalid for that reason
    // (a go-v1.8 plan raises no such issue), so it never reaches an older execution.
    const onlyGoV18 = 'API-key screens that reason inside the output cap exist only in go-v1.8 and later plans.';
    const issues = (plan: unknown) =>
      (invocationPlanSchema.safeParse(plan).error?.issues ?? []).map((issue) => issue.message);
    assert.equal(issues(withProfile(plan18, profile)).includes(onlyGoV18), false, role);
    assert.equal(issues(withProfile({ ...plan18, contractRevision: 'go-v1.7' }, profile)).includes(onlyGoV18), true);
  }
});
