import { test } from 'node:test';
import assert from 'node:assert/strict';
import { researchProfileFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { estimateTokens, apiEquivalentEstimate, type PricingUsage } from '../src/providers/usage-estimate.ts';
import { spendPricingAsOf, spendPricingDate } from '../src/providers/usage-report.ts';
import { ProfileBudget } from '../src/providers/profile-budget.ts';
import { profileObservation } from '../src/ui/profile-observation.ts';
import type { ExecutionOutcome } from '../src/providers/types.ts';
const usage: PricingUsage = { input: 1000, output: 1000, read: 200, write: 100, shortWrite: 60, longWrite: 40 };
for (const provider of ['openai', 'anthropic'] as const) {
  test(`${provider} API-equivalent pricing uses distinct cache categories and per-request context tiers`, async () => {
    const { profile } = await researchProfileFixtures(provider, 'api_key');
    assert.equal(estimateTokens(profile, [usage]), provider === 'openai' ? 590 : 618);
    const large = { ...usage, input: 300000 };
    assert.equal(estimateTokens(profile, [large]), provider === 'openai' ? 60729 : 152588);
    assert.equal(estimateTokens(profile, [usage, large]), provider === 'openai' ? 61319 : 153205);
    for (const field of ['input', 'output', 'read', 'write', 'shortWrite', 'longWrite'] as const)
      for (const invalid of [null, -1, NaN, Number.MAX_SAFE_INTEGER + 1])
        assert.equal(estimateTokens(profile, [{ ...usage, [field]: invalid }]), null, field);
    assert.equal(estimateTokens(profile, [{ ...usage, longWrite: 41 }]), null);
    assert.equal(estimateTokens(profile, [{ ...usage, write: 0 }]), null);
    assert.equal(
      estimateTokens(profile, [{ ...usage, write: 0, shortWrite: null, longWrite: null }]),
      provider === 'openai' ? 582 : 602
    );
    assert.equal(estimateTokens(profile, []), null);
    assert.equal(estimateTokens({ ...profile, model: { ...profile.model, mode: 'subscription' } }, [usage]), null);
    assert.equal(estimateTokens({ ...profile, model: { ...profile.model, modelId: 'unknown-model' } }, [usage]), null);
    const retrieval = { searchCalls: 3, failedSearchCalls: 1, fetchCalls: 2, failedFetchCalls: 1 };
    assert.equal(apiEquivalentEstimate(profile, null, retrieval)?.toolMicrousd, provider === 'openai' ? null : 20000);
    assert.equal(apiEquivalentEstimate(profile, null, { ...retrieval, failedSearchCalls: 0 })?.toolMicrousd, 30000);
    assert.equal(apiEquivalentEstimate(profile, null, { ...retrieval, failedSearchCalls: null })?.toolMicrousd, null);
  });

  test(`${provider} public profile metadata and UI never render private effort or unknown usage as zero`, async () => {
    const { profile } = await researchProfileFixtures(provider, 'subscription');
    const budget = new ProfileBudget(profile);
    const observation = budget.snapshot('SYNTHETIC_PRIVATE_PROMPT');
    assert.equal(observation.effective.effort, null);
    const text = profileObservation({ profile: observation, reportedUsage: budget.usage } as ExecutionOutcome)!;
    assert(!text.includes('SYNTHETIC_PRIVATE_PROMPT'));
    assert(text.includes('output unavailable'));
    assert(text.includes('tokens unavailable'));
    assert(text.includes('not a subscription charge'));
    assert.equal(budget.usage.costMicrousd, null);
  });
}

test('a verification estimate is dated by its model: its own checked date, or the table date', async () => {
  const { profile } = await researchProfileFixtures('openai', 'api_key');
  const retrieval = { searchCalls: 0, failedSearchCalls: 0, fetchCalls: 0, failedFetchCalls: 0 };
  const dated = (modelId: string) =>
    apiEquivalentEstimate({ ...profile, model: { ...profile.model, modelId } }, null, retrieval, true)?.pricingAsOf;
  assert.equal(dated('gpt-6.2-astra'), '2026-11-30');
  assert.equal(dated('gpt-6.3-astra'), '2026-12-11');
  assert.equal(dated('gpt-6-astra'), spendPricingAsOf);
  // An inherited name is never a model: it falls back to the table date.
  assert.equal(spendPricingDate('constructor'), spendPricingAsOf);
});

test('novelty API-key estimates price the post-solve models, GPT-6.1 Terra and Sonnet 5.5', async () => {
  for (const [provider, modelId, other] of [
    ['openai', 'gpt-6.1-terra', 'gpt-6.1-sol'],
    ['anthropic', 'claude-sonnet-5-5', 'claude-opus-5-5'],
  ] as const) {
    const { profile } = await researchProfileFixtures(provider, 'api_key');
    const novelty = { ...profile, role: 'novelty', model: { ...profile.model, modelId } } as typeof profile;
    assert.ok((estimateTokens(novelty, [usage]) ?? 0) > 0, modelId);
    // Dated by the model's own rates, never the earlier retrieval-rate date.
    assert.equal(
      apiEquivalentEstimate(novelty, 1, { searchCalls: 0, fetchCalls: 0, failedSearchCalls: 0, failedFetchCalls: 0 })
        ?.pricingAsOf,
      spendPricingDate(modelId)
    );
    assert.notEqual(spendPricingDate(modelId), '2026-10-28');
    // Only the staged models: another priced model in this role is not estimated, nor Terra or Sonnet in another role.
    assert.equal(estimateTokens({ ...novelty, model: { ...novelty.model, modelId: other } }, [usage]), null, other);
    assert.equal(estimateTokens({ ...novelty, role: 'target_resolution' } as typeof profile, [usage]), null, modelId);
  }
});
