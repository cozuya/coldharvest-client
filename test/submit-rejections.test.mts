// Client-go C: every submit rejection names the offending element and states its rule in plain words.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { test } from 'node:test';
import { namedOutputChecks, outputContextSchema } from '@coldharvest/contracts/go-v2';
import { fixtureId, outputFixtures } from '@coldharvest/contracts/go-v2/fixtures';
import { checkWords, explainedReply, ruleWords } from '../src/launch/rejections.ts';
import { explainedValue, submissionIssues } from '../src/launch/submit.ts';
import { launchOutput, rankedScout } from './helpers/launch-native.mts';
import { modelGrammar } from '../src/launch/output.ts';
import { keysAt, schemaShape, shapeAt } from '../src/launch/schema-shape.ts';

const recorded = JSON.parse(
  await fs.readFile(new URL('./fixtures/submit-rejections/scout-menu-notes-undated.json', import.meta.url), 'utf8')
);
const context = (extra: Record<string, unknown> = {}) =>
  outputContextSchema.parse({
    targetVersionId: null,
    resultRevisionId: null,
    snapshotId: null,
    findingIds: [],
    artifactIds: [],
    offeredTargetIds: [],
    selectedFieldKeys: ['synthetic-field'],
    selectedWorkTypeKeys: ['open_problem'],
    producedPaths: [],
    ...extra,
  });
const reply = (role: Parameters<typeof submissionIssues>[0]['outputRole'], value: unknown, bound = context()) =>
  explainedReply(submissionIssues({ outputRole: role, context: bound }, value), explainedValue(role, value), bound);

test('every rule the contract can name is stated in plain words', () => {
  for (const check of namedOutputChecks) assert.ok(checkWords[check]?.length > 20, check);
  for (const rule of ['input_references', 'selected_fields', 'invalid_type', 'too_big', 'unrecognized_keys'])
    assert.ok(ruleWords(rule), rule);
});

test('the recorded dogfood rejection names both undated heavily_attempted notes by part, with the rule', () => {
  const bound = context(recorded.context);
  // The contract still reports it at the root: that is what reached the model.
  assert.deepEqual(submissionIssues({ outputRole: 'scout', context: bound }, recorded.output), [
    { path: '(root)', rule: 'scout_menu_notes' },
  ]);
  const text = reply('scout', recorded.output, bound);
  assert.match(text, /^rejected\n\(root\): scout_menu_notes — each menu note names a different menu part/);
  assert.match(
    text,
    /\n {2}outcome\.menuNotes\.0 \(partId "synthetic-source:problems\/4#main#a"\): heavily_attempted needs at least one source with a date \(YYYY-MM-DD\), and none of its 2 sources has one; date a source, or use another disposition\./
  );
  assert.match(
    text,
    /\n {2}outcome\.menuNotes\.1 \(partId "synthetic-source:problems\/6#main#a"\): heavily_attempted needs at least one source with a date \(YYYY-MM-DD\), and none of its 1 sources has one/
  );
  // Dated, the same submission is accepted.
  const dated = structuredClone(recorded.output);
  for (const note of dated.outcome.menuNotes) note.sources[0].date = '2024-05-01';
  assert.equal(reply('scout', dated, bound), 'accepted');
});

test('a menu note names a picked, repeated or self-duplicate part: each element is named, model text never', () => {
  const bound = context(recorded.context);
  const output = structuredClone(recorded.output);
  const [first, second] = output.outcome.menuNotes;
  first.sources[0].date = '2024-05-01';
  second.sources[0].date = '2024-05-01';
  output.outcome.menuNotes.push(
    { ...first, partId: output.outcome.picks[0].partId },
    { ...first, partId: 'MODEL-INVENTED-PART', disposition: 'duplicate_of', duplicateOfPartId: 'MODEL-INVENTED-PART' }
  );
  output.outcome.menuNotes.push({ ...second });
  const text = reply('scout', output, bound);
  assert.match(
    text,
    /outcome\.menuNotes\.2 \(partId "synthetic-source:problems\/1#main#a"\): this part is also picked/
  );
  assert.match(text, /outcome\.menuNotes\.3: duplicateOfPartId names the part itself\./);
  assert.match(
    text,
    /outcome\.menuNotes\.4 \(partId "synthetic-source:problems\/6#main#a"\): another note already names/
  );
  assert.doesNotMatch(text, /MODEL-INVENTED-PART/);
});

