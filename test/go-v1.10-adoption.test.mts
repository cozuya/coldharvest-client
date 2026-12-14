// #54 B05: the client adopts go-v1.10. New work advertises go-v1.10 and older pinned plans resume under their own
// revision. A definite failure on an execution-profile-v7 task settles (`executionStatus: 'failed'`) with its evidence;
// anything less stays uncertain. Native joint budgets come from the contract, and every grammar an older revision
// acknowledged keeps its exact bytes. Synthetic data only; no provider is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  canonicalTransportJson,
  outputContractRules,
  nativeScreenJointLimits,
  observedLimitFailures,
  type ExecutionProfile,
} from '@coldharvest/contracts/go-v1';
import * as fixtures from '@coldharvest/contracts/go-v1/fixtures';
import { LEGACY_CONTRACT_SOURCE } from '../src/service/contracts.ts';
import { clientCapabilities, planClientRevision, supportsPlan } from '../src/service/profiles.ts';
import {
  commandAllowanceProfile,
  compactProfile,
  fileBudgetProfile,
  reliableProfile,
  settledFailureProfile,
} from '../src/providers/profile-format.ts';
import { definiteSettlement } from '../src/providers/settlement.ts';
import { outputSchema } from '../src/providers/types.ts';
import { providerFailure } from '../src/ui/provider-failure.ts';
import { selectedReasons } from '../src/ui/selected.ts';

const settled = await fixtures.researchDefiniteFailureFixtures();
const allowance = await fixtures.researchCommandAllowanceFixtures();
const plan110 = settled.plan;
const plan19 = allowance.workflow.plan;
const profile = (role: string, provider: 'openai' | 'anthropic', mode: 'subscription' | 'api_key', patch = {}) => {
  const found = plan110.roleProfiles!.find((p) => p.role === role && p.model.provider === 'openai')!;
  return {
    ...structuredClone(found),
    model: { ...found.model, provider, mode },
    ...patch,
  } as unknown as ExecutionProfile;
};

test('go-v1.10 is vendored and advertised for new work; older plans resume under their own revision', () => {
  assert.equal(LEGACY_CONTRACT_SOURCE.revision, 'go-v1.10');
  assert.equal(LEGACY_CONTRACT_SOURCE.sha256, '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a');
  assert.equal(clientCapabilities('x').contractRevision, 'go-v1.10');
  assert.equal(planClientRevision(plan110), 'go-v1.10');
  assert.equal(planClientRevision(plan19), 'go-v1.9');
  assert.equal(supportsPlan(plan110), true);
  assert.equal(supportsPlan(plan19), true);
  const v7 = plan110.roleProfiles![0]!;
  assert.equal(v7.format, 'execution-profile-v7');
  for (const family of [compactProfile, reliableProfile, fileBudgetProfile, commandAllowanceProfile])
    assert.equal(family(v7), true, family.name);
  assert.equal(settledFailureProfile(v7), true);
  assert.equal(settledFailureProfile(plan19.roleProfiles![0]), false);
  // The participant sees why a selected attempt ended.
  for (const reason of ['screen_failed', 'preparation_failed', 'attempt_closed'] as const)
    assert.match(selectedReasons[reason], /evidence is kept/);
});

