// #57 R1a/R1d: reading a go-v2 output. Synthetic values only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureId, outputFixtures } from '@coldharvest/contracts/go-v2/fixtures';
import {
  modelOutputGrammar,
  outputContextSchema,
  targetCardSchema,
  targetResolutionOutputSchema,
} from '@coldharvest/contracts/go-v2';
import {
  failedCheck,
  issueText,
  modelGrammar,
  modelRole,
  normalizeOutput,
  readOutput,
  type OutputContext,
} from '../src/launch/output.ts';
import { catalogResolution, launchProfile } from './helpers/launch-native.mts';
import { recordCandidate, recordLeanPlan, recordScreenOutput } from './helpers/standing-record.mts';
import { launchProposalLines, targetCardLines } from '../src/launch/proposal.ts';

const context = (change: Partial<OutputContext> = {}): OutputContext =>
  outputContextSchema.parse({
    targetVersionId: fixtureId(2),
    resultRevisionId: null,
    snapshotId: null,
    findingIds: [],
    artifactIds: [],
    offeredTargetIds: [],
    selectedFieldKeys: ['synthetic-field'],
    producedPaths: [],
    ...change,
  });
const novelty = () => structuredClone(outputFixtures().novelty) as Record<string, any>;

test('a role output sent as a JSON string is parsed, recorded and accepted with no other change', () => {
  const read = readOutput('novelty', JSON.stringify(novelty()), context());
  assert.equal(read.valid, true);
  assert.deepEqual(read.applied, [{ kind: 'json_string', path: '(root)' }]);
  assert.deepEqual(read.valid && read.value, novelty());
});

test('an object inside the output sent as a JSON string is parsed at its schema path', () => {
  const value = novelty();
  const read = readOutput('novelty', { ...value, retrieval: JSON.stringify(value.retrieval) }, context());
  assert.equal(read.valid, true);
  assert.deepEqual(read.applied, [{ kind: 'json_string', path: 'retrieval' }]);
  // A list inside a nested object, and the object that holds it, are each recorded.
  const nested = readOutput(
    'novelty',
    JSON.stringify({
      ...value,
      retrieval: JSON.stringify({ ...value.retrieval, sources: JSON.stringify(value.retrieval.sources) }),
    }),
    context()
  );
  assert.equal(nested.valid, true);
  assert.deepEqual(
    nested.applied.map((entry) => (entry.kind === 'json_string' ? entry.path : entry.kind)),
    ['(root)', 'retrieval', 'retrieval.sources']
  );
});

test('every stringified value of a full-size output is parsed, however many there are', () => {
  const value = novelty();
  value.retrieval.sources = Array.from({ length: 32 }, (_, i) =>
    JSON.stringify({ ...value.retrieval.sources[0], url: `https://example.com/synthetic-${i}` })
  );
  const read = readOutput('novelty', value, context());
  assert.equal(read.valid, true);
  assert.equal(read.applied.length, 32);
});

test('text the schema accepts is never parsed, even when it holds JSON', () => {
  const value = { ...novelty(), explanation: '{"synthetic":"text that is JSON"}' };
  const read = readOutput('novelty', value, context());
  assert.equal(read.valid, true);
  assert.deepEqual(read.applied, []);
  assert.equal(read.valid && (read.value as { explanation: string }).explanation, value.explanation);
  // Nothing else is coerced: a number sent as a string stays invalid.
  const candidate = outputFixtures().scout as Record<string, any>;
  const stars = structuredClone(candidate);
  stars.outcome.candidates[0].difficulty = '3';
  const refused = readOutput('scout', stars, context({ targetVersionId: null }));
  assert.equal(refused.valid, false);
  assert.deepEqual(refused.applied, []);
});

test('a compact envelope without files gets an empty list only when nothing was produced', () => {
  const compact = structuredClone(outputFixtures().compact_solve) as Record<string, any>;
  delete compact.files;
  assert.deepEqual(normalizeOutput('compact_solve', compact, 0).applied, [{ kind: 'missing_files' }]);
  assert.deepEqual(normalizeOutput('compact_solve', compact, 3).applied, []);
  assert.deepEqual(normalizeOutput('compact_solve', compact, null).applied, []);
  // No other role has a files field to add.
  assert.deepEqual(normalizeOutput('novelty', novelty(), 0).applied, []);
});

test('source URLs take their exact WHATWG serialization and the change is recorded', () => {
  const value = novelty();
  value.retrieval.sources[0].url = 'https://EXAMPLE.com';
  const read = readOutput('novelty', value, context());
  assert.equal(read.valid, true);
  assert.deepEqual(read.applied, [{ kind: 'source_urls', count: 1 }]);
  assert.equal(read.valid && (read.value as any).retrieval.sources[0].url, 'https://example.com/');
  // A URL the contract refuses is left as returned, and the output stays invalid.
  value.retrieval.sources[0].url = 'http://example.com/plain';
  const refused = readOutput('novelty', value, context());
  assert.equal(refused.valid, false);
  assert.deepEqual(refused.applied, []);
});

test('an invalid output is named by schema paths and rule names, never by its text', () => {
  const missing = novelty();
  delete missing.explanation;
  missing.verdict = 'SECRET returned text';
  const read = readOutput('novelty', missing, context());
  assert.equal(read.valid, false);
  const issues = read.valid ? [] : read.issues;
  assert(issues.some((issue) => issue.path === 'explanation' && issue.rule === 'invalid_type'));
  assert(!JSON.stringify(issues).includes('SECRET'));
  assert.match(issueText(issues), /^[A-Za-z0-9_.(): ;-]+$/);
  // A rule only the contract's refinements state is named by its contract name.
  const unsourced = novelty();
  unsourced.retrieval.sources = [];
  const rule = readOutput('novelty', unsourced, context());
  assert.deepEqual(rule.valid ? [] : rule.issues.map((issue) => issue.rule), ['novelty_sources']);
  assert.equal(failedCheck(rule.valid ? [] : rule.issues), 'novelty_sources');
  assert.equal(failedCheck(issues), 'field_shape');
});