test('a reference rejection names the pick outside the menu and the menu part left unassessed', () => {
  const bound = context(recorded.context);
  const output = structuredClone(recorded.output);
  output.outcome.menuNotes = [];
  output.outcome.picks[1].partId = 'MODEL-INVENTED-PART';
  output.outcome.verdicts.pop();
  const text = reply('scout', output, bound);
  assert.match(text, /^rejected\n\(root\): input_references — /);
  assert.match(text, /\n {2}outcome\.picks\.1\.partId: is not a part of this task’s menu\./);
  assert.match(text, /\n {2}outcome\.verdicts: has no verdict for menu part "synthetic-source:problems\/6#main#a"/);
  assert.doesNotMatch(text, /MODEL-INVENTED-PART/);
});

test('custom checks of whole objects name their elements: picks, retrieval, candidates, findings, critique', () => {
  const bound = context(recorded.context);
  const picks = structuredClone(recorded.output);
  picks.outcome.menuNotes = [];
  picks.outcome.picks.push(structuredClone(picks.outcome.picks[0]));
  assert.match(
    reply('scout', picks, bound),
    /outcome\.picks\.2\.partId: picks "synthetic-source:problems\/1#main#a" again/
  );

  const leads = launchOutput('novelty');
  leads.targetVersionId = fixtureId(2);
  leads.retrieval.materialLeads = [
    {
      id: 'lead-a',
      source: { ...leads.retrieval.sources[0], url: 'https://example.org/other' },
      access: 'full_text',
      disposition: 'does_not_resolve',
      comparison: 'Synthetic.',
    },
  ];
  assert.match(
    reply('novelty', leads, context({ targetVersionId: fixtureId(2) })),
    /retrieval: material_lead_source — [^\n]+\n {2}retrieval\.materialLeads\.0\.source: a does_not_resolve lead whose source \(role original\) is not in retrieval\.sources/
  );

  const scout = rankedScout(1);
  scout.outcome.candidates[0].topics = ['a', 'b', 'a'];
  assert.match(
    reply('scout', scout),
    /outcome\.candidates\.0: candidate_unique — [^\n]+\n {2}outcome\.candidates\.0\.topics\.2: repeats an earlier entry/
  );
  const rating = rankedScout(1);
  rating.outcome.candidates[0].difficulty = 5;
  assert.match(reply('scout', rating), /outcome\.candidates\.0\.difficulty: is 5 but selectionRating\.stars is 3/);

  const critique = structuredClone(outputFixtures().critique) as Record<string, any>;
  critique.findings = [critique.findings[0], critique.findings[0]];
  assert.match(
    reply(
      'critique',
      critique,
      context({ resultRevisionId: critique.resultRevisionId, snapshotId: critique.snapshotId })
    ),
    /findings\.1\.findingId: reviews a finding already reviewed\./
  );
});

test('a menu without the triage flag keeps its verdicts: only the pick outside the menu is named', () => {
  const bound = context({ inventoryPartIds: recorded.context.inventoryPartIds });
  const output = structuredClone(recorded.output);
  output.outcome.menuNotes = [];
  output.outcome.picks[1].partId = 'MODEL-INVENTED-PART';
  const text = reply('scout', output, bound);
  assert.match(text, /outcome\.picks\.1\.partId: is not a part of this task’s menu\./);
  assert.doesNotMatch(text, /outcome\.verdicts|rankingSummary/);
});

test('every issue keeps its path and rule within the byte budget, whatever its elements take', () => {
  const issues = Array.from({ length: 40 }, (_, i) => ({ path: `outcome.candidates.${i}`, rule: 'candidate_unique' }));
  const candidates = Array.from({ length: 40 }, () => ({
    topics: Array.from({ length: 20 }, () => 'é'),
    aliases: [],
    canonicalSourceIds: [],
    fields: [],
    sources: [],
  }));
  const text = explainedReply(issues, { outcome: { candidates } });
  assert.ok(Buffer.byteLength(text) <= 16 * 1024, String(Buffer.byteLength(text)));
  for (let i = 0; i < 40; i++) assert.match(text, new RegExp(`\\noutcome\\.candidates\\.${i}: candidate_unique`));
  assert.match(text, /more not shown\./);
  assert.ok(text.isWellFormed());
});

