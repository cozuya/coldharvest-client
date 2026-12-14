import assert from 'node:assert/strict';
import { test } from 'node:test';
import { candidateSchema } from '@coldharvest/contracts/go-v1';
import {
  researchFixtures,
  researchReliabilityFixtures,
  researchCompactFixtures,
  fixtureId,
} from '@coldharvest/contracts/go-v1/fixtures';
import { outputSchema, parseResearch, type ExecutionRequest } from '../src/providers/types.ts';
import { noveltyTimingLines } from '../src/ui/novelty.ts';
import { LocalUi } from '../src/ui/local.ts';
import { SelectionUi } from '../src/ui/selection.ts';
import { ResearchUi } from '../src/ui/research.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';

// Issue 46 B03: novelty and target_resolution results are per-outcome anyOf branches; check every branch.
const branches = (schema: any): any[] => schema.properties.result.anyOf ?? [schema.properties.result];
test('native grammars require explicit material leads while old profile grammars stay unchanged', async () => {
  const modern = await researchReliabilityFixtures();
  const compact = await researchCompactFixtures();
  // Issue 28 B05: go-v1.6 (v4) screen roles keep the go-v1.5 material-lead grammar.
  assert(compact.plan.roleProfiles!.some((profile) => profile.role === 'novelty'));
  for (const profile of [...modern.plan.roleProfiles!, ...compact.plan.roleProfiles!]) {
    if (!['scout', 'quick_screen', 'novelty'].includes(profile.role)) continue;
    const schema = outputSchema(profile.role, profile) as any;
    for (const branch of branches(schema)) {
      const retrieval = branch.properties.retrieval;
      assert(retrieval.required.includes('materialLeads'));
      assert.equal(retrieval.properties.materialLeads.maxItems, 20);
    }
    assert.deepEqual(
      outputSchema(profile.role, { ...profile, format: 'execution-profile-v2' } as any),
      outputSchema(profile.role)
    );
  }
});

test('retained old returned novelty receipts remain decodable without inventing leads or rewriting model dates', async () => {
  const shared = await researchFixtures();
  const modern = await researchReliabilityFixtures();
  const profile = modern.plan.roleProfiles!.find((profile) => profile.role === 'novelty')!;
  const result = shared.outputs.find((output) => output.kind === 'novelty')!;
  const request = {
    executionId: fixtureId(991),
    task: { ...shared.task, kind: 'novelty', model: profile.model, profile, problemVersionId: result.problemVersionId },
    system: 'SYNTHETIC',
    user: 'SYNTHETIC',
  } as ExecutionRequest;
  assert.deepEqual(parseResearch(request, { result, files: [] }), { result, files: [] });
  const incomplete = {
    ...result,
    verdict: 'check_incomplete',
    retrieval: {
      ...result.retrieval,
      materialLeads: [
        {
          id: 'later',
          source: result.retrieval.sources[0],
          access: 'abstract_only',
          disposition: 'unresolved',
          comparison: null,
        },
      ],
    },
  };
  // Material source references contain only source fields, not retrieval claims.
  const source = incomplete.retrieval.materialLeads[0]!.source as any;
  const { retrievedAt: _at, finding: _finding, matchesExactStatement: _match, ...reference } = source;
  incomplete.retrieval.materialLeads[0]!.source = reference;
  assert.equal((parseResearch(request, { result: incomplete, files: [] }).result as any).verdict, 'check_incomplete');
  assert.throws(() => parseResearch(request, { result: { ...incomplete, verdict: 'check_passed' }, files: [] }), {
    kind: 'invalid_output',
  });
});

test('target reveal and handoff label trusted times separately from stale/future model claims without exposing private leads', async () => {
  const shared = await researchFixtures();
  for (const modelDate of ['1900-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z']) {
    let text = '';
    const ui = new LocalUi({
      invocationCwd: '/tmp',
      commandName: 'ch',
      version: 'test',
      profile: LOCAL_DEVELOPMENT,
      env: {},
      stdout: {
        write: (value) => {
          text += value;
        },
      },
      stderr: {
        write: (value) => {
          text += value;
        },
      },
    });
    const card = {
      problemId: fixtureId(901),
      versionId: fixtureId(902),
      problemNo: 20,
      candidate: candidateSchema.parse(shared.candidate),
    };
    const standing = {
      format: 'novelty-standing-v1' as const,
      problemVersionId: card.versionId,
      assessmentId: fixtureId(903),
      priorAssessmentId: null,
      verdict: 'check_passed' as const,
      reason: 'SYNTHETIC_PRIVATE_REASON',
      materialLeads: [],
      timing: {
        provenance: 'service_record' as const,
        recordedAt: '2026-10-01T12:03:00.000Z',
        executionId: fixtureId(904),
        dispatchedAt: '2026-10-01T12:01:00.000Z',
        receivedAt: '2026-10-01T12:02:00.000Z',
        modelClaimedCheckedAt: modelDate,
      },
    };
    await new SelectionUi(ui).event({ kind: 'selected', card, providers: ['openai'], noveltyStanding: standing });
    assert(text.includes('Service recorded: 2026-10-01T12:03:00.000Z'));
    assert(text.includes(`Model-reported check date (unverified): ${modelDate}`));
    assert(text.includes('do not establish when each cited source was fetched'));
    assert(!text.includes('SYNTHETIC_PRIVATE_REASON'));
    text = '';
    await new ResearchUi(ui).handoff({
      workflow: { ...shared.workflow, command: 'go', noveltyStanding: standing },
      files: 0,
      workspace: null,
    } as any);
    assert(text.includes('Novelty response received: 2026-10-01T12:02:00.000Z'));
    assert(text.includes(`Model-reported check date (unverified): ${modelDate}`));
    await ui.close();
  }
  assert.deepEqual(noveltyTimingLines(undefined), []);
});