test('an output is bound to the frozen input of its task', () => {
  const other = readOutput('novelty', novelty(), context({ targetVersionId: fixtureId(9) }));
  assert.deepEqual(other.valid ? [] : other.issues, [{ path: '(root)', rule: 'input_references' }]);
  assert.equal(failedCheck(other.valid ? [] : other.issues), 'reference_binding');
  const scout = readOutput(
    'scout',
    outputFixtures().scout,
    context({ targetVersionId: null, selectedFieldKeys: ['other'] })
  );
  assert.deepEqual(scout.valid ? [] : scout.issues, [{ path: 'outcome.candidates.0.fields', rule: 'selected_fields' }]);
  // A ranked scout with one usable candidate is delivered whole: the service skips the other (R5).
  const mixed = structuredClone(outputFixtures().scout) as Record<string, any>;
  mixed.outcome.candidates.push({
    ...mixed.outcome.candidates[0],
    statement: 'Synthetic second assertion.',
    fields: [{ key: 'other', originalLabel: 'Other' }],
  });
  assert.equal(readOutput('scout', mixed, context({ targetVersionId: null })).valid, true);
  const preparation = { kind: 'solve_preparation', targetVersionId: fixtureId(2), preparedPrompt: 'Synthetic prompt.' };
  assert.equal(readOutput('solve_preparation', preparation, context()).valid, true);
  const unbound = readOutput('solve_preparation', preparation, context({ targetVersionId: fixtureId(9) }));
  assert.deepEqual(unbound.valid ? [] : unbound.issues, [{ path: 'targetVersionId', rule: 'input_references' }]);
});

test('the model-facing role and grammar leave out what only the application knows', () => {
  const solve = launchProfile('solve', 'anthropic');
  assert.equal(modelRole(solve), 'inline_solve');
  assert.equal(modelRole(launchProfile('novelty', 'openai')), 'novelty');
  const inline = modelGrammar('inline_solve', 'anthropic', 'subscription')!;
  assert.deepEqual((inline.schema.properties as any).snapshotId, { type: 'null' });
  assert(!JSON.stringify(inline.schema).includes('"oneOf"') && !JSON.stringify(inline.schema).includes('"const"'));
  // go-v2.64: a preparation's prompt may be null with a known result; before it, always text.
  const preparation = modelGrammar('solve_preparation', 'openai', 'subscription')!;
  assert.deepEqual(
    (preparation.schema.properties as any).preparedPrompt.anyOf.map((type: { type: string }) => type.type),
    ['string', 'null']
  );
  const earlier = modelGrammar('solve_preparation', 'openai', 'subscription', 'go-v2.63')!;
  assert.equal((earlier.schema.properties as any).preparedPrompt.type, 'string');
  // A native API-key route uses the same schema as a subscription route.
  assert.equal(modelGrammar('inline_solve', 'anthropic', 'api_key').name, 'coldharvest_inline_solve_v2');
  // Every other role is the contract's own projection.
  assert.deepEqual(
    modelGrammar('compact_solve', 'openai', 'subscription')!.schema,
    modelOutputGrammar('compact_solve', 'openai', 'subscription').schema
  );
  const inlineSolve = { ...outputFixtures().compact_solve.result };
  assert.equal(readOutput('inline_solve', inlineSolve, context()).valid, true);
});

test('go-v2.80: a novelty report that does not judge exactly the supplied papers is refused, so a repair can follow', () => {
  const [a, b] = ['https://example.org/a', 'https://example.org/b'];
  const judge = (url: string) => ({ url, match: 'named_paper', note: 'Its title says so.' });
  const issues = (judged: string[] | null, suppliedPapers?: string[]) => {
    const report = { ...outputFixtures().novelty_check, ...(judged && { suppliedPapers: judged.map(judge) }) };
    const read = readOutput('novelty_check', report, context(suppliedPapers && { suppliedPapers }));
    return read.valid ? [] : read.issues.map(({ rule }) => rule);
  };
  assert.deepEqual(issues([a, b], [a, b]), []);
  assert.deepEqual(issues(null), []);
  for (const [judged, supplied] of [
    [null, [a]],
    [[a], [a, b]],
    [
      [a, a],
      [a, b],
    ],
    [[a], undefined],
  ] as const)
    assert.deepEqual(issues(judged && [...judged], supplied && [...supplied]), ['supplied_papers']);
});

