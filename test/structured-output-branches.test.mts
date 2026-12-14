// Issue 46 B03: per-outcome structured-output branches. Provider grammars enforce what each route can express;
// the zod contract stays the authority. Checked here with a small validator for the JSON Schema subset these
// schemas use (type, enum, properties/required/additionalProperties, items, minItems/maxItems, anyOf, pattern).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import * as fixtures from '@coldharvest/contracts/go-v1/fixtures';
import { outputSchema, parseResearch } from '../src/providers/types.ts';

type Node = Record<string, any>;
function valid(schema: Node, value: unknown): boolean {
  if (schema.anyOf) return schema.anyOf.some((branch: Node) => valid(branch, value));
  if (schema.enum && !schema.enum.some((item: unknown) => item === value)) return false;
  const types: string[] = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  const kind =
    value === null
      ? 'null'
      : Array.isArray(value)
        ? 'array'
        : Number.isInteger(value)
          ? 'integer'
          : typeof value === 'number'
            ? 'number'
            : typeof value;
  if (types.length && !types.some((type) => type === kind || (type === 'number' && kind === 'integer'))) return false;
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && [...value].length < schema.minLength) return false;
    if (schema.maxLength !== undefined && [...value].length > schema.maxLength) return false;
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) return false;
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return false;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return false;
    if (schema.items && !value.every((item) => valid(schema.items, item))) return false;
  }
  if (kind === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!(key in record)) return false;
    for (const [key, item] of Object.entries(record)) {
      const child = schema.properties?.[key];
      if (!child) {
        if (schema.additionalProperties === false) return false;
        continue;
      }
      if (!valid(child, item)) return false;
    }
  }
  return true;
}

const roles = [
  'scout',
  'quick_screen',
  'novelty',
  'solve_preparation',
  'solve',
  'critique',
  'target_resolution',
] as const;
const profiles = new Map<string, any>();
const collect = (value: any, depth = 0) => {
  if (!value || typeof value !== 'object' || depth > 8) return;
  if (Array.isArray(value)) return value.forEach((item) => collect(item, depth + 1));
  if (
    typeof value.format === 'string' &&
    value.format.startsWith('execution-profile-') &&
    typeof value.role === 'string'
  ) {
    const key = `${value.format}:${value.role}:${value.model?.provider}:${value.model?.mode}:${value.computation ? 'c' : '-'}`;
    if (!profiles.has(key)) profiles.set(key, value);
  }
  for (const item of Object.values(value)) collect(item, depth + 1);
};
for (const [name, build] of Object.entries(fixtures))
  if (typeof build === 'function' && /Fixtures$/.test(name)) collect(await (build as () => Promise<unknown>)());
const cases: [string, (typeof roles)[number], any][] = [
  ...roles.map((role) => [`${role}|none`, role, undefined] as [string, (typeof roles)[number], any]),
  ...[...profiles].map(([key, profile]) => [`${profile.role}|${key}`, profile.role, profile] as [string, any, any]),
];

