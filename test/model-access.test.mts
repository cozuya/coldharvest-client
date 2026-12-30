import assert from 'node:assert/strict';
import test from 'node:test';
import { profileFixture } from '@coldharvest/contracts/go-v2/fixtures';
import { endLine } from '../src/launch/ends.ts';
import { maintenanceRefusal, maintenanceUnderWay } from '../src/launch/maintenance.ts';
import {
  accessLine,
  knownAvailable,
  modelAccessBody,
  modelUnavailable,
  modelUnavailableLine,
  neverProbed,
  probeRoute,
  probedModels,
  effortArgumentRefused,
  probeVerdict,
  settingRefused,
  withModelAccess,
} from '../src/launch/model-access.ts';
import { LaunchServiceError } from '../src/launch/service.ts';

const mythos = { provider: 'anthropic', mode: 'subscription', model: 'claude-mythos-5-2' } as const;
const at = '2026-12-13T12:00:00.000Z';
/** A provider outcome with only the fields these rules read. */
const outcome = (value: Record<string, unknown>) => ({ launch: null, research: null, ...value }) as never;
const refusal = outcome({ failure: 'unsupported_capability', detail: 'HTTP 404 (model_not_found)' });

test('go-v2.55: what was found is sent with a start only to a session that knows the field', () => {
  const stored = withModelAccess(withModelAccess(undefined, { ...mythos, access: 'available', probedAt: at }), {
    ...mythos,
    access: 'unavailable',
    probedAt: at,
  });
  // A later result replaces the earlier one for its model; an older one (a refusal delivered late) does not.
  assert.deepEqual(stored, [{ ...mythos, access: 'unavailable', probedAt: at }]);
  const newer = withModelAccess(stored, { ...mythos, access: 'available', probedAt: '2026-12-14T00:00:00.000Z' });
  assert.deepEqual(withModelAccess(newer, { ...mythos, access: 'unavailable', probedAt: at }), newer);
  assert.deepEqual(modelAccessBody(stored, 'go-v2.55'), { modelAccess: [{ ...mythos, access: 'unavailable' }] });
  // An older session's service would refuse it; nothing found sends nothing, and the service stages its fallback.
  assert.deepEqual(modelAccessBody(stored, 'go-v2.54'), {});
  assert.deepEqual(modelAccessBody(stored, undefined), {});
  assert.deepEqual(modelAccessBody([], 'go-v2.55'), {});
  // A model this client does not probe is not sent.
  assert.deepEqual(
    modelAccessBody([{ ...mythos, model: 'claude-other', access: 'available', probedAt: at }], 'go-v2.55'),
    {}
  );
});

test('#193: Opus 5.6 is probed and reported beside Mythos 5.2; only Mythos closes an attempt as unavailable', () => {
  const opus = { provider: 'anthropic', mode: 'subscription', model: 'claude-opus-5-6' } as const;
  assert.deepEqual(
    probedModels.map((model) => model.model),
    ['claude-mythos-5-2', 'claude-opus-5-6']
  );
  const stored = withModelAccess(withModelAccess(undefined, { ...mythos, access: 'available', probedAt: at }), {
    ...opus,
    access: 'unavailable',
    probedAt: at,
  });
  // Each model's answer is kept and sent on its own; one never replaces the other.
  assert.deepEqual(modelAccessBody(stored, 'go-v2.55'), {
    modelAccess: [
      { ...mythos, access: 'available' },
      { ...opus, access: 'unavailable' },
    ],
  });
  assert.equal(knownAvailable(stored, opus), null);
  assert.deepEqual(knownAvailable(stored, mythos), { ...mythos, access: 'available', probedAt: at });
  // The plan refusing Opus 5.6 midway is no `model_unavailable` close: that end and the service's fallback are Mythos's.
  const base = profileFixture('solve', 'subscription');
  const profile = (modelId: string) => ({ ...base, model: { ...base.model, provider: 'anthropic', modelId } });
  const failed = { state: 'failed' };
  assert.equal(modelUnavailable(failed, refusal, profile('claude-mythos-5-2')), true);
  assert.equal(modelUnavailable(failed, refusal, profile('claude-opus-5-6')), false);
  assert.equal(modelUnavailable(failed, refusal, profile('claude-fable-5-2')), false);
  // What a probe found, in the participant's words: only Mythos says what new runs start on.
  assert.deepEqual(
    [
      accessLine('claude-mythos-5-2', 'available'),
      accessLine('claude-mythos-5-2', 'unavailable'),
      accessLine('claude-opus-5-6', 'available'),
      accessLine('claude-opus-5-6', 'unavailable'),
    ],
    [
      'Your Claude plan includes Mythos 5.2; new runs can use it',
      "Your Claude plan doesn't include Mythos 5.2 right now; new runs start on Fable 5.2",
      'Your Claude plan includes Opus 5.6',
      "Your Claude plan doesn't include Opus 5.6 right now",
    ]
  );
});