test("the local grammar projection is the contract's own, for every role, provider and route it projects", async () => {
  const { z } = await import('zod');
  const {
    outputSchemas,
    postSolveNoveltyBeforeHeadlineSchema,
    postSolveNoveltyGrammarSchema,
    scoutConciseGrammarSchema,
    scoutHistoricalOutputSchema,
    solveBeforeHeadlineSchema,
    solveHeadlineGrammarSchema,
    solveLessonsGrammarSchema,
    verifyBackjudgeBeforeClaimDirectionSchema,
    verifyReviewBeforeFidelitySchema,
    verifyReviewCatalogClaimOutputSchema,
    noveltyBeforeKnownResultSchema,
    preparationBeforeKnownResultSchema,
  } = await import('@coldharvest/contracts/go-v2');
  const { modelGrammar, projectGrammar } = await import('../src/launch/output.ts');
  for (const role of Object.keys(outputSchemas) as (keyof typeof outputSchemas)[])
    for (const provider of ['openai', 'anthropic'] as const)
      for (const mode of ['subscription', 'api_key'] as const) {
        // go-v2.29 (N1): the contract's compact-solve grammars are its own (a capture around the solve with or
        // without the required headline); they are not exported, so this role is compared through the solve's.
        if (role === 'compact_solve') continue;
        const json = (source: object) =>
          JSON.parse(JSON.stringify(z.toJSONSchema(source as never, { target: 'draft-7', unrepresentable: 'throw' })));
        // go-v2.29 (N1): a solve's grammar requires the headline, and a novelty check's has the revision's own rules;
        // an older revision keeps exactly its earlier grammar.
        const schema = json(
          role === 'solve'
            ? solveBeforeHeadlineSchema
            : role === 'novelty_check'
              ? postSolveNoveltyBeforeHeadlineSchema
              : // go-v2.42 (VF): an earlier revision's statement review has no fidelity review.
                role === 'verify_review'
                ? verifyReviewBeforeFidelitySchema
                : // go-v2.64 (run 50): an earlier revision's screen and preparation have no known result.
                  role === 'novelty'
                  ? noveltyBeforeKnownResultSchema
                  : role === 'solve_preparation'
                    ? preparationBeforeKnownResultSchema
                    : // go-v2.70: an earlier revision's back-translation judge compares with the problem as stated.
                      role === 'verify_backjudge'
                      ? verifyBackjudgeBeforeClaimDirectionSchema
                      : outputSchemas[role]
        );
        // Client-go S: from go-v2.25 the scout's model grammar is the concise one (validation is unchanged).
        const current =
          role === 'scout'
            ? json(scoutConciseGrammarSchema)
            : role === 'solve'
              ? // go-v2.66: the current solve grammar carries the optional helper lesson report.
                json(solveLessonsGrammarSchema)
              : // go-v2.42 (VF): the statement review's grammar requires the fidelity review; go-v2.52: and, for a
                // stronger type, the catalog-claim assessment.
                role === 'verify_review'
                ? json(verifyReviewCatalogClaimOutputSchema)
                : // go-v2.80: only a check given a paper by a person is asked about it.
                  role === 'novelty_check'
                  ? json(postSolveNoveltyGrammarSchema)
                  : json(outputSchemas[role]);
        assert.deepEqual(
          projectGrammar(current, provider, 'subscription'),
          modelOutputGrammar(role, provider, mode).schema,
          `${role} ${provider} ${mode} native`
        );
        // go-v2.29 to go-v2.65: a solve's grammar has the headline and no lesson report.
        if (role === 'solve')
          assert.deepEqual(
            projectGrammar(json(solveHeadlineGrammarSchema), provider, 'subscription'),
            modelOutputGrammar(role, provider, mode, 'go-v2.65').schema,
            `${role} ${provider} ${mode} go-v2.65`
          );
        // go-v2.27: a historical scout grammar is the scout's earlier shape, without the ranked verdict estimates.
        assert.deepEqual(
          projectGrammar(role === 'scout' ? json(scoutHistoricalOutputSchema) : schema, provider, mode),
          modelOutputGrammar(role, provider, mode, 'go-v2.20').schema,
          `${role} ${provider} ${mode} historical`
        );
      }
  // Current native routes retain all bounds. Historical direct-API receipts retain the older
  // projection, which moved unsupported constraints into descriptions.
  const keywords = (node: unknown, found = new Set<string>()): Set<string> => {
    if (Array.isArray(node)) for (const item of node) keywords(item, found);
    else if (node && typeof node === 'object')
      for (const [key, value] of Object.entries(node)) {
        if (key !== 'properties') found.add(key);
        if (key === 'properties') for (const child of Object.values(value as object)) keywords(child, found);
        else keywords(value, found);
      }
    return found;
  };
  for (const role of ['solve_preparation', 'inline_solve'] as const) {
    for (const provider of ['openai', 'anthropic'] as const) {
      const native = modelGrammar(role, provider, 'api_key').schema;
      assert.deepEqual(native, modelGrammar(role, provider, 'subscription').schema);
      assert(keywords(native).has('minLength') && keywords(native).has('maxLength'));
    }
    const anthropic = modelGrammar(role, 'anthropic', 'api_key', 'go-v2.20').schema;
    for (const refused of ['minLength', 'maxLength', 'minimum', 'maximum', 'maxItems', 'pattern'])
      assert(!keywords(anthropic).has(refused), `${role}: ${refused}`);
    assert.match(JSON.stringify(anthropic), /Required constraints: /);
    const openai = keywords(modelGrammar(role, 'openai', 'api_key', 'go-v2.20').schema);
    assert(!openai.has('minLength') && !openai.has('maxLength'));
    // A subscription route keeps every bound in the schema itself.
    assert.doesNotMatch(JSON.stringify(modelGrammar(role, 'openai', 'subscription').schema), /Required constraints: /);
  }
  // N2b (go-v2.29): an inline solve's grammar requires the headline and states its rule; before go-v2.29 it has none.
  const required = (revision?: 'go-v2.28') => {
    const grammar = modelGrammar('inline_solve', 'openai', 'subscription', revision);
    const schema = grammar.schema as { anyOf?: { properties?: object; required?: string[] }[] } & {
      properties?: object;
      required?: string[];
    };
    const variants = schema.anyOf ?? [schema];
    return {
      headline: variants.some((v) => v.required?.includes('headline')),
      listed: variants.some((v) => v.properties && 'headline' in v.properties),
      rule: grammar.instructions.includes('headline:'),
    };
  };
  assert.deepEqual(required(), { headline: true, listed: true, rule: true });
  assert.deepEqual(required('go-v2.28'), { headline: false, listed: false, rule: false });
});