test('colliding Lean paths and unsupported novelty findings are named element by element', () => {
  const paths = explainedReply([{ path: '(root)', rule: 'verify_paths' }], {
    kind: 'formalize',
    files: ['Proof/Main.lean', 'Proof', 'proof/main.lean'],
  });
  assert.match(paths, /\n {2}files\.1: is inside|\n {2}files\.0: is inside/);
  assert.match(paths, /\n {2}files\.2: names the same file as files\.0\./);
  const novelty = explainedReply([{ path: 'findings', rule: 'novelty_finding_evidence' }], {
    sources: [{ access: 'blocked' }],
    findings: [
      { findingId: 'a', status: 'known', sourceIndices: [0] },
      { findingId: 'b', status: 'not_found', sourceIndices: [3, 3] },
    ],
  });
  // Client #48 (go-v2.29): a known finding citing only a blocked source is no longer named.
  assert.doesNotMatch(novelty, /findings\.0\.sourceIndices|neither blocked/);
  assert.match(novelty, /findings\.1\.sourceIndices\.0: is 3, but sources has 1\./);
  assert.match(novelty, /findings\.1\.sourceIndices\.1: repeats an index\./);
});

// go-v2.64 (run 50): a known result's rejections name the element and say the rule.
test('go-v2.64: a known result without its reformulation, a second one, or a prompt the run still owes is named', () => {
  const source = {
    url: 'https://example.org/synthetic/known-theorem',
    title: 'A synthetic known theorem',
    locator: null,
    role: 'prior_art' as const,
    sourceId: null,
  };
  const reformulation = {
    knownStatement: 'Every synthetic tournament has a synthetic ranking.',
    locator: 'Theorem 2',
    direction: 'equivalent' as const,
    translation: ['Read each synthetic set as a tournament.'],
    bridges: [],
  };
  const bound = context({ targetVersionId: fixtureId(2) });
  const ending = {
    kind: 'solve_preparation',
    targetVersionId: fixtureId(2),
    preparedPrompt: null,
    knownResult: { source, reformulation, explanation: 'Synthetic explanation.' },
  };
  const owed = reply(
    'solve_preparation',
    ending,
    context({ targetVersionId: fixtureId(2), requirePreparedPrompt: true })
  );
  assert.match(
    owed,
    /^rejected\npreparedPrompt: preparation_known_result — preparedPrompt may be null only with a knownResult/
  );
  assert.match(
    reply('solve_preparation', { ...ending, knownResult: null }, bound),
    /\n {2}preparedPrompt: is null without a knownResult; write the prompt\./
  );
  assert.match(
    reply(
      'solve_preparation',
      { ...ending, knownResult: { ...ending.knownResult, source: { ...source, role: 'related' } } },
      bound
    ),
    /\n {2}knownResult\.source\.role: must be prior_art\./
  );

  const screen = launchOutput('novelty');
  screen.targetVersionId = fixtureId(2);
  screen.verdict = 'prior_resolution_found';
  screen.retrieval.sources.push({
    ...source,
    retrievedAt: screen.retrieval.checkedAt,
    finding: 'Synthetic.',
    matchesExactStatement: false,
  });
  const lead = {
    id: 'known',
    source,
    access: 'full_text',
    disposition: 'known_result',
    comparison: 'Restated.',
    reformulation,
  };
  screen.retrieval.materialLeads = [lead, { ...lead, id: 'another' }];
  assert.match(
    reply('novelty', screen, bound),
    /\n {2}retrieval\.materialLeads\.1\.disposition: is a second known_result lead; keep only the one that settles the target most directly\./
  );
  screen.retrieval.materialLeads = [{ ...lead, reformulation: null }];
  assert.match(
    reply('novelty', screen, bound),
    /\n {2}retrieval\.materialLeads\.0\.reformulation: is missing; a known_result lead states how its result settles the target\./
  );
});

