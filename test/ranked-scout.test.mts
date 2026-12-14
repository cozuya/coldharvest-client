// Client-go K3 (go-v2.28): a ranked menu scout is bound to each entry's significance and corrected by name, the
// scout's own effort is a checked route, and a verification spend that is only a minimum is labelled as one.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  executionProfileSchema,
  loginResponseSchema,
  supportsSpendMinimum,
  modelOutputGrammar,
  outputContextSchema,
  verificationResultSchema,
  verifyReceiptMinimumHolds,
} from '@coldharvest/contracts/go-v2';
import { outputFixtures, profileFixture } from '@coldharvest/contracts/go-v2/fixtures';
import { LaunchAccounts } from '../src/launch/accounts.ts';
import { launchRequest, outputContext } from '../src/launch/engine.ts';
import { providerGrammar } from '../src/launch/output.ts';
import { explainedReply } from '../src/launch/rejections.ts';
import { repairRequest } from '../src/launch/repair.ts';
import { checkRoute, checkRoutes, uncheckedRoutes } from '../src/launch/route-check.ts';
import { explainedValue, submissionIssues } from '../src/launch/submit.ts';
import { menuSignificance } from '../src/launch/target-source.ts';
import { withSpendMinimum } from '../src/launch/verification-delivery.ts';
import { launchInstructions, launchProfile, launchTask } from './helpers/launch-native.mts';

const ids = ['low#1', 'high#1', 'high#2', 'mid#1'];
const entry = (partId: string, significance: number, defaulted = false) => ({
  partId,
  content: { signals: { significance } },
  ...(defaulted && { defaultedSignals: true }),
});
// mid#1 is a significance-3 entry whose signals were defaulted: it ranks as 2.
const menu = {
  targetSource: {
    mode: 'inventory',
    requested: 'inventory',
    menu: {
      sha256: 'x',
      entries: [entry('low#1', 1), entry('high#1', 3), entry('high#2', 3), entry('mid#1', 3, true)],
    },
  },
};
const verdict = (partId: string, stars: number) => ({
  partId,
  significanceAdjustment: 0,
  tractabilityAdjustment: 0,
  crowding: 'low',
  source: null,
  leanSuitability: 'unknown',
  reason: '[inventory] Short reason.',
  stars,
  usableStatement: true,
});
const pick = (partId: string, stars: number) => ({
  partId,
  selectionRating: { stars, rationale: 'An estimate.' },
  reason: 'Worth an attempt.',
});
// The 2026-12-07 shape: a significance-1 pick ahead of significance-3 entries the scout rated within reach.
const tractability = {
  ...outputFixtures().scout,
  outcome: {
    kind: 'inventory_picks',
    picks: [pick('low#1', 1)],
    verdicts: [verdict('low#1', 1), verdict('high#1', 2), verdict('high#2', 2), verdict('mid#1', 2)],
    rankingSummary: 'Tractability first.',
  },
};

test('K3: a ranked menu scout is bound to each entry significance, one lower for defaulted signals', () => {
  assert.deepEqual(menuSignificance(menu), [1, 3, 3, 2]);
  assert.equal(menuSignificance({ targetSource: { mode: 'internet' } }), undefined);
  const profile = launchProfile('scout', 'openai');
  const context = (contractRevision?: 'go-v2.25' | 'go-v2.28') =>
    outputContext(launchTask(profile), launchInstructions(profile, menu), {
      selectedFieldKeys: ['mathematics'],
      ...(contractRevision && { contractRevision }),
    });
  assert.deepEqual(context('go-v2.28').inventoryPartIds, ids);
  assert.deepEqual(context('go-v2.28').inventorySignificance, [1, 3, 3, 2]);
  // A plan before the ranked scout is bound as before.
  assert.equal('inventorySignificance' in context('go-v2.25'), false);
  assert.equal('inventorySignificance' in context(), false);
});