test('go-v2.55: only the plan clearly refusing the model reads as unavailable', () => {
  assert.equal(probeVerdict(null), null);
  assert.equal(probeVerdict(refusal), 'unavailable');
  // Model output after all: the refusal is not the plan's answer about the model.
  assert.equal(
    probeVerdict(
      outcome({ failure: 'unsupported_capability', detail: 'model_not_found', launch: { outputCaptured: true } })
    ),
    'available'
  );
  assert.equal(probeVerdict(outcome({ failure: null, detail: null, research: {} })), 'available');
  // Another model answering in its place says nothing about the probed one.
  assert.equal(probeVerdict(outcome({ failure: 'model_rollback', launch: { outputCaptured: true } })), null);
  // Any other failure says nothing about the plan.
  for (const failure of ['provider_auth', 'retryable_throttle', 'unsupported_capability'])
    assert.equal(probeVerdict(outcome({ failure, detail: 'no-subagent control' })), null);
});

test('#179 W8h: a probe setting the harness or provider refused is run again, and never read as unavailable', () => {
  const identity = (value: Record<string, unknown> = {}) => ({
    requestedModel: mythos.model,
    requestedEffort: 'low',
    effectiveModel: null,
    effectiveEffort: null,
    sessionId: null,
    ...value,
  });
  const rejection = "error: option '--effort <level>' argument 'low' is invalid. Allowed choices are medium, high.";
  const exited = outcome({ failure: 'transport', identity: identity() });
  // Claude Code exited before it started a session, saying it refused the effort argument.
  assert.equal(settingRefused(exited, rejection), true);
  // Without its words, an exit before a session may have followed a provider request: not run again.
  assert.equal(settingRefused(exited), false);
  assert.equal(settingRefused(exited, "error: unknown option '--no-chrome'"), false);
  assert.equal(probeVerdict(exited), null);
  assert.deepEqual(
    [
      effortArgumentRefused(rejection, 'low'),
      effortArgumentRefused(rejection, 'high'),
      effortArgumentRefused('Using --effort low for this session', 'low'),
      effortArgumentRefused("error: option '--effort <level>' argument 'lowest' is invalid", 'low'),
      effortArgumentRefused("error: connection reset while running claude --effort 'low'", 'low'),
    ],
    [true, false, false, false, false]
  );
  const refused = [
    // The session began at another effort than asked, for the model asked (frames written meanwhile included).
    outcome({
      failure: 'model_rollback',
      identity: identity({ effectiveModel: mythos.model, effectiveEffort: 'medium', sessionId: 's' }),
      launch: { outputCaptured: true },
    }),
  ];
  for (const value of refused) {
    assert.equal(settingRefused(value), true);
    assert.equal(probeVerdict(value), null);
  }
  const not = [
    // The plan refusing the model, which is the only unavailable answer.
    outcome({
      failure: 'unsupported_capability',
      detail: 'HTTP 404 (model_not_found)',
      identity: identity({ sessionId: 's' }),
    }),
    // Another model in its place, or the same effort.
    outcome({
      failure: 'model_rollback',
      identity: identity({ effectiveModel: 'claude-fable-5-2', effectiveEffort: 'medium', sessionId: 's' }),
    }),
    outcome({
      failure: 'model_rollback',
      identity: identity({ effectiveModel: mythos.model, effectiveEffort: 'low', sessionId: 's' }),
    }),
    // A control of the adapter's own, which effort cannot change, or a refusal before any session began.
    outcome({
      failure: 'unsupported_capability',
      detail: 'Claude Code 2.1.337: init MCP server inventory',
      identity: identity({ sessionId: 's', effectiveEffort: 'low' }),
    }),
    outcome({ failure: 'unsupported_capability', detail: null, identity: identity() }),
    // A request the provider refused is not evidence about the settings: a typed `model_not_found` can come uncoded.
    outcome({ failure: 'unsupported_capability', detail: null, identity: identity({ sessionId: 's' }) }),
    // A connection lost once the session began, a refusal after the model answered, and an answer.
    outcome({ failure: 'transport', identity: identity({ sessionId: 's', effectiveEffort: 'low' }) }),
    outcome({
      failure: 'unsupported_capability',
      identity: identity({ sessionId: 's' }),
      launch: { outputCaptured: true },
    }),
    outcome({ failure: null, identity: identity(), research: {} }),
  ];
  for (const value of not) assert.equal(settingRefused(value, rejection), false);
  assert.equal(probeVerdict(not[0]!), 'unavailable');
});