// Digests of outputSchema() for every role/profile at client 3c2d5f3, before B03. Only novelty and
// target_resolution may change; every other output's request grammar stays byte-identical.
const unaffected: Record<string, string> = {
  'scout|none': '652b6903abcb2e6aed6d61e93798a3a5e5ab6ad6699ff60ec22ddacc0bca3cc1',
  'quick_screen|none': 'aad51cdfc3362e0f65f42890b4e711de03b2e1cb5b5ed658d0a206e8e7fb9f28',
  'solve_preparation|none': 'b25210ff7e1897777a9028b0036b274fe5e3358f347d36cd5b40c17a852a2e94',
  'solve|none': 'b61b87522b48f553283029cc0df36e444314dcd298a6c5aaa0ea846aa46aa51b',
  'critique|none': 'bc432b9f2f072efb2f6e3819efbe64499c58d15dfb1bde5ffb9a24577c15b258',
  'scout|execution-profile-v2:scout:openai:subscription:-':
    '652b6903abcb2e6aed6d61e93798a3a5e5ab6ad6699ff60ec22ddacc0bca3cc1',
  'solve_preparation|execution-profile-v2:solve_preparation:openai:subscription:-':
    'b25210ff7e1897777a9028b0036b274fe5e3358f347d36cd5b40c17a852a2e94',
  'solve|execution-profile-v2:solve:openai:subscription:c':
    'b61b87522b48f553283029cc0df36e444314dcd298a6c5aaa0ea846aa46aa51b',
  'critique|execution-profile-v2:critique:openai:subscription:-':
    'bc432b9f2f072efb2f6e3819efbe64499c58d15dfb1bde5ffb9a24577c15b258',
  'solve|execution-profile-v2:solve:anthropic:subscription:c':
    'b61b87522b48f553283029cc0df36e444314dcd298a6c5aaa0ea846aa46aa51b',
  'critique|execution-profile-v2:critique:anthropic:subscription:-':
    'bc432b9f2f072efb2f6e3819efbe64499c58d15dfb1bde5ffb9a24577c15b258',
  'scout|execution-profile-v3:scout:openai:subscription:-':
    '1d06a926af8f70f68a92f066a7d1c9dd5e08f9dd001c46a4350c309cd527df46',
  'solve_preparation|execution-profile-v3:solve_preparation:openai:subscription:-':
    'b25210ff7e1897777a9028b0036b274fe5e3358f347d36cd5b40c17a852a2e94',
  'solve|execution-profile-v3:solve:openai:subscription:c':
    'b61b87522b48f553283029cc0df36e444314dcd298a6c5aaa0ea846aa46aa51b',
  'critique|execution-profile-v3:critique:openai:subscription:-':
    'bc432b9f2f072efb2f6e3819efbe64499c58d15dfb1bde5ffb9a24577c15b258',
  'solve|execution-profile-v3:solve:anthropic:subscription:c':
    'b61b87522b48f553283029cc0df36e444314dcd298a6c5aaa0ea846aa46aa51b',
  'critique|execution-profile-v3:critique:anthropic:subscription:-':
    'bc432b9f2f072efb2f6e3819efbe64499c58d15dfb1bde5ffb9a24577c15b258',
  'scout|execution-profile-v4:scout:openai:subscription:-':
    '1d06a926af8f70f68a92f066a7d1c9dd5e08f9dd001c46a4350c309cd527df46',
  'solve_preparation|execution-profile-v4:solve_preparation:openai:subscription:-':
    'b25210ff7e1897777a9028b0036b274fe5e3358f347d36cd5b40c17a852a2e94',
  'solve|execution-profile-v4:solve:openai:subscription:c':
    '41102e5705b3e84ae29e43615589df7abcbd6c89d5e5114a151eb39ce44b5f57',
  'critique|execution-profile-v4:critique:openai:subscription:-':
    'bc432b9f2f072efb2f6e3819efbe64499c58d15dfb1bde5ffb9a24577c15b258',
  'solve|execution-profile-v4:solve:anthropic:subscription:c':
    '41102e5705b3e84ae29e43615589df7abcbd6c89d5e5114a151eb39ce44b5f57',
  'critique|execution-profile-v4:critique:anthropic:subscription:-':
    'bc432b9f2f072efb2f6e3819efbe64499c58d15dfb1bde5ffb9a24577c15b258',
  'scout|execution-profile-v1:scout:openai:subscription:-':
    '652b6903abcb2e6aed6d61e93798a3a5e5ab6ad6699ff60ec22ddacc0bca3cc1',
  'solve_preparation|execution-profile-v1:solve_preparation:openai:subscription:-':
    'b25210ff7e1897777a9028b0036b274fe5e3358f347d36cd5b40c17a852a2e94',
  'solve|execution-profile-v1:solve:openai:subscription:-':
    'b61b87522b48f553283029cc0df36e444314dcd298a6c5aaa0ea846aa46aa51b',
  'critique|execution-profile-v1:critique:openai:subscription:-':
    'bc432b9f2f072efb2f6e3819efbe64499c58d15dfb1bde5ffb9a24577c15b258',
  'solve|execution-profile-v1:solve:anthropic:api_key:-':
    'b61b87522b48f553283029cc0df36e444314dcd298a6c5aaa0ea846aa46aa51b',
  'critique|execution-profile-v1:critique:anthropic:api_key:-':
    'bc432b9f2f072efb2f6e3819efbe64499c58d15dfb1bde5ffb9a24577c15b258',
};

