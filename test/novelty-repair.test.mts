import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { modelOutputGrammar, noveltyHeadline, noveltyHeadlineText } from '@coldharvest/contracts/go-v2';
import { outputFixtures } from '@coldharvest/contracts/go-v2/fixtures';
import { replayLines } from '../scripts/stream-fixture.mts';
import { launchRequest } from '../src/launch/engine.ts';
import { syncPendingNovelty } from '../src/launch/novelty-command.ts';
import { noveltyTurnDelivery } from '../src/launch/novelty-pending.ts';
import { nextNoveltyRepair, type NoveltyTurn } from '../src/launch/novelty-repair.ts';
import { refusedOutputFile } from '../src/launch/repair.ts';
import { launchInstructions, nativeFixture } from './helpers/launch-native.mts';

test('client #48 (go-v2.29): the CH-96 report whose labels disagree is delivered as returned, with no repair turn', async (t) => {
  const roots: string[] = [];
  t.after(async () => {
    for (const root of roots) await rm(root, { recursive: true, force: true });
  });
  const f = await nativeFixture(roots, 'openai', 'novelty', (profile) => {
    profile.model.modelId = 'gpt-6-luna';
    profile.model.effort = 'high';
    profile.turns = { ...profile.turns, repairs: 2 };
  });
  const raw = JSON.parse(
    await readFile(new URL('./fixtures/novelty-lookups/ch96-refused.json', import.meta.url), 'utf8')
  );
  const fixture = JSON.parse(
    gunzipSync(await readFile(new URL('./fixtures/streams/ch96-novelty-verdict.json.gz', import.meta.url))).toString()
  );
  const bind = { session: 'unused', model: f.profile.model.modelId, effort: 'high' };
  const frames = replayLines(fixture, bind).map((line) => JSON.parse(line));
  const actions = new Map(
    frames
      .filter((frame) => frame.method === 'item/completed' && frame.params.item.type === 'webSearch')
      .map((frame) => [frame.params.item.id, frame.params.item.action.type])
  );
  const replay = frames.map((frame) => {
    const item = frame.params?.item;
    if (item?.type === 'function_call' && item.name === 'run' && actions.has(item.call_id)) {
      item.namespace = 'web';
      item.arguments = JSON.stringify(
        actions.get(item.call_id) === 'search'
          ? { search_query: [{ q: 'synthetic' }] }
          : { open: [{ ref_id: 'synthetic' }] }
      );
    }
    if (frame.method === 'item/completed' && frame.params.item.phase === 'final_answer')
      frame.params.item.text = JSON.stringify(raw);
    return frame.method ? JSON.stringify(frame) : '';
  });
  const replayFile = path.join(f.root, 'replay.ndjson');
  await writeFile(replayFile, replay.join('\n'));
  const grammar = modelOutputGrammar('novelty_check', 'openai', 'subscription');
  const request = await launchRequest(
    f.task,
    { ...launchInstructions(f.profile), grammar },
    f.request.executionId,
    { selectedFieldKeys: [] },
    { outputRole: 'novelty_check' }
  );
  Object.assign(f.scenario, {
    system: request.system,
    user: request.user,
    replayTurnFile: replayFile,
    replayIds: { threadId: 'id-1', turnId: 'id-2' },
  });
  await f.setScenario();
  const signal = new AbortController().signal;
  const prepared = await f.executor.prepareLaunch(request, signal);
  const result = await f.executor.dispatchLaunch(prepared, signal);
  // Under go-v2.28 this report was refused (novelty_check_coverage, novelty_check_verdict_evidence) and the client
  // spent repair turns, then downgraded it to inconclusive. It is now a valid report, delivered as returned.
  assert.equal(result.failure, null, JSON.stringify(result.launch));
  assert.ok(!grammar.instructions.includes('novelty_check_coverage'));
  const turns: NoveltyTurn[] = [{ prepared, result }];
  assert.equal(await nextNoveltyRepair(f.profile, turns, 10), null);
  const delivery = await noveltyTurnDelivery('openai', 'subscription', turns, null, []);
  assert.equal(delivery.failure, null);
  assert.ok(delivery.output);
  assert.equal(delivery.output.verdict, raw.verdict);
  for (const key of ['coverage', 'searches', 'lean'] as const) assert.deepEqual(delivery.output[key], raw[key]);
  assert.ok(!/downgraded/.test(delivery.output.summary));
  // Its public answer comes from its cited sources, never from the verdict label.
  const headline = noveltyHeadline([{ provider: 'Codex', output: delivery.output }]);
  assert.ok(([noveltyHeadlineText.found, noveltyHeadlineText.notFound] as string[]).includes(headline.text));
  assert.ok(!JSON.stringify(headline).includes('inconclusive'));
});