test('go-v2.55: a refused Mythos run settles as model_unavailable and ends with the same-command step', () => {
  const profile = profileFixture('solve', 'subscription');
  const onMythos = { ...profile, model: { ...profile.model, provider: 'anthropic', modelId: mythos.model } };
  assert.equal(modelUnavailable({ state: 'failed' }, refusal, onMythos), true);
  // Another model, an uncertain end, or another failure keeps the settlement as it was.
  assert.equal(modelUnavailable({ state: 'failed' }, refusal, profile), mythos.model === profile.model.modelId);
  assert.equal(modelUnavailable({ state: 'unknown' }, refusal, onMythos), false);
  assert.equal(
    modelUnavailable({ state: 'failed' }, outcome({ failure: 'unsupported_capability', detail: 'HTTP 400' }), onMythos),
    false
  );
  const line = "Your Claude plan can't use Mythos 5.2 right now; run the same command again to start on Fable 5.2.";
  assert.equal(modelUnavailableLine(mythos.model), line);
  assert.equal(endLine({ command: 'go', status: 'closed', closeReason: 'model_unavailable' }), line);
});

test('go-v2.55: the probe runs the route check’s novelty task on a subscription lane of the same provider', () => {
  const lane = { outputRole: 'novelty_check', profile: profileFixture('novelty', 'subscription') };
  const anthropic = { ...lane, profile: { ...lane.profile, model: { ...lane.profile.model, provider: 'anthropic' } } };
  const route = probeRoute(mythos, [anthropic] as never);
  assert.equal(route?.modelId, mythos.model);
  assert.equal(route?.profile.model.modelId, mythos.model);
  assert.equal(route?.role, 'novelty_check');
  // #179: an access probe, at the lowest effort: the model only has to answer.
  assert.equal(route?.access, true);
  assert.deepEqual([route?.effort, route?.profile.model.effort], ['low', 'low']);
  const openai = { ...lane, profile: { ...lane.profile, model: { ...lane.profile.model, provider: 'openai' } } };
  assert.equal(probeRoute(mythos, [openai] as never), null);
});

test('#179: a probe that found the model in the plan stands until a run is refused it or the pinned model changes', () => {
  assert.equal(knownAvailable(undefined, mythos), null);
  const found = { ...mythos, access: 'available' as const, probedAt: at };
  assert.deepEqual(knownAvailable([found], mythos), found);
  // Not in the plan when last probed: probed again (the plan may have changed).
  assert.equal(knownAvailable([{ ...found, access: 'unavailable' }], mythos), null);
  // A run the plan refused replaces the finding, as the probe's own answer would.
  const refused = withModelAccess([found], { ...found, access: 'unavailable', probedAt: '2026-12-14T00:00:00.000Z' });
  assert.equal(knownAvailable(refused, mythos), null);
  // Another pinned model, or another mode, is not this one.
  assert.equal(knownAvailable([{ ...found, model: 'claude-mythos-5-1' }], mythos), null);
  assert.equal(knownAvailable([{ ...found, mode: 'api_key' }], mythos), null);
});

test('0.1.34: a start asks about a model only while this machine has no answer at all, a "no" included', () => {
  const found = { ...mythos, access: 'available' as const, probedAt: at };
  for (const none of [
    undefined,
    [],
    [{ ...found, model: 'claude-mythos-5-1' }],
    [{ ...found, mode: 'api_key' as const }],
  ])
    assert.equal(neverProbed(none, mythos), true);
  for (const access of ['available', 'unavailable'] as const)
    assert.equal(neverProbed([{ ...found, access }], mythos), false);
});

test('go-v2.54: maintenance refusals and the under-way notice in the contract’s words', () => {
  const now = Date.parse('2026-12-13T12:00:00.000Z');
  const window = {
    startsAt: '2026-12-13T13:00:00.000Z',
    endsAt: '2026-12-13T14:00:00.000Z',
    message: 'Mongo \u001b[31mupgrade',
  };
  const scheduled = new LaunchServiceError(
    'MAINTENANCE_SCHEDULED',
    null,
    undefined,
    null,
    undefined,
    null,
    null,
    window
  );
  const notice = maintenanceRefusal(scheduled, now)!;
  assert.match(notice, /^Maintenance at \S+ \(in 1 h(our)?\)\. New runs are paused/u);
  // The operator's note is the service's text: shown without terminal controls.
  assert.ok(notice.includes('Mongo') && !notice.includes('\u001b'), notice);
  const active = new LaunchServiceError('IN_MAINTENANCE', null, undefined, null, undefined, null, null, window);
  assert.match(maintenanceRefusal(active, now)!, /^ColdHarvest is down for maintenance until /u);
  // Without a window, the service's message or this client's.
  assert.match(maintenanceRefusal(new LaunchServiceError('IN_MAINTENANCE'), now)!, /maintenance/iu);
  assert.equal(maintenanceRefusal(new LaunchServiceError('FORBIDDEN'), now), null);
  assert.equal(maintenanceRefusal(new Error('x'), now), null);
  assert.match(maintenanceUnderWay(window, now)!, /may interrupt this; its progress is kept/u);
  assert.match(maintenanceUnderWay(window, Date.parse('2026-12-13T13:30:00.000Z'))!, /down for maintenance/u);
  assert.equal(maintenanceUnderWay(window, Date.parse('2026-12-13T14:00:00.000Z')), null);
});