test('outputs other than novelty and target_resolution keep their exact request grammar', () => {
  const compact = /execution-profile-v[567]:/;
  // go-v1.10 (#54): v7 grammars add the contract's rule descriptions; without them they are the role grammar exactly.
  const withoutDescriptions = (value: unknown) =>
    JSON.parse(JSON.stringify(value), (key, item) =>
      key === 'description' && typeof item === 'string' ? undefined : item
    );
  let checked = 0,
    v5 = 0;
  for (const [key, role, profile] of cases) {
    if (role === 'novelty' || role === 'target_resolution') continue;
    assert.equal(
      createHash('sha256')
        .update(JSON.stringify(withoutDescriptions(outputSchema(role, profile))))
        .digest('hex'),
      // go-v1.8 (#46) v5 and go-v1.9 (#48) v6 profiles are the compact family: each keeps its v4 request grammar
      // exactly. A role without a recorded v4 digest (no fixture pinned it) has the same grammar as without a profile.
      compact.test(key)
        ? (unaffected[key.replace(compact, 'execution-profile-v4:')] ?? unaffected[`${role}|none`])
        : unaffected[key],
      key
    );
    checked++;
    if (compact.test(key)) v5++;
  }
  assert.equal(checked - v5, Object.keys(unaffected).length);
  assert(v5 > 0, 'compact-family profiles are checked against their role grammar');
  assert(
    cases.some(([key]) => key.includes('execution-profile-v6')),
    'go-v1.9 v6 profiles are checked against their role grammar'
  );
});

test('native grammars keep an object root', () => {
  for (const [key, role, profile] of cases) {
    const schema = outputSchema(role, profile);
    assert.equal(schema.type, 'object', key);
    assert.equal(schema.anyOf, undefined, key);
    assert(!JSON.stringify(schema).includes('"oneOf"'), key);
  }
});

const shared = await fixtures.researchFixtures();
const novelty: any = shared.outputs.find((output) => output.kind === 'novelty');
const resolverRequest = { task: { kind: 'target_resolution', problemVersionId: null, critiqueTarget: null } } as any;
const resolver = (outcome: string, patch: Record<string, unknown> = {}) => ({
  kind: 'target_resolution',
  outcome,
  candidate: outcome === 'resolved' ? { ...shared.candidate, difficulty: null } : null,
  catalogChoice: null,
  alternatives: outcome === 'ambiguous' ? [{ summary: 'Reading A', distinction: 'Fixes m.' }] : [],
  note: outcome === 'resolved' ? null : 'Which reading do you mean?',
  retrieval: { ...novelty.retrieval, sources: novelty.retrieval.sources.slice(0, 1) },
  ...patch,
});
const forms = (role: 'novelty' | 'target_resolution', profile?: unknown) => {
  return { native: outputSchema(role, profile as any) as Node };
};
const envelope = (result: unknown) => ({ result, files: [] });

test('target resolution: each outcome branch accepts the contract fixtures on every route', () => {
  for (const outcome of ['resolved', 'ambiguous', 'insufficient']) {
    const output = resolver(outcome);
    assert.equal(parseResearch(resolverRequest, envelope(output)).result.kind, 'target_resolution', outcome);
    for (const [route, schema] of Object.entries(forms('target_resolution')))
      assert(valid(schema, envelope(output)), `${route} rejects a valid ${outcome}`);
  }
});