/** The saved request of a turn these tests build by hand: its task input, with no paper texts and none supplied. */
const savedRequest = {
  user: 'Current date: 2026-01-01\n\nTask input (JSON):\n{}',
  task: { launch: { context: {} } },
};
const savedInput = JSON.stringify(savedRequest);

test('client #48 (go-v2.29): a turn an earlier client refused only under the retired rules is delivered on recovery', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ch-retired-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const report = { ...outputFixtures().novelty_check, verdict: 'prior_found' as const, sources: [] };
  await writeFile(path.join(directory, refusedOutputFile), JSON.stringify(report), { mode: 0o600 });
  const turns = (rules: string[]): NoveltyTurn[] => [
    {
      prepared: { directory, request: savedRequest, input: savedInput } as unknown as NoveltyTurn['prepared'],
      result: {
        state: 'returned',
        failure: 'invalid_output',
        research: null,
        launch: { evidenced: true, issues: rules.map((rule) => ({ path: 'verdict', rule })) },
      } as unknown as NoveltyTurn['result'],
    },
  ];
  // Refused by a go-v2.28 client only because prior_found cited no readable proof: a valid report now.
  const recovered = await noveltyTurnDelivery(
    'openai',
    'subscription',
    turns(['novelty_check_prior_evidence']),
    null,
    []
  );
  assert.equal(recovered.failure, null);
  assert.equal(recovered.output?.verdict, 'prior_found');
  // Any other refusal still settles as a failure: recovery never delivers a report the current rules refuse.
  const refused = await noveltyTurnDelivery(
    'openai',
    'subscription',
    turns(['novelty_check_prior_evidence', 'output_bytes']),
    null,
    []
  );
  assert.equal(refused.output, null);
  assert.ok(refused.failure);
});

test('client #48: recovery finds an earlier retired-rule report behind an uncertain repair, and a blocked-only finding', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ch-retired-'));
  const later = await mkdtemp(path.join(os.tmpdir(), 'ch-retired-'));
  t.after(async () => {
    for (const root of [directory, later]) await rm(root, { recursive: true, force: true });
  });
  const fixture = outputFixtures().novelty_check;
  const findingId = '00000000-0000-4000-8000-0000000000f1';
  const report = {
    ...fixture,
    verdict: 'no_prior_found' as const,
    sources: [
      {
        url: 'https://example.org/blocked',
        title: 'A blocked paper',
        authors: [],
        year: null,
        relation: 'same_result' as const,
        evidenceKind: 'proof' as const,
        evidence: 'Unread.',
        access: 'blocked' as const,
      },
    ],
    findings: [{ findingId, status: 'known' as const, sourceIndices: [0], note: 'Cited, but blocked.' }],
  };
  await writeFile(path.join(directory, refusedOutputFile), JSON.stringify(report), { mode: 0o600 });
  const turns: NoveltyTurn[] = [
    {
      prepared: { directory, request: savedRequest, input: savedInput } as unknown as NoveltyTurn['prepared'],
      result: {
        state: 'returned',
        failure: 'invalid_output',
        research: null,
        launch: { evidenced: true, issues: [{ path: 'findings', rule: 'novelty_finding_evidence' }] },
      } as unknown as NoveltyTurn['result'],
    },
    // The repair turn was dispatched but left no receipt.
    {
      prepared: { directory: later, request: savedRequest, input: savedInput } as unknown as NoveltyTurn['prepared'],
      result: null,
    },
  ];
  const recovered = await noveltyTurnDelivery('openai', 'subscription', turns, null, [], [findingId]);
  assert.equal(recovered.failure, null);
  assert.equal(recovered.output?.findings?.[0]?.status, 'known');
  // A structural fault under the same rule (a repeated finding) is still refused by the current schema.
  await writeFile(
    path.join(directory, refusedOutputFile),
    JSON.stringify({ ...report, findings: [report.findings[0], report.findings[0]] }),
    { mode: 0o600 }
  );
  assert.equal((await noveltyTurnDelivery('openai', 'subscription', turns, null, [], [findingId])).output, null);
});

test('N2b: sync keeps a pending check unsettled for a sign-in made before go-v2.29', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ch-stale-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'pending'), { mode: 0o700 });
  const pending = path.join(root, 'pending', '00000000-0000-4000-8000-0000000000a1.json');
  await writeFile(pending, '{"not":"read"}', { mode: 0o600 });
  const lines: string[] = [];
  const incomplete = await syncPendingNovelty({
    root,
    service: null as never,
    receipt: 'unused',
    signal: new AbortController().signal,
    ui: { line: async (text: string) => void lines.push(text) } as never,
    staleSession: true,
  });
  // The caller already said why the check is kept; the service was not asked, so the sync is not incomplete for it.
  assert.equal(incomplete, false);
  assert.deepEqual(lines, []);
  assert.equal(await readFile(pending, 'utf8'), '{"not":"read"}');
});