/** A synthetic observation for a settled-failure decision. */
function observed(
  p: ExecutionProfile,
  patch: { outputTokens?: number | null; requestId?: string | null; terminal?: string | null; profile?: object } = {}
): any {
  const codex = p.model.provider === 'openai';
  const native = p.model.mode === 'subscription';
  return {
    observedModelId: p.model.modelId,
    adapter: native ? 'native-cli' : 'direct-api',
    adapterVersion: '1',
    providerRequestId: patch.requestId === undefined ? 'synthetic-request' : patch.requestId,
    providerSessionId: native ? 'synthetic-session' : null,
    observedTools: [],
    usage: {
      inputTokens: 100,
      outputTokens: patch.outputTokens === undefined ? 800 : patch.outputTokens,
      cachedTokens: null,
      costMicrousd: null,
    },
    profile: {
      profileSha256: 'a'.repeat(64),
      role: p.role,
      provider: p.model.provider,
      mode: p.model.mode,
      requested: { modelId: p.model.modelId, effort: p.model.effort, thinking: p.thinking },
      effective: { effort: p.model.effort, thinking: p.thinking },
      elapsedMs: 5000,
      toolCalls: 3,
      retrieval: { searchCalls: 2, fetchCalls: 1, failedSearchCalls: 0, failedFetchCalls: 0 },
      reasoningTokens: null,
      outputAccounting: 'includes_reasoning',
      termination: null,
      estimate: null,
      providerSubmission: 'submitted',
      ...(native && patch.terminal !== null
        ? {
            control: {
              format: 'execution-control-v1',
              clientExecutionId: '00000000-0000-4000-8000-000000000009',
              terminal: {
                observedAt: '2026-11-08T12:00:00.000Z',
                providerSessionId: 'synthetic-session',
                providerRequestId: 'synthetic-request',
                harness: codex ? 'codex' : 'claude_code',
                event: codex ? 'turn/completed' : 'result',
                status: patch.terminal ?? (codex ? 'completed' : 'success'),
              },
              localProcess: 'stopped',
              localStop: 'none',
              budget: [],
            },
          }
        : {}),
      ...patch.profile,
    },
  };
}
const invalid = {
  state: 'interrupted' as const,
  failure: 'invalid_output' as const,
  detail:
    'result.retrieval.materialLeads[4]: Resolving a material lead requires full text and an exact-statement comparison.',
};

test('a delivered native answer that fails a named contract check settles; uncertain endings do not', () => {
  const native = profile('novelty', 'anthropic', 'subscription');
  assert.deepEqual(definiteSettlement(native, invalid, observed(native), true), {
    cause: 'output_contract',
    check: invalid.detail,
  });
  // No bound terminal (or not settled), a failed turn, an unnamed failure, a rollback or an older profile: uncertain.
  assert.equal(definiteSettlement(native, invalid, observed(native), false), null);
  assert.equal(definiteSettlement(native, invalid, observed(native, { terminal: null }), true), null);
  assert.equal(
    definiteSettlement(native, invalid, observed(native, { terminal: 'error_during_execution' }), true),
    null
  );
  assert.equal(definiteSettlement(native, { ...invalid, detail: undefined }, observed(native), true), null);
  assert.equal(definiteSettlement(native, { ...invalid, failure: 'model_rollback' }, observed(native), true), null);
  assert.equal(
    definiteSettlement(native, { ...invalid, state: 'rejected_before_execution' }, observed(native), true),
    null
  );
  const older = { ...native, format: 'execution-profile-v6' } as ExecutionProfile;
  assert.equal(definiteSettlement(older, invalid, observed(older), true), null);
  const servedOther = observed(native);
  servedOther.observedModelId = 'synthetic-other-model';
  assert.equal(definiteSettlement(native, invalid, servedOther, true), null);
});