test('a solve with no sandbox may cite no file: the issue is named where the output is read', async () => {
  const { outputIssues } = await import('../src/launch/output.ts');
  const solve = structuredClone(outputFixtures().solve) as Record<string, any>;
  const answer = (paths: string[]) => ({
    ...solve,
    targetVersionId: fixtureId(2),
    snapshotId: null,
    findings: solve.findings.map((finding: Record<string, unknown>) => ({
      ...finding,
      evidenceArtifactIds: [],
      evidencePaths: paths,
      dependsOn: [],
      restates: [],
    })),
  });
  const context = outputContextSchema.parse({
    targetVersionId: fixtureId(2),
    selectedFieldKeys: [],
    offeredTargetIds: [],
    resultRevisionId: null,
    snapshotId: null,
    findingIds: [],
    artifactIds: [],
    producedPaths: [],
  });
  assert.deepEqual(outputIssues('inline_solve', answer([]), context), []);
  assert.deepEqual(outputIssues('inline_solve', answer(['notes.txt']), context), [
    { path: 'findings.0.evidencePaths', rule: 'reference_binding' },
  ]);
  // Never more issues than a receipt holds.
  const many = answer(['notes.txt']);
  many.findings = Array.from({ length: 80 }, (_, at) => ({ ...many.findings[0], key: `finding-${at}` }));
  const issues = outputIssues('inline_solve', many, context);
  assert.deepEqual([issues.length, issues[0]?.rule], [64, 'reference_binding']);
});

test('a re-screen that drops or changes a lead of the screen it continues is refused where the model can correct it', () => {
  // Server #50 B06L, first live gate: the service refuses such a re-screen on delivery and says only that
  // the output is invalid. Read here, `submit` names the part to correct.
  const first = novelty();
  const source = first.retrieval.sources[0];
  const lead = (id: string, url = source.url) => ({
    id,
    source: { url, title: source.title, locator: source.locator, role: source.role },
    access: 'full_text',
    disposition: 'does_not_resolve',
    comparison: 'Synthetic comparison.',
  });
  const screen = (leads: unknown[], sources = [source]) => ({
    ...novelty(),
    retrieval: { ...novelty().retrieval, sources, materialLeads: leads },
  });
  const prior = [{ id: 'lead-1', url: source.url, role: source.role }];
  const read = (
    value: unknown,
    leads: readonly { id: string; url: string; role: string; sourceId?: string | null }[] | null = prior
  ) => readOutput('novelty', value, context(), null, leads ?? undefined);
  // Kept, with a lead of its own beside it: valid.
  assert.equal(read(screen([lead('lead-1')])).valid, true);
  // Dropped, renumbered, or moved to another source: refused, by path and rule only.
  const other = { ...source, url: 'https://example.com/another-source' };
  for (const [why, value] of [
    ['dropped', screen([])],
    ['renumbered', screen([lead('lead-2')])],
    ['another source', screen([lead('lead-1', other.url)], [source, other])],
  ] as const) {
    const refused = read(value);
    assert.deepEqual(
      refused.valid ? null : refused.issues,
      [{ path: 'retrieval.materialLeads', rule: 'rescreen_prior_leads_kept' }],
      why
    );
    // The contract's check name a correction is registered under.
    assert.equal(failedCheck(refused.valid ? [] : refused.issues), 'reference_binding');
    // A first screen has no prior leads: the same value is valid.
    assert.equal(read(value, null).valid, true, why);
  }
  // go-v2.2 (#67 H05): a prior lead stating its work's DOI is kept by a lead at another copy's address that states
  // the same DOI, settled by reading that copy; without the identifier, another address is another source.
  const doi = '10.2478/puma-2015-0016';
  const copy = {
    ...source,
    url: 'https://reference-global.com/download/article/10.2478/puma-2015-0016.pdf',
    sourceId: doi,
  };
  const atCopy = {
    ...lead('lead-1', copy.url),
    source: { ...lead('lead-1', copy.url).source, sourceId: `doi:${doi}` },
  };
  const identified = [{ ...prior[0]!, sourceId: doi }];
  assert.equal(read(screen([atCopy], [source, copy]), identified).valid, true);
  assert.equal(read(screen([lead('lead-1', copy.url)], [source, copy]), prior).valid, false);
  // Another failure of the output is named first: the lead rule is only asked of an otherwise valid output.
  const broken = read({ ...screen([]), verdict: 'not-a-verdict' });
  assert.equal(broken.valid ? null : broken.issues[0]!.path, 'verdict');
});

test('catalog resolution copies the shown question and status, including success standard and date', () => {
  const { card, output } = catalogResolution();
  const binding = context({ offeredTargetIds: [card.targetId] });
  const read = (value: unknown, cards = [card]) =>
    readOutput('target_resolution', value, binding, null, undefined, cards);
  assert.equal(read(output).valid, true);
  for (const field of [
    'workType',
    'statement',
    'assumptions',
    'resolutionCriteria',
    'successStandard',
    'scope',
    'questionLocator',
  ]) {
    const bad = structuredClone(output);
    bad.candidate[field] = field === 'workType' ? 'synthetic-other' : 'SYNTHETIC-PRIVATE-WRONG';
    const result = read(bad);
    assert.equal(result.valid, false, field);
    if (!result.valid) {
      assert(result.issues.some((issue) => issue.path === `candidate.${field}`));
      assert(!JSON.stringify(result.issues).includes('SYNTHETIC-PRIVATE-WRONG'));
    }
  }
  const dated = structuredClone(output);
  dated.candidate.documentedStatus.asOf.value = '2025';
  const result = read(dated);
  assert.equal(result.valid, false);
  if (!result.valid)
    assert.deepEqual(result.issues, [{ path: 'candidate.documentedStatus', rule: 'input_references' }]);
  assert.equal(read(output, []).valid, false);
  // Historical requests have no new metadata; their own frozen contract bindings still apply.
  assert.equal(readOutput('target_resolution', dated, binding).valid, true);
  const imported = {
    ...card,
    scope: null,
    questionLocator: null,
    documentedStatus: { ...card.documentedStatus, sources: [] },
  };
  assert.equal(read(output, [imported]).valid, true);
});

