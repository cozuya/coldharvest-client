// #54 B06: grammar parity. Every inventoried rule a model-facing output must satisfy is stated to the model (B05:
// descriptions and the material-lead grammar), and a synthetic output that breaks it is still rejected locally with a
// named reason (fixed contract text naming the rule or its field, never returned text). The server's declared-evidence
// checks on a material-lead screen are enforced centrally (server #54 B03) and are listed here explicitly.
// Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { outputContractRules, type ExecutionProfile } from '@coldharvest/contracts/go-v1';
import * as fixtures from '@coldharvest/contracts/go-v1/fixtures';
import { outputSchema, parseResearch, ProviderError } from '../src/providers/types.ts';

const shared = await fixtures.researchFixtures();
const plan = (await fixtures.researchDefiniteFailureFixtures()).plan;
const v7 = (role: string) =>
  ({
    ...structuredClone(plan.roleProfiles!.find((p) => p.role === 'novelty')!),
    role,
    format: 'execution-profile-v7',
  }) as unknown as ExecutionProfile;
const output = (kind: string): any => structuredClone(shared.outputs.find((value: any) => value.kind === kind));
const candidate = (): any => structuredClone(shared.candidate);
const retrieval = (): any => ({ ...structuredClone(shared.retrieval), materialLeads: [] });
const lead = (patch: object = {}) => ({
  id: 'lead-1',
  source: { url: 'https://example.invalid/conjectures', title: null, locator: null, role: 'original' },
  access: 'full_text',
  disposition: 'does_not_resolve',
  comparison: 'SYNTHETIC comparison.',
  ...patch,
});
const wide = (n: number) => '数'.repeat(n);