test('API-key definite stops settle with a completed response; the native joint budget settles past 8,192', () => {
  const keyed = profile('novelty', 'openai', 'api_key');
  const api = { ...invalid, state: 'unknown' as const, responseTerminal: true as const };
  assert.deepEqual(definiteSettlement(keyed, api, observed(keyed), true), {
    cause: 'output_contract',
    check: invalid.detail,
  });
  assert.equal(definiteSettlement(keyed, { ...api, responseTerminal: undefined }, observed(keyed), true), null);
  assert.equal(definiteSettlement(keyed, api, observed(keyed, { requestId: null }), true), null);
  assert.equal(definiteSettlement(keyed, api, observed(keyed, { outputTokens: null }), true), null);
  // A provider-capped stop proves its own budget cause.
  const capped = observed(keyed, { profile: { termination: 'output_budget' } });
  assert.deepEqual(definiteSettlement(keyed, { ...api, failure: 'output_budget', detail: undefined }, capped, true), {
    cause: 'output_budget',
    check: null,
  });
  // The 2026-11-08 Claude Code screen: 4,142 tokens now fit the joint budget; past 8,192 the stop settles.
  const joint = profile('novelty', 'anthropic', 'subscription', { limits: { ...nativeScreenJointLimits } });
  assert.deepEqual(observedLimitFailures(joint, observed(joint, { outputTokens: 4142 }).profile, 4142), []);
  const over = { state: 'returned' as const, failure: 'output_budget' as const };
  assert.deepEqual(definiteSettlement(joint, over, observed(joint, { outputTokens: 8193 }), true), {
    cause: 'output_budget',
    check: null,
  });
  assert.match(providerFailure('output_budget', undefined, joint), /one 8,192-token budget for output and reasoning/);
  assert.equal(providerFailure('output_budget', undefined, keyed), 'reported output-token budget exceeded');
});

test('every grammar an older revision acknowledged keeps its exact pre-go-v1.10 bytes', async () => {
  const recorded: Record<string, string> = JSON.parse(
    await (await import('node:fs/promises')).readFile(
      new URL('fixtures/grammar-before-go-v1.10.json', import.meta.url),
      'utf8'
    )
  );
  const sets: [string, any][] = [];
  const add = (label: string, plan: any) => {
    for (const p of plan?.roleProfiles ?? []) sets.push([`${label}:${p.model.provider}:${p.model.mode}:${p.role}`, p]);
  };
  add('v1.9', plan19);
  const selected = await fixtures.researchSelectedFixtures();
  add('v1.7-target', selected.targetPlan);
  add('v1.7-run', selected.runPlan);
  add('v1.8', selected.operations.restartTarget.response.workflow.plan);
  add('v1.6', (await fixtures.researchCompactFixtures()).plan);
  const reliable: any = await fixtures.researchReliabilityFixtures();
  if (reliable.plan) add('v1.5', reliable.plan);
  add('v1.4', ((await fixtures.researchNextFixtures()) as any).plan);
  const digest = (value: unknown) => createHash('sha256').update(canonicalTransportJson(value)).digest('hex');
  const current: Record<string, string> = {};
  for (const role of [
    'scout',
    'quick_screen',
    'novelty',
    'solve_preparation',
    'solve',
    'critique',
    'target_resolution',
  ] as const) {
    current[`none:${role}`] = digest(outputSchema(role));
    for (const branches of [true, false])
      current[`none:${role}:${branches}`] = digest(outputSchema(role, undefined, branches));
  }
  for (const [label, p] of sets)
    for (const branches of [true, false]) current[`${label}:${branches}`] = digest(outputSchema(p.role, p, branches));
  assert.equal(Object.keys(recorded).length, 117);
  assert.deepEqual(current, recorded);
  // The vendored contract states rules as descriptions; no description keyword reaches an older grammar.
  assert.equal(
    JSON.stringify(
      outputSchema(
        'novelty',
        plan19.roleProfiles!.find((p) => p.role === 'novelty')
      )
    ).includes('"description":"'),
    false
  );
});