test('a catalog entry not ready for a solve is completed: kept fields, its original source cited and retrieved (#67 H08)', () => {
  const { card, output } = catalogResolution();
  const binding = context({ offeredTargetIds: [card.targetId] });
  const original = output.candidate.sources.find((source: { role: string }) => source.role === 'original');
  // An imported entry: its statement is exact, it has no frozen standard, and it cites its original source.
  const unready = {
    ...card,
    solveReady: false,
    successStandard: null,
    typeDetails: { ...card.typeDetails, statementQuality: 'exact', sourceRefs: [original] },
  };
  const read = (value: unknown, entry = unready) =>
    readOutput('target_resolution', value, binding, null, undefined, [entry]);
  const issues = (value: unknown, entry = unready) => {
    const result = read(value, entry);
    return result.valid ? [] : result.issues;
  };
  assert.deepEqual(issues(output), []);
  // What the entry establishes is not replaced.
  const restated = structuredClone(output);
  restated.candidate.statement = 'A different synthetic question.';
  assert.deepEqual(issues(restated), [{ path: 'candidate.statement', rule: 'input_references' }]);
  // A historical description is completed into an exact statement.
  assert.deepEqual(
    issues(restated, {
      ...unready,
      typeDetails: { ...unready.typeDetails, statementQuality: 'historical_description' },
    }),
    []
  );
  // The entry's original source cited only as related is no binding.
  const related = structuredClone(output);
  related.candidate.sources = [
    ...related.candidate.sources.map((source: { role: string }) =>
      source.role === 'original' ? { ...source, role: 'related' } : source
    ),
    { url: 'https://example.com/another-original', title: 'Another source', locator: 'Question T', role: 'original' },
  ];
  assert(issues(related).some((issue) => issue.path === 'candidate.sources'));
  // Not retrieved, the original source does not back the completion.
  const unretrieved = structuredClone(output);
  unretrieved.retrieval.sources = [];
  assert.deepEqual(issues(unretrieved), [{ path: 'retrieval.sources', rule: 'input_references' }]);
  // An entry with no original source on record cannot be completed.
  assert(
    issues(output, { ...unready, typeDetails: { ...unready.typeDetails, sourceRefs: [] } }).some(
      (issue) => issue.path === 'candidate.sources'
    )
  );
});

test('a resolver relates its candidate only to offered catalog targets, for a new target or a chosen one (#67 H06)', () => {
  const { card, output } = catalogResolution();
  const binding = context({ offeredTargetIds: [card.targetId] });
  const issues = (value: unknown) => {
    const result = readOutput('target_resolution', value, binding, null, undefined, [card]);
    return result.valid ? [] : result.issues;
  };
  for (const catalogChoice of [null, card.targetId]) {
    const offered = structuredClone(output);
    offered.catalogChoice = catalogChoice;
    offered.candidate.relatedTargets = [{ targetNo: card.targetNo, relation: 'possible_duplicate', distinction: null }];
    // Never to the target it chooses.
    assert.deepEqual(
      issues(offered),
      catalogChoice ? [{ path: 'candidate.relatedTargets.0.targetNo', rule: 'input_references' }] : [],
      String(catalogChoice)
    );
    const other = structuredClone(offered);
    other.candidate.relatedTargets = [
      ...offered.candidate.relatedTargets,
      { targetNo: card.targetNo + 1, relation: 'distinct', distinction: 'Synthetic: another range.' },
    ];
    assert.deepEqual(
      issues(other),
      [{ path: `candidate.relatedTargets.${catalogChoice ? 0 : 1}.targetNo`, rule: 'input_references' }],
      String(catalogChoice)
    );
  }
});

test('a new resolver target names each offered target the participant named by number (#67 H06)', () => {
  const { card, output } = catalogResolution();
  const binding = context({ offeredTargetIds: [card.targetId] });
  const issues = (value: unknown, named?: number[]) => {
    const result = readOutput('target_resolution', value, binding, null, undefined, [card], undefined, named);
    return result.valid ? [] : result.issues;
  };
  const fresh = structuredClone(output);
  fresh.catalogChoice = null;
  fresh.candidate.relatedTargets = [];
  // A task given no such rule (or naming no offered number) is not held to it.
  assert.deepEqual(issues(fresh), []);
  assert.deepEqual(issues(fresh, [card.targetNo + 7]), []);
  assert.deepEqual(issues(fresh, [card.targetNo]), [{ path: 'candidate.relatedTargets', rule: 'input_references' }]);
  fresh.candidate.relatedTargets = [{ targetNo: card.targetNo, relation: 'distinct', distinction: 'Synthetic.' }];
  assert.deepEqual(issues(fresh, [card.targetNo]), []);
});