test('target resolution: resolved with alternatives is rejected where the route can express it', () => {
  // The live failure (issue 46): resolved, a candidate, no catalog choice, two sources, three alternatives.
  const live = resolver('resolved', {
    alternatives: ['primary reading', 'fixed-m version', 'quantitative version'].map((summary) => ({
      summary,
      distinction: 'Synthetic distinction.',
    })),
    retrieval: {
      ...novelty.retrieval,
      sources: [
        novelty.retrieval.sources[0],
        { ...novelty.retrieval.sources[0], url: 'https://example.invalid/second' },
      ],
    },
  });
  assert.throws(() => parseResearch(resolverRequest, envelope(live)), { kind: 'invalid_output' });
  const { native } = forms('target_resolution');
  assert(!valid(native, envelope(live)));
  // Rules every route expresses: an unresolved outcome never proposes a target and always has a note,
  // an ambiguous one names readings, and a resolved target does not assess difficulty.
  for (const bad of [
    resolver('ambiguous', { candidate: { ...shared.candidate, difficulty: null } }),
    resolver('insufficient', { note: null }),
    resolver('ambiguous', { alternatives: [] }),
    resolver('resolved', { candidate: null }),
    resolver('resolved', { candidate: { ...shared.candidate, difficulty: 2 } }),
  ]) {
    assert.throws(() => parseResearch(resolverRequest, envelope(bad)), { kind: 'invalid_output' });
    for (const [route, schema] of Object.entries(forms('target_resolution')))
      assert(
        !valid(schema, envelope(bad)),
        `${route} accepts ${JSON.stringify([bad.outcome, bad.note, bad.alternatives.length])}`
      );
  }
});

test('novelty: a pass may not carry unresolved or resolving leads where the route can express it', () => {
  const novelProfile = [...profiles.values()].find((p) => p.role === 'novelty' && p.format === 'execution-profile-v4');
  assert(novelProfile);
  const request = {
    task: { kind: 'novelty', problemVersionId: novelty.problemVersionId, critiqueTarget: null, profile: novelProfile },
  } as any;
  const lead = (disposition: string) => ({
    id: 'lead-1',
    source: { url: 'https://example.invalid/lead', title: null, locator: null, role: 'related' },
    access: 'full_text',
    disposition,
    comparison: disposition === 'unresolved' ? null : 'Synthetic comparison.',
  });
  const pass = { ...novelty, retrieval: { ...novelty.retrieval, materialLeads: [lead('does_not_resolve')] } };
  const incomplete = {
    ...pass,
    verdict: 'check_incomplete',
    retrieval: {
      ...pass.retrieval,
      sources: [],
      unresolvedLeads: ['Lead not reachable.'],
      materialLeads: [lead('unresolved')],
    },
  };
  for (const output of [pass, incomplete]) {
    assert.equal((parseResearch(request, envelope(output)).result as any).verdict, output.verdict);
    for (const [route, schema] of Object.entries(forms('novelty', novelProfile)))
      assert(valid(schema, envelope(output)), `${route} rejects a valid ${output.verdict}`);
  }
  const resolving = { ...pass, retrieval: { ...pass.retrieval, materialLeads: [lead('prior_resolution')] } };
  const pending = { ...pass, retrieval: { ...pass.retrieval, unresolvedLeads: ['Open lead.'] } };
  const unsourced = { ...pass, retrieval: { ...pass.retrieval, sources: [] } };
  for (const bad of [resolving, pending, unsourced])
    assert.throws(() => parseResearch(request, envelope(bad)), { kind: 'invalid_output' });
  const { native } = forms('novelty', novelProfile);
  assert(!valid(native, envelope(resolving)));
  assert(!valid(native, envelope(unsourced)));
  assert(!valid(native, envelope(pending)));
  // maxItems is unsupported in Anthropic strict tools: an unresolved lead on a pass stays a local rule there.
});