test('K3: the significance-first break gets a located correction from the submit tool and in a repair turn', async () => {
  const profile = launchProfile('scout', 'openai');
  const first = await launchRequest(launchTask(profile), launchInstructions(profile, menu), randomUUID(), {
    selectedFieldKeys: ['mathematics'],
    contractRevision: 'go-v2.28',
  });
  const bound = outputContextSchema.parse(first.task.launch.context);
  const issues = submissionIssues({ outputRole: 'scout', context: bound }, tractability);
  assert.deepEqual(issues, [{ path: 'outcome.picks.0.partId', rule: 'significance_first' }]);
  const reply = explainedReply(issues, explainedValue('scout', tractability), bound);
  assert.match(reply, /outcome\.picks\.0\.partId: significance_first/);
  assert.match(reply, /has significance 1, but 3 more significant entries[^\n]*"high#1" \(significance 3\)/);
  // The repair turn quotes the same correction after its failed checks; it is a correction, not a delivery failure.
  const repair = repairRequest(first, 2, JSON.stringify(tractability), issues, 1, 60_000);
  assert.match(
    repair.user,
    /Failed checks \(schema path: rule\):\noutcome\.picks\.0\.partId: significance_first\n\nCorrections:\noutcome\.picks\.0\.partId: has significance 1, but 3 more significant entries/
  );
  // The corrected answer, significance first, passes.
  const corrected = structuredClone(tractability);
  corrected.outcome.picks = [pick('high#1', 2), pick('high#2', 2), pick('mid#1', 2), pick('low#1', 1)];
  assert.deepEqual(submissionIssues({ outputRole: 'scout', context: bound }, corrected), []);
  assert.doesNotMatch(repairRequest(first, 2, JSON.stringify(corrected), [], 1, 60_000).user, /Corrections:/);
  // A scout that returned its answer as a JSON string is read as the submission check read it.
  assert.match(
    repairRequest(first, 2, JSON.stringify(JSON.stringify(tractability)), issues, 1, 60_000).user,
    /Corrections:\noutcome\.picks\.0\.partId: has significance 1/
  );
  // A refused output that is not JSON has nothing to correct by name.
  assert.doesNotMatch(repairRequest(first, 2, 'not json', issues, 1, 60_000).user, /Corrections:/);
});

test('K3: a menu scout grammar keeps both menu branches on every route, with no search candidates', () => {
  for (const [provider, mode] of [
    ['anthropic', 'api_key'],
    ['anthropic', 'subscription'],
    ['openai', 'subscription'],
    ['openai', 'api_key'],
  ] as const) {
    // The grammar as the adapter sends it, after the Anthropic API-key projection to its union limit.
    const schema = providerGrammar(
      modelOutputGrammar('scout', provider, mode, 'go-v2.28', { inventoryMenu: true }).schema as never,
      provider,
      mode,
      'scout',
      [],
      true
    ) as {
      properties: {
        outcome: { anyOf: { properties: { kind: { const?: string; enum?: string[] } }; required: string[] }[] };
      };
    };
    const kinds = schema.properties.outcome.anyOf.map(
      (variant) => variant.properties.kind.const ?? variant.properties.kind.enum?.[0]
    );
    assert.deepEqual(kinds, ['inventory_picks', 'no_target'], `${provider} ${mode}`);
    if (provider === 'openai')
      for (const variant of schema.properties.outcome.anyOf)
        assert.ok(variant.required.includes('verdicts') && variant.required.includes('rankingSummary'));
  }
});

test('K3: the scout medium route is checked with the scout schema when no other role serves it', async () => {
  const profile = (role: 'scout' | 'solve' | 'quick_screen', effort: string) => {
    const base = profileFixture(role, 'subscription');
    return executionProfileSchema.parse({
      ...base,
      model: { ...base.model, provider: 'anthropic', modelId: 'frontier', effort },
    });
  };
  const plan = [profile('scout', 'medium'), profile('quick_screen', 'max'), profile('solve', 'max')];
  assert.deepEqual(
    checkRoutes(plan).map(({ role, effort }) => [role, effort]),
    [
      ['quick_screen', 'max'],
      ['scout', 'medium'],
    ]
  );
  assert.deepEqual(uncheckedRoutes(plan), []);
  // A scout that shares its route with a more telling role is checked with that role.
  assert.deepEqual(
    checkRoutes([profile('scout', 'max'), profile('quick_screen', 'max')]).map(({ role }) => role),
    ['quick_screen']
  );
  let request: Parameters<Parameters<typeof checkRoute>[1]['prepareLaunch']>[0] | undefined;
  const capture = {
    prepareLaunch: async (made: NonNullable<typeof request>) => {
      request = made;
      throw Object.assign(new Error('unavailable'), { kind: 'unavailable' });
    },
  } as unknown as Parameters<typeof checkRoute>[1];
  const scout = checkRoutes(plan).find(({ role }) => role === 'scout')!;
  await checkRoute(scout, capture, new AbortController().signal);
  assert.equal(request!.task.launch.outputRole, 'scout');
  assert.equal(request!.task.model.effort, 'medium');
  assert.equal(request!.task.launch.context.targetVersionId, null);
  // It is the ranked menu task a GO scout gets, in its smallest form: one entry bound with its significance, the menu
  // grammar (no search candidates) on the submit tool too, and no retrieval.
  const launch = request!.task.launch;
  assert.deepEqual(
    [launch.context.inventoryPartIds, launch.context.inventorySignificance],
    [['route-check:euclid#main#a'], [3]]
  );
  assert.equal(launch.retrievalAllowance, 0);
  assert.doesNotMatch(JSON.stringify(launch.grammar), /"candidates"/);
  // What the check asks for passes the scout's own submission check; without the entry's estimate it does not.
  const verdict = {
    partId: 'route-check:euclid#main#a',
    significanceAdjustment: 0,
    tractabilityAdjustment: 0,
    crowding: 'unknown',
    source: null,
    leanSuitability: 'unknown',
    reason: 'This was a route check.',
    stars: 1,
    usableStatement: true,
  };
  const answer = (verdicts: unknown[]) => ({
    kind: 'scout',
    outcome: {
      kind: 'no_target',
      reason: 'This was a route check.',
      menuNotes: [],
      verdicts,
      rankingSummary: 'This was a route check.',
    },
    retrieval: { ...outputFixtures().scout.retrieval, sources: [] },
  });
  assert.deepEqual(submissionIssues(launch, answer([verdict])), []);
  const { stars: _stars, ...unrated } = verdict;
  assert.deepEqual(submissionIssues(launch, answer([unrated])), [
    { path: 'outcome.verdicts.0.stars', rule: 'scout_estimate' },
  ]);
});