test('go-v1.10 grammars carry every applicable inventoried rule description; otherwise they equal the v6 grammar', () => {
  const descriptions = (node: unknown, found = new Set<string>()): Set<string> => {
    if (Array.isArray(node)) for (const item of node) descriptions(item, found);
    else if (node && typeof node === 'object')
      for (const [key, value] of Object.entries(node)) {
        if (key === 'description' && typeof value === 'string') found.add(value);
        else descriptions(value, found);
      }
    return found;
  };
  const strip = (value: unknown) =>
    JSON.parse(JSON.stringify(value), (key, item) =>
      key === 'description' && typeof item === 'string' ? undefined : item
    );
  let checked = 0;
  for (const v7 of plan110.roleProfiles!) {
    const role = v7.role as any;
    const grammar = outputSchema(role, v7);
    const v6 = { ...v7, format: 'execution-profile-v6' } as ExecutionProfile;
    // Apart from descriptions and the material-lead items (the contract's lead grammar), v7 is the v6 grammar.
    const withoutLeads = (value: unknown) =>
      JSON.parse(JSON.stringify(value), (key, item) =>
        key === 'materialLeads' && item && typeof item === 'object' ? { ...item, items: null } : item
      );
    assert.deepEqual(
      withoutLeads(strip(grammar)),
      withoutLeads(outputSchema(role, v6)),
      `${v7.model.provider} ${role}`
    );
    const seen = descriptions(grammar);
    const ruleRole =
      role === 'solve' && 'computation' in v7 && v7.computation && v7.model.mode === 'subscription'
        ? 'compact_solve'
        : role;
    for (const rule of outputContractRules) {
      if (!(ruleRole in rule.paths)) continue;
      // The client never elicits material leads from a resolver; that field is not offered there.
      if (role === 'target_resolution' && rule.id.startsWith('material-lead')) continue;
      assert.ok(seen.has(rule.description), `${rule.id} reaches the ${ruleRole} grammar`);
      checked++;
    }
  }
  assert.ok(checked > 20, String(checked));
  // An API-key (inline) v7 solve also states the general text rule.
  const inline = { ...plan110.roleProfiles!.find((p) => p.role === 'solve')!, computation: null } as any;
  inline.model = { ...inline.model, mode: 'api_key' };
  assert.ok(
    descriptions(outputSchema('solve', inline)).has(
      outputContractRules.find((r) => r.id === 'text-format')!.description
    )
  );
  // The rule behind the 2026-11-08 rejection is stated to every screen.
  const novelty = plan110.roleProfiles!.find((p) => p.role === 'novelty')!;
  assert.match(
    JSON.stringify(outputSchema('novelty', novelty)),
    /only with access full_text and a non-null comparison/
  );
});

test('go-v1.10 screens receive the material-lead grammar: a resolving lead needs full text and a comparison', () => {
  const novelty = plan110.roleProfiles!.find((p) => p.role === 'novelty')!;
  const grammar: any = outputSchema('novelty', novelty);
  const branches = grammar.properties.result.anyOf;
  const passed = branches.find((branch: any) => branch.properties.verdict.enum.includes('check_passed'));
  const other = branches.find((branch: any) => !branch.properties.verdict.enum.includes('check_passed'));
  // check_passed: only resolving leads, and only with full text and a non-null comparison.
  const passedLead = passed.properties.retrieval.properties.materialLeads.items;
  assert.equal(passedLead.anyOf, undefined);
  assert.deepEqual(passedLead.properties.access.enum, ['full_text']);
  assert.deepEqual(passedLead.properties.disposition.enum, ['different_statement', 'does_not_resolve']);
  assert.equal(passedLead.properties.comparison.type, 'string');
  // Other verdicts: an unresolved lead (any access, comparison optional) or a resolving one with full text.
  const leads = other.properties.retrieval.properties.materialLeads.items.anyOf;
  assert.equal(leads.length, 2);
  const unresolved = leads.find((lead: any) => lead.properties.disposition.enum.includes('unresolved'));
  const resolving = leads.find((lead: any) => !lead.properties.disposition.enum.includes('unresolved'));
  assert.deepEqual(unresolved.properties.access.enum, ['full_text', 'abstract_only', 'unavailable']);
  assert.deepEqual(resolving.properties.access.enum, ['full_text']);
  assert.deepEqual(resolving.properties.disposition.enum, [
    'prior_resolution',
    'different_statement',
    'does_not_resolve',
  ]);
  assert.equal(resolving.properties.comparison.type, 'string');
});