test('a provider is sent no default keyword, and an Anthropic API-key grammar stays within 16 unions (#67 H05)', async () => {
  const { modelOutputGrammar } = await import('@coldharvest/contracts/go-v2');
  const { providerGrammar, unionCount, anthropicUnionLimit } = await import('../src/launch/output.ts');
  const roles = ['scout', 'quick_screen', 'novelty', 'target_resolution', 'solve', 'critique'] as const;
  for (const role of roles)
    for (const provider of ['openai', 'anthropic'] as const)
      for (const mode of ['subscription', 'api_key'] as const) {
        // Only a plan from before native API keys (go-v2.20) sends a grammar to the provider's API itself: every later
        // API-key profile is pinned to the native harness, which takes the subscription form.
        const contract = modelOutputGrammar(role, provider, mode, mode === 'api_key' ? 'go-v2.20' : undefined)
          .schema as Record<string, unknown>;
        const sent = providerGrammar(contract, provider, mode, role, [fixtureId(11)]);
        assert.doesNotMatch(JSON.stringify(sent), /"default"/u, `${role} ${provider} ${mode}`);
        if (provider === 'anthropic' && mode === 'api_key')
          assert.ok(unionCount(sent) <= anthropicUnionLimit, `${role}: ${unionCount(sent)} unions`);
        // Everywhere else every field stays, required as the contract has it.
        else
          assert.deepEqual(
            sent,
            JSON.parse(JSON.stringify(contract, (key, value) => (key === 'default' ? undefined : value)))
          );
      }
});

test('the Anthropic API inventory scout can return menu notes on picks or no target within its union limit', async () => {
  const { modelOutputGrammar } = await import('@coldharvest/contracts/go-v2');
  const { providerGrammar, unionCount, anthropicUnionLimit } = await import('../src/launch/output.ts');
  const grammar = providerGrammar(
    modelOutputGrammar('scout', 'anthropic', 'api_key').schema,
    'anthropic',
    'api_key',
    'scout',
    [],
    true
  );
  assert.ok(unionCount(grammar) <= anthropicUnionLimit);
  assert.match(JSON.stringify(grammar), /"menuNotes"/);
  assert.doesNotMatch(JSON.stringify(grammar), /"candidates"/);
});

test('on the Anthropic API-key route a stated identifier and the related targets stay expressible (#67 H05)', async () => {
  const { modelOutputGrammar } = await import('@coldharvest/contracts/go-v2');
  const { providerGrammar } = await import('../src/launch/output.ts');
  const offered = [fixtureId(11), fixtureId(12)];
  for (const role of ['scout', 'quick_screen', 'novelty', 'target_resolution'] as const) {
    const sent = JSON.stringify(
      providerGrammar(modelOutputGrammar(role, 'anthropic', 'api_key').schema, 'anthropic', 'api_key', role, offered)
    );
    assert.match(sent, /"sourceId":\{[^}]*"type":"string"/u, role);
    assert.match(sent, /"required":\["url","title","locator","role","sourceId"\]/u, role);
    assert.match(sent, /"enum":\[true,false,null\]/u, role);
    if (role === 'target_resolution')
      assert.deepEqual(JSON.parse(sent).properties.catalogChoice.enum, [...offered, null]);
    if (role !== 'novelty') {
      assert.match(sent, /Required for break_record/);
      assert.match(sent, /"relatedTargets"/u, role);
      assert.match(sent, /"enum":\["open_problem","refute_claim","break_record"\]/u, role);
      assert.match(sent, /"sourceVersion":\{[^}]*"type":"string"/u, role);
      assert.match(sent, /For refute_claim, include at least one author\./u, role);
      assert.match(sent, /For refute_claim, set the status to asserted\./u, role);
    }
  }
});

test('a resolver carries the complete standing record and refuses a changed incumbent or scope', () => {
  const { card: sample, output } = catalogResolution();
  const given = { ...recordCandidate(), selectionRating: null, difficulty: null };
  const card = targetCardSchema.parse({
    ...sample,
    title: given.title,
    workType: given.workType,
    leanEligible: true,
    documentedStatus: {
      ...given.documentedStatus,
      asOf: { ...given.documentedStatus.asOf, originalText: null },
      sources: given.documentedStatus.sources.map(({ sourceId: _sourceId, ...source }) => source),
    },
    successStandard: given.successStandard,
    questionLocator: given.questionLocator,
    scope: given.scope,
    typeDetails: {
      ...sample.typeDetails,
      statementMarkdown: given.statement,
      assumptionsMarkdown: given.assumptions,
      resolutionCriteriaMarkdown: given.resolutionCriteria,
      standingRecord: given.standingRecord,
      leanPlan: recordLeanPlan,
    },
  });
  const binding = context({ offeredTargetIds: [card.targetId], selectedWorkTypeKeys: [given.workType] });
  const selected = targetResolutionOutputSchema.parse({ ...output, candidate: given });
  const read = (value: unknown, offered = card) =>
    readOutput('target_resolution', value, binding, null, undefined, [offered]);
  assert.equal(read(selected).valid, true);
  assert.deepEqual(
    read({
      ...selected,
      candidate: {
        ...given,
        standingRecord: {
          ...given.standingRecord,
          problem: {
            ...given.standingRecord.problem,
            parameters: given.standingRecord.problem.parameters.toReversed(),
          },
        },
      },
    }).valid,
    true
  );
  for (const candidate of [
    { ...given, leanEligible: false },
    {
      ...given,
      standingRecord: {
        ...given.standingRecord,
        baseline: { ...given.standingRecord.baseline, sourceVersion: 'Different edition' },
      },
    },
    {
      ...given,
      standingRecord: {
        ...given.standingRecord,
        problem: { ...given.standingRecord.problem, domain: 'A different domain.' },
      },
    },
  ])
    assert.equal(read({ ...selected, candidate }).valid, false);
  assert.equal(read(selected, { ...card, solveReady: false }).valid, false);

  const selectedText = targetCardLines(card)
    .map(({ text }) => text)
    .join('\n');
  assert.match(selectedText, /Break a standing record\. Source edition First edition/);
  assert.match(selectedText, /Incumbent 10 dimensionless.*strictly greater than 10/);
  assert.match(selectedText, /Table 2, row 3/);
  assert.match(selectedText, /domain size = 8/);
  assert.match(selectedText, /Lean suitability forecast eligible/);
  const proposalText = launchProposalLines(selected, [card])
    .map(({ text }) => text)
    .join('\n');
  assert.match(proposalText, /Lean suitability forecast undetermined/);
  assert.match(proposalText, /Synthetic Record Holder/);
});