/** A valid envelope for each role (the role grammar's `{ result, files }`, or the compact handoff). */
function envelope(role: string): any {
  if (role === 'scout') return { result: { ...output('scout'), retrieval: retrieval() }, files: [] };
  if (role === 'quick_screen') return { result: { ...output('quick_screen'), retrieval: retrieval() }, files: [] };
  if (role === 'novelty') return { result: { ...output('novelty'), retrieval: retrieval() }, files: [] };
  if (role === 'solve') return { result: { ...output('solve'), snapshotId: null }, files: [] };
  if (role === 'critique') return { result: output('critique'), files: [] };
  if (role === 'target_resolution')
    return {
      result: {
        kind: 'target_resolution',
        outcome: 'resolved',
        candidate: { ...candidate(), difficulty: null },
        catalogChoice: null,
        alternatives: [],
        note: null,
        retrieval: retrieval(),
      },
      files: [],
    };
  if (role === 'compact_solve')
    return {
      format: 'captured-solve-v1',
      result: { ...output('solve'), snapshotId: null },
      files: [{ path: 'report.md' }],
    };
  throw new Error(role);
}
/** How each inventoried rule is broken, for one role it applies to. */
const breaks: Record<string, [string, (value: any) => void]> = {
  'text-format': ['scout', (v) => (v.result.retrieval.checkScope = ' \n ')],
  'url-format': ['scout', (v) => (v.result.retrieval.sources[0].url = 'https://user:secret@example.invalid/')],
  'reported-date': ['quick_screen', (v) => (v.result.candidate.firstPosed = { precision: 'day', value: '2025-02-30' })],
  'candidate-original-source': [
    'quick_screen',
    (v) => (v.result.candidate.sources = v.result.candidate.sources.map((s: any) => ({ ...s, role: 'related' }))),
  ],
  // Every field stays within its own limit; only the serialized candidate exceeds 262,144 bytes.
  'candidate-bytes': [
    'quick_screen',
    (v) =>
      Object.assign(v.result.candidate, {
        statement: wide(20000),
        assumptions: wide(10000),
        resolutionCriteria: wide(10000),
        layExplanation: wide(12000),
        scope: wide(2000),
        rationale: wide(2000),
        aliases: Array.from({ length: 20 }, (_, i) => `${String.fromCharCode(0x4e00 + i)}${wide(499)}`),
        authors: Array.from({ length: 20 }, (_, i) => `${String.fromCharCode(0x4e00 + i)}${wide(499)}`),
        sources: [
          v.result.candidate.sources[0],
          ...Array.from({ length: 31 }, (_, i) => ({
            url: `https://example.invalid/${'a'.repeat(1900)}/${i}`,
            title: wide(500),
            locator: null,
            role: 'related',
          })),
        ],
      }),
  ],
  'candidate-unique': ['quick_screen', (v) => (v.result.candidate.topics = ['Graphs', 'Graphs'])],
  'retrieval-unique-sources': [
    'scout',
    (v) => v.result.retrieval.sources.push(structuredClone(v.result.retrieval.sources[0])),
  ],
  'material-lead-resolution': [
    'novelty',
    (v) => (v.result.retrieval.materialLeads = [lead({ access: 'abstract_only', disposition: 'different_statement' })]),
  ],
  'material-lead-ids': ['scout', (v) => (v.result.retrieval.materialLeads = [lead(), lead()])],
  'quick-screen-candidate': ['quick_screen', (v) => Object.assign(v.result, { verdict: 'no_target' })],
  'quick-screen-sources': [
    'quick_screen',
    (v) =>
      Object.assign(v.result, { verdict: 'provisionally_eligible', retrieval: { ...v.result.retrieval, sources: [] } }),
  ],
  'novelty-conclusive-sources': ['novelty', (v) => (v.result.retrieval.sources = [])],
  'novelty-exact-match': [
    'novelty',
    (v) => {
      v.result.verdict = 'prior_resolution_found';
      v.result.retrieval.sources[0].matchesExactStatement = false;
    },
  ],
  'novelty-pass-leads': ['novelty', (v) => (v.result.retrieval.unresolvedLeads = ['SYNTHETIC open lead.'])],
  'solve-no-candidate': [
    'solve',
    (v) => Object.assign(v.result, { resultKind: 'no_candidate', claim: null, gaps: [], nextApproaches: [] }),
  ],
  'solve-claim': ['solve', (v) => Object.assign(v.result, { resultKind: 'candidate_proof', claim: null })],
  'critique-objection': ['critique', (v) => Object.assign(v.result, { verdict: 'blocking_objection', objections: [] })],
  'target-resolved-candidate': ['target_resolution', (v) => (v.result.candidate = null)],
  'target-resolved-alternatives': [
    'target_resolution',
    (v) => (v.result.alternatives = [{ summary: 'SYNTHETIC reading.', distinction: 'SYNTHETIC difference.' }]),
  ],
  'target-resolved-grounded': ['target_resolution', (v) => (v.result.retrieval.sources = [])],
  'target-unresolved-proposal': [
    'target_resolution',
    (v) => Object.assign(v.result, { outcome: 'insufficient', note: 'SYNTHETIC.' }),
  ],
  'target-unresolved-note': [
    'target_resolution',
    (v) => Object.assign(v.result, { outcome: 'insufficient', candidate: null, note: null }),
  ],
  'target-ambiguous-alternatives': [
    'target_resolution',
    (v) => Object.assign(v.result, { outcome: 'ambiguous', candidate: null, note: 'SYNTHETIC question?' }),
  ],
  'target-difficulty': ['target_resolution', (v) => (v.result.candidate.difficulty = 3)],
  'compact-safe-path': ['compact_solve', (v) => (v.files = [{ path: 'research/aux.py' }])],
  'compact-control-files': ['compact_solve', (v) => (v.files = [{ path: 'research/CLAUDE.local.md' }])],
  'compact-paths': ['compact_solve', (v) => (v.files = [{ path: 'A.txt' }, { path: 'a.txt' }])],
  // 256 valid, distinct paths (segments within 255 bytes); only the whole handoff exceeds 262,144 bytes.
  'compact-bytes': [
    'compact_solve',
    (v) =>
      (v.files = Array.from({ length: 256 }, (_, i) => ({
        // 1,021 characters: four 254-byte segments under `r/`.
        path: [
          'r',
          ...Array.from({ length: 4 }, (_, part) => `${String(i).padStart(3, '0')}-${part}-${'x'.repeat(248)}`),
        ].join('/'),
      }))),
  ],
};
/**
 * Rules named differently by the client: its source normalizer names an unacceptable URL with its own fixed sentence,
 * and the contract's control-file refinement has no message of its own, so it is named by its field.
 */