test('K3: an account records the revision its session was negotiated at; only go-v2.28 sessions label minimums', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-session-revision-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'launch-accounts.json');
  const client = (contractRevision: string) => ({ name: 'coldharvest' as const, version: '1.0.0', contractRevision });
  const reply = (idempotencyKey: string, id: string) =>
    loginResponseSchema.parse({
      protocol: 'go-v2',
      idempotencyKey,
      replayed: false,
      kind: 'local_development',
      participant: { id, handle: 'synthetic' },
      receipt: randomBytes(32).toString('base64url'),
      validUntil: '2100-01-01T00:00:00.000Z',
      settings: {
        revision: 1,
        preferences: {
          workTypes: ['open_problem'],
          fields: { selection: 'all_active' },
          providers: [],
          defaultProvider: null,
          solverSeed: 'unset',
        },
      },
      capabilities: { adminScout: false },
    });
  const accounts = new LaunchAccounts(file);
  // A guest enrolled by an earlier build's revision: its session cannot deliver a labelled minimum.
  const guest = await accounts.guestAttempt(client('go-v2.25'));
  await accounts.loggedGuestIn(reply(guest.idempotencyKey, randomUUID()));
  assert.equal((await accounts.active())!.sessionRevision, 'go-v2.25');
  assert.equal(supportsSpendMinimum((await accounts.active())!.sessionRevision ?? null), false);
  // A login sent by this build is negotiated at go-v2.28.
  const login = await accounts.loginAttempt(client('go-v2.28'));
  await accounts.loggedIn(reply(login.idempotencyKey, randomUUID()));
  assert.equal((await accounts.active())!.sessionRevision, 'go-v2.28');
  assert.equal(supportsSpendMinimum((await accounts.active())!.sessionRevision ?? null), true);
  // A session an earlier build saved names no revision, and is treated as older.
  assert.equal(supportsSpendMinimum(null), false);
});

test('K3: a check is a spend minimum exactly when its known spend includes a billed receipt minimum', () => {
  const receipt = (spendMicrousd: number | null, minimum = false, mode = 'subscription') => ({
    executionId: randomUUID(),
    route: { provider: 'anthropic', mode, modelId: 'frontier', effort: 'max' },
    elapsedMs: 1,
    spendMicrousd,
    ...(minimum && { spendMinimum: true as const }),
  });
  assert.equal(verifyReceiptMinimumHolds(receipt(5, true)), true);
  assert.equal(verifyReceiptMinimumHolds(receipt(null, true)), false);
  assert.equal(verifyReceiptMinimumHolds(receipt(5, true, 'api_key')), false);
  const check = (change: Record<string, unknown>) =>
    ({
      estimate: null,
      statementExecution: receipt(1),
      review: receipt(2),
      proofExecutions: [receipt(3)],
      spendMicrousd: 6,
      ...change,
    }) as Parameters<typeof withSpendMinimum>[0];
  assert.equal(withSpendMinimum(check({})).spendMinimum, undefined);
  assert.equal(withSpendMinimum(check({ proofExecutions: [receipt(3, true)] })).spendMinimum, true);
  assert.equal(withSpendMinimum(check({ review: receipt(2, true) })).spendMinimum, true);
  // An unknown total is never a minimum.
  assert.equal(
    'spendMinimum' in withSpendMinimum(check({ proofExecutions: [receipt(3, true)], spendMicrousd: null })),
    false
  );
  // A reused approval bills only its proof rounds: the earlier check's minimum review is not this check's spend.
  const reused = { checkId: randomUUID(), resultRevisionId: randomUUID() };
  assert.equal(
    'spendMinimum' in withSpendMinimum(check({ reusedApprovalFrom: reused, review: receipt(2, true) })),
    false
  );
  assert.equal(
    withSpendMinimum(check({ reusedApprovalFrom: reused, proofExecutions: [receipt(3, true)] })).spendMinimum,
    true
  );
  // A label carried over from an earlier body is recomputed, not kept.
  assert.equal('spendMinimum' in withSpendMinimum({ ...check({}), spendMinimum: true } as never), false);
  assert.ok(verificationResultSchema.shape.spendMinimum);
});