test('an inline record solve names nonexistent evidence paths before any late delivery rejection', () => {
  const output = {
    ...outputFixtures().compact_solve.result,
    findings: [],
    standingRecordResult: {
      value: { numerator: '12', denominator: '1' },
      witness: 'All eight values are at least 12.',
      leanPlan: recordLeanPlan,
      evidencePaths: ['nonexistent.txt'],
    },
  };
  const bound = context({ targetVersionId: output.targetVersionId });
  const read = readOutput('inline_solve', output, bound);
  assert.equal(read.valid, false);
  assert.deepEqual(!read.valid && read.issues, [
    { path: 'standingRecordResult.evidencePaths', rule: 'reference_binding' },
  ]);
  output.standingRecordResult.evidencePaths = [];
  assert.equal(readOutput('inline_solve', output, bound).valid, true);
});

test('the incumbent and stronger record citations normalize together with the ordinary source lists', () => {
  const checkedAt = outputFixtures().novelty.retrieval.checkedAt;
  const candidate = recordCandidate(checkedAt);
  const baseline = candidate.standingRecord.baseline.source;
  const rawSource = { ...baseline, url: baseline.url.replace('doi.org', 'DOI.org') };
  const raw = {
    ...candidate,
    sources: [rawSource],
    documentedStatus: { ...candidate.documentedStatus, sources: [rawSource] },
    standingRecord: {
      ...candidate.standingRecord,
      baseline: { ...candidate.standingRecord.baseline, source: rawSource },
    },
  };
  const scout = outputFixtures().scout;
  const read = readOutput(
    'scout',
    {
      ...scout,
      outcome: { kind: 'candidates', candidates: [scout.outcome.candidates[0], raw] },
    },
    context({ targetVersionId: null })
  );
  assert.equal(read.valid, true);
  assert.deepEqual(read.applied, [{ kind: 'source_urls', count: 3 }]);

  const pin = 'a'.repeat(64);
  const screened = recordScreenOutput(raw, { targetVersionId: null, candidateSha256: pin }, checkedAt);
  const strongerSource = { ...baseline, url: 'https://EXAMPLE.org/bound', role: 'prior_art', sourceId: null };
  const readScreen = readOutput(
    'novelty',
    {
      ...screened,
      verdict: 'prior_resolution_found',
      retrieval: {
        ...screened.retrieval,
        sources: [
          ...screened.retrieval.sources,
          {
            ...strongerSource,
            retrievedAt: checkedAt,
            finding: 'Establishes a bound of 12.',
            matchesExactStatement: true,
          },
        ],
        materialLeads: [
          ...screened.retrieval.materialLeads,
          {
            id: 'stronger-bound',
            source: strongerSource,
            access: 'full_text',
            disposition: 'prior_resolution',
            comparison: 'Same conditions and stronger value.',
          },
        ],
      },
      standingRecordScreen: {
        ...screened.standingRecordScreen,
        status: 'superseded',
        strongerValue: { numerator: '12', denominator: '1' },
        strongerSource,
      },
    },
    context({ targetVersionId: null, recordCandidateSha256: pin })
  );
  assert.equal(readScreen.valid, true);
  assert.deepEqual(readScreen.applied, [{ kind: 'source_urls', count: 6 }]);
});

test('VF (go-v2.42): a statement review without its fidelity review is named while the reviewer can add it', async () => {
  const { outputIssues } = await import('../src/launch/output.ts');
  const base = {
    targetVersionId: fixtureId(2),
    selectedFieldKeys: [],
    offeredTargetIds: [],
    resultRevisionId: null,
    snapshotId: null,
    findingIds: [],
    artifactIds: [],
    producedPaths: [],
  };
  const review = { kind: 'verify_review', verdict: 'matches', note: 'Matches the claim.' };
  const item = { verdict: 'ok', reason: 'Matches.' };
  const fidelity = {
    targetVerdict: 'faithful',
    targetNote: 'States the catalog problem.',
    checklist: {
      quantifiers: item,
      domainsAndTypes: item,
      hypotheses: item,
      boundsAndConstants: item,
      edgeCases: item,
      junkValues: item,
    },
  };
  const required = outputContextSchema.parse({ ...base, requireFidelity: true });
  assert.deepEqual(outputIssues('verify_review', review, required), [
    { path: 'targetVerdict', rule: 'verify_fidelity' },
  ]);
  assert.deepEqual(outputIssues('verify_review', { ...review, ...fidelity }, required), []);
  assert.deepEqual(outputIssues('verify_review', review, outputContextSchema.parse(base)), []);
  // go-v2.52: a review under the catalog-claim rule names its missing assessment (null for any verdict but stronger),
  // and the rule applies on its own as the contract's submission check applies it.
  for (const context of [
    outputContextSchema.parse({ ...base, requireFidelity: true, requireCatalogClaim: true }),
    outputContextSchema.parse({ ...base, requireCatalogClaim: true }),
  ]) {
    assert.deepEqual(outputIssues('verify_review', { ...review, ...fidelity }, context), [
      { path: 'catalogClaim', rule: 'verify_catalog_claim' },
    ]);
    assert.deepEqual(outputIssues('verify_review', { ...review, ...fidelity, catalogClaim: null }, context), []);
  }
});