// #179 W8n (live, 2026-12-17): the refusals a Codex resolver (gpt-6-luna, code mode) got, by path and rule, across six
// executions. Each said only "the value has the wrong type here", and none was corrected.
const recordedCodexRefusals = [
  { path: 'candidate.documentedStatus.statement', rule: 'invalid_type' },
  { path: 'candidate.documentedStatus', rule: 'invalid_type' },
  { path: 'candidate.documentedStatus.asOf', rule: 'invalid_type' },
  { path: 'candidate.title', rule: 'invalid_type' },
  { path: 'kind', rule: 'invalid_value' },
];

test('#179 W8n: a type, value or form refusal says what the grammar expects there, and an unknown key the keys allowed', () => {
  const { schema } = modelGrammar('target_resolution', 'openai', 'subscription');
  const lines = explainedReply(recordedCodexRefusals, null, undefined, schema).split('\n');
  assert.equal(lines[0], 'rejected');
  assert.equal(lines.length, recordedCodexRefusals.length + 1);
  assert.equal(
    lines[1],
    'candidate.documentedStatus.statement: invalid_type — the value is missing or has the wrong type here. Expected: string'
  );
  assert.match(
    lines[2]!,
    /^candidate\.documentedStatus: invalid_type — .* Expected: \{ status: string; statement: string; sources: /
  );
  assert.equal(
    lines[3],
    'candidate.documentedStatus.asOf: invalid_type — the value is missing or has the wrong type here. Expected: { precision: "day" | "month" | "year" | "unknown"; value: string | null }'
  );
  assert.match(lines[4]!, /^candidate\.title: invalid_type — .* Expected: string$/);
  assert.equal(
    lines[5],
    'kind: invalid_value — the value is not one of the allowed values here. Expected: "target_resolution"'
  );
  // An unknown key: the keys the object may have.
  assert.match(
    explainedReply([{ path: 'candidate.documentedStatus.asOf', rule: 'unrecognized_keys' }], null, undefined, schema),
    /^rejected\ncandidate\.documentedStatus\.asOf: unrecognized_keys — .* Allowed keys: precision, value\.$/
  );
  // The same refusal as the contract reports it for the value Codex sent: a date where the object belongs.
  const value = structuredClone(launchOutput('target_resolution')) as any;
  if (value.candidate?.documentedStatus) {
    value.candidate.documentedStatus.asOf = '2026-12-17';
    const issues = submissionIssues({ outputRole: 'target_resolution', context: context() }, value);
    assert.deepEqual(issues, [{ path: 'candidate.documentedStatus.asOf', rule: 'invalid_type' }]);
    assert.match(explainedReply(issues, value, undefined, schema), /Expected: \{ precision: "day" \| "month"/);
  }
  // Without the grammar, and for a rule about something else, nothing is added.
  assert.equal(
    explainedReply(recordedCodexRefusals.slice(0, 1), null),
    'rejected\ncandidate.documentedStatus.statement: invalid_type — the value is missing or has the wrong type here.'
  );
  assert.doesNotMatch(
    explainedReply([{ path: '(root)', rule: 'scout_menu_notes' }], null, undefined, schema),
    /Expected|Allowed keys/
  );
});

test('#179 W8n: a refusal inside a union is told the form its submitted value chose', () => {
  const { schema } = modelGrammar('target_resolution', 'openai', 'subscription');
  // Every form's keys without the value; the open problem's own with it (no other form's sourceVersion).
  const all = keysAt(schema, 'candidate')!;
  const open = keysAt(schema, 'candidate', { candidate: { workType: 'open_problem', sourceVersion: 1 } })!;
  assert(all.includes('sourceVersion') && all.includes('standingRecord'));
  assert(!open.includes('sourceVersion') && !open.includes('standingRecord') && open.includes('questionLocator'));
  assert.match(
    explainedReply(
      [{ path: 'candidate', rule: 'unrecognized_keys' }],
      { candidate: { workType: 'open_problem', sourceVersion: 1 } },
      undefined,
      schema
    ),
    /Allowed keys: (?!.*sourceVersion).*questionLocator/
  );
  // A refuted claim's status is its own form's.
  const refute = { candidate: { workType: 'refute_claim', documentedStatus: { status: 'open' } } };
  assert.equal(shapeAt(schema, 'candidate.documentedStatus.status', 600, refute), '"asserted"');
  assert.match(
    explainedReply([{ path: 'candidate.documentedStatus.status', rule: 'invalid_value' }], refute, undefined, schema),
    /Expected: "asserted"$/
  );
  // Without a value, or with a discriminator no form has, every form is said.
  assert.match(shapeAt(schema, 'candidate.documentedStatus.status')!, /^string \| "asserted"/);
  assert.equal(
    shapeAt(schema, 'candidate.documentedStatus.status', 600, { candidate: { workType: 'nothing' } }),
    shapeAt(schema, 'candidate.documentedStatus.status')
  );
});

test('#179 W8n: a reply with shapes and many element lines stays within 16 KiB', () => {
  // A panel reviewer's reproduction: shapes and custom-rule elements together passed the limit (16,417 bytes).
  const { schema } = modelGrammar('target_resolution', 'openai', 'subscription');
  const value = structuredClone(launchOutput('target_resolution')) as any;
  value.retrieval.sources = Array.from({ length: 20 }, () => null);
  value.retrieval.materialLeads = Array.from({ length: 20 }, () => null);
  if (value.candidate) {
    value.candidate.topics = ['same', 'same', 'same'];
    value.candidate.sources = [];
    value.candidate.difficulty = 9;
  }
  const bound = context();
  const issues = submissionIssues({ outputRole: 'target_resolution', context: bound }, value);
  assert(issues.length > 10, String(issues.length));
  const text = explainedReply(issues, explainedValue('target_resolution', value), bound, schema);
  assert(Buffer.byteLength(text) <= 16 * 1024, String(Buffer.byteLength(text)));
});

test('#179 W8n: the lines fall back to the plain words, then to path and rule, when the shapes do not fit the reply', () => {
  const { schema } = modelGrammar('target_resolution', 'openai', 'subscription');
  // Enough refusals of the whole candidate that its shape on every line passes 16 KiB, though the words still fit.
  const many = Array.from({ length: 60 }, (_, index) => ({
    path: index % 2 ? 'candidate' : '(root)',
    rule: 'invalid_type',
  }));
  const text = explainedReply(many, null, undefined, schema);
  assert(Buffer.byteLength(text) <= 16 * 1024);
  assert.doesNotMatch(text, /Expected:/);
  assert.match(text, /^rejected\n\(root\): invalid_type — the value is missing or has the wrong type here\.\n/);
});

test('#179 W8n: a grammar’s shape follows every allowed form, marks optional keys and is cut at a boundary', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['a', 'list'],
    properties: {
      a: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      b: { type: 'integer' },
      list: {
        type: 'array',
        items: {
          anyOf: [
            {
              type: 'object',
              required: ['k'],
              properties: { k: { const: 'x' }, when: { type: 'string', format: 'date-time' } },
            },
            { type: 'object', required: ['k', 'n'], properties: { k: { const: 'y' }, n: { enum: [1, 2] } } },
          ],
        },
      },
      'odd key': { type: ['boolean', 'null'] },
    },
  };
  assert.equal(
    schemaShape(schema),
    '{ a: string | null; b?: integer; list: ({ k: "x"; when?: string (date-time) } | { k: "y"; n: 1 | 2 })[]; "odd key"?: boolean | null }'
  );
  assert.equal(shapeAt(schema, 'list.0.k'), '"x" | "y"');
  assert.equal(shapeAt(schema, 'list.3.n'), '1 | 2');
  assert.equal(shapeAt(schema, 'list.0.missing'), null);
  assert.deepEqual(keysAt(schema, 'list.0'), ['k', 'when', 'n']);
  assert.equal(keysAt(schema, 'a'), null);
  assert.equal(schemaShape(schema, 40), '{ a: string | null; b?: integer …');
  // The real resolver grammar fits a tool description: a few kilobytes, every candidate form spelled out.
  const resolution = schemaShape(modelGrammar('target_resolution', 'openai', 'subscription').schema);
  assert(resolution.length < 12_000, String(resolution.length));
  // No bare `unknown`: only the date precision's literal "unknown".
  assert.doesNotMatch(resolution, /(^|[^"])unknown([^"]|$)/);
});