const expected: Record<string, string> = {
  'url-format': 'a source URL is not an absolute http(s) URL',
  'compact-control-files': 'files[0].path: failed a contract refinement',
};
/** The server's declared-evidence checks on a material-lead screen; the client's grammar and text state them. */
const serverEnforced = new Set([
  'novelty-leads-present',
  'novelty-unresolved-incomplete',
  'novelty-prior-lead',
  'novelty-lead-source',
  'novelty-prior-lead-match',
  'novelty-different-statement',
]);

function rejection(role: string, value: unknown): string {
  const kind = role === 'compact_solve' ? 'solve' : role;
  const profile =
    role === 'compact_solve'
      ? ({
          ...structuredClone(
            plan.roleProfiles!.find((p) => p.role === 'solve' && p.model.mode === 'subscription') ??
              plan.roleProfiles!.find((p) => p.role === 'solve')!
          ),
          format: 'execution-profile-v7',
          model: { ...plan.roleProfiles!.find((p) => p.role === 'solve')!.model, mode: 'subscription' },
          computation: (allowanceSolve as any).computation,
        } as unknown as ExecutionProfile)
      : v7(kind);
  const result = (value as any)?.result ?? {};
  const request: any = {
    task: {
      id: '00000000-0000-4000-8000-000000005406',
      kind,
      profile,
      problemVersionId: result.problemVersionId ?? null,
      critiqueTarget:
        result.kind === 'critique'
          ? { resultRevisionId: result.resultRevisionId, snapshotId: result.snapshotId }
          : null,
    },
  };
  try {
    parseResearch(request, value);
  } catch (error) {
    assert.ok(error instanceof ProviderError, String(error));
    assert.equal(error.kind, 'invalid_output');
    return error.detail ?? '';
  }
  return 'ACCEPTED';
}
const allowanceSolve = (await fixtures.researchCommandAllowanceFixtures()).solve;

test('every unbroken envelope is valid, so each rejection below is caused by its one broken rule', () => {
  for (const role of ['scout', 'quick_screen', 'novelty', 'solve', 'critique', 'target_resolution', 'compact_solve'])
    assert.equal(rejection(role, envelope(role)), 'ACCEPTED', role);
});

test('a synthetic output breaking each inventoried rule is rejected locally with a named reason', () => {
  const covered = new Set<string>();
  for (const rule of outputContractRules) {
    if (serverEnforced.has(rule.id)) continue;
    const entry = breaks[rule.id];
    assert.ok(entry, `a breaking case exists for ${rule.id}`);
    const [role, mutate] = entry;
    assert.ok(role in rule.paths, `${rule.id} applies to ${role}`);
    const value = envelope(role);
    mutate(value);
    const detail = rejection(role, value);
    assert.notEqual(detail, 'ACCEPTED', rule.id);
    assert.ok(detail.length > 0, `${rule.id} is named`);
    // Each rejection names exactly the broken rule: its own contract sentence, with two explicit exceptions.
    assert.ok(detail.includes(expected[rule.id] ?? rule.rule), `${rule.id}: ${detail}`);
    covered.add(rule.id);
  }
  assert.equal(covered.size + serverEnforced.size, outputContractRules.length);
});

test('the 2026-11-08 shape is now outside the go-v1.10 screen grammar and still rejected with its rule', () => {
  const novelty = outputSchema('novelty', v7('novelty')) as any;
  const other = novelty.properties.result.anyOf.find((b: any) => !b.properties.verdict.enum.includes('check_passed'));
  const leads = other.properties.retrieval.properties.materialLeads.items.anyOf;
  const resolving = leads.find((l: any) => !l.properties.disposition.enum.includes('unresolved'));
  assert.deepEqual(resolving.properties.access.enum, ['full_text']);
  const value = envelope('novelty');
  breaks['material-lead-resolution']![1](value);
  assert.match(
    rejection('novelty', value),
    /Resolving a material lead requires full text and an exact-statement comparison/
  );
});