// go-v2.64 (run 50): a preparation may report a known result that settles the target. Its prompt may then be null (and
// is never uploaded), but only where the run ends on it; an older plan's grammar has neither.
test('go-v2.64: a preparation reports a known result, with its prompt where the run goes on', () => {
  const source = {
    url: 'https://example.org/synthetic/known-theorem',
    title: 'A synthetic known theorem',
    locator: null,
    role: 'prior_art',
    sourceId: null,
  };
  const knownResult = {
    source,
    reformulation: {
      knownStatement: 'Every synthetic tournament has a synthetic ranking.',
      locator: 'Theorem 2',
      direction: 'equivalent',
      translation: ['Read each synthetic set as a tournament.'],
      bridges: [{ fact: 'A standard synthetic correspondence.', source: null }],
    },
    explanation: 'Synthetic explanation.',
  };
  const grammar = modelGrammar('solve_preparation', 'openai', 'subscription').schema;
  const older = modelGrammar('solve_preparation', 'openai', 'subscription', 'go-v2.63').schema;
  assert(Object.hasOwn(grammar.properties as object, 'knownResult'));
  assert(!Object.hasOwn(older.properties as object, 'knownResult'));
  const read = (value: unknown, change: Partial<OutputContext> = {}, given = grammar) => {
    const result = readOutput(
      'solve_preparation',
      value,
      context(change),
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      given
    );
    return result.valid ? [] : result.issues;
  };
  const ending = { kind: 'solve_preparation', targetVersionId: fixtureId(2), preparedPrompt: null, knownResult };
  // A GO's preparation ends the run on it, with no prompt.
  assert.deepEqual(read(ending), []);
  // A run that goes on still owes its prompt, named while the model can write it; with the prompt it is delivered.
  assert.deepEqual(read(ending, { requirePreparedPrompt: true }), [
    { path: 'preparedPrompt', rule: 'preparation_known_result' },
  ]);
  assert.deepEqual(read({ ...ending, preparedPrompt: 'Synthetic prompt.' }, { requirePreparedPrompt: true }), []);
  // No prompt and no known result is never an output, and the known result's source is prior art.
  assert.deepEqual(read({ ...ending, knownResult: null }), [{ path: '(root)', rule: 'preparation_known_result' }]);
  assert.deepEqual(read({ ...ending, knownResult: { ...knownResult, source: { ...source, role: 'related' } } }), [
    { path: 'knownResult', rule: 'preparation_known_result' },
  ]);
  // Under an older plan's grammar the service refuses either field, even a null known result.
  const prompt = { kind: 'solve_preparation', targetVersionId: fixtureId(2), preparedPrompt: 'Synthetic prompt.' };
  assert.deepEqual(read(prompt, {}, older), []);
  assert.deepEqual(read({ ...prompt, knownResult: null }, {}, older), [{ path: 'knownResult', rule: 'field_shape' }]);
  assert.deepEqual(read({ ...ending, preparedPrompt: null }, {}, older), [
    { path: 'knownResult', rule: 'field_shape' },
    { path: 'preparedPrompt', rule: 'field_shape' },
  ]);
});

// go-v2.64: a screen's known_result lead is read under the grammar its plan gave it; an older one has none.
test('go-v2.64: a screen may settle the target through one known result; an older plan’s screen has none', async () => {
  const { modelOutputGrammar: grammarOf } = await import('@coldharvest/contracts/go-v2');
  const base = novelty();
  const source = {
    url: 'https://example.org/synthetic/known-theorem',
    title: 'A synthetic known theorem',
    locator: null,
    role: 'prior_art',
    sourceId: null,
  };
  const lead = {
    id: 'known-result',
    source,
    access: 'full_text',
    disposition: 'known_result',
    comparison: 'The target, restated.',
    reformulation: {
      knownStatement: 'Every synthetic tournament has a synthetic ranking.',
      locator: 'Theorem 2',
      direction: 'equivalent',
      translation: ['Read each synthetic set as a tournament.'],
      bridges: [],
    },
  };
  const screen = {
    ...base,
    verdict: 'prior_resolution_found',
    retrieval: {
      ...base.retrieval,
      sources: [
        ...base.retrieval.sources,
        { ...source, retrievedAt: base.retrieval.checkedAt, finding: 'Synthetic.', matchesExactStatement: false },
      ],
      materialLeads: [lead],
    },
  };
  const read = (value: unknown, revision?: 'go-v2.63') => {
    const result = readOutput(
      'novelty',
      value,
      context(),
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      grammarOf('novelty', 'openai', 'subscription', revision).schema
    );
    return result.valid ? [] : result.issues;
  };
  assert.deepEqual(read(screen), []);
  assert.deepEqual(read(screen, 'go-v2.63'), [
    { path: 'retrieval.materialLeads.0.reformulation', rule: 'field_shape' },
  ]);
  // A bridging fact's source address is normalized as the lead's own is, so the same reading matches it.
  const bridged = {
    ...screen,
    retrieval: {
      ...screen.retrieval,
      sources: [
        ...screen.retrieval.sources,
        {
          ...source,
          url: 'https://example.org/b',
          retrievedAt: base.retrieval.checkedAt,
          finding: 'Synthetic.',
          matchesExactStatement: false,
        },
      ],
      materialLeads: [
        {
          ...lead,
          reformulation: {
            ...lead.reformulation,
            bridges: [{ fact: 'A sourced fact.', source: { ...source, url: 'https://EXAMPLE.org/b' } }],
          },
        },
      ],
    },
  };
  assert.deepEqual(read(bridged), []);
  // A passing check has no known result, and only a known result has a reformulation.
  assert(read({ ...screen, verdict: 'check_passed' }).some((issue) => issue.rule === 'novelty_unresolved'));
  const misplaced = {
    ...screen,
    retrieval: { ...screen.retrieval, materialLeads: [{ ...lead, disposition: 'does_not_resolve' }] },
  };
  assert(read({ ...misplaced, verdict: 'check_passed' }).some((issue) => issue.rule === 'novelty_known_result'));
});
