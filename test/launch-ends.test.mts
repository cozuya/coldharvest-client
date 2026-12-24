// #67 H02: an attempt that ends without a research result says why, and proposal dates read at their precision.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  endedWithoutResearch,
  endLine,
  endReason,
  nothingLeftToRank,
  openLeadAdvice,
  openLeadRows,
  openLeads,
  preparationKnownResult,
  publicPageRows,
  settledLine,
  goRestartLine,
  maxGoRestarts,
  solveRefusedLine,
} from '../src/launch/ends.ts';
import { LOCAL_DEVELOPMENT, releaseProfile } from '../src/profile.ts';
import { accountChangedLine } from '../src/launch/commands.ts';
import { instantLine, launchProposalLines } from '../src/launch/proposal.ts';
import { catalogResolution, launchOutput } from './helpers/launch-native.mts';

const end = (
  status: 'completed' | 'closed',
  closeReason: string | null,
  command: 'go' | 'run' | 'seed' | 'recritique' = 'run'
) => ({ command, status, closeReason }) as const;

test('a research result or a finished collection is complete; every other end says why', () => {
  assert.equal(endLine(end('completed', 'research_complete')), 'Attempt complete.');
  assert.equal(endLine(end('completed', 'collection_complete', 'seed')), 'Collection complete.');
  assert.equal(endLine(end('completed', 'research_complete', 'recritique')), 'Re-critique complete.');
  assert.equal(
    endLine(end('completed', 'not_solve_ready')),
    'Attempt ended without a research result: this target version is not ready for a solve: its catalog entry lacks a frozen exact statement, assumptions, resolution criteria, success standard or source locator.'
  );
  assert.match(endLine(end('completed', 'prior_resolution_found')), /already resolved\.$/);
  assert.match(endLine(end('completed', 'check_incomplete')), /check is incomplete .+no solve was started\.$/);
  // A screen that failed definitely ends with the failed task's settlement cause, in words.
  assert.equal(
    endLine(end('completed', 'provider_refusal')),
    "Attempt ended without a research result: its prior-resolution screen failed: the provider's safeguards refused it."
  );
  assert.equal(
    endLine(end('closed', 'attempt_closed')),
    'Attempt closed: you closed it; its evidence is kept and nothing was repeated.'
  );
  // An end this client does not know is said by its key, made safe for the terminal.
  assert.equal(endReason('future_reason'), 'it ended for the reason "future_reason"');
  assert.doesNotMatch(endReason('bad\u001b[31mreason'), /\u001b/);
  for (const [status, reason, ended] of [
    ['completed', 'research_complete', false],
    ['completed', 'collection_complete', false],
    ['completed', 'not_solve_ready', true],
    ['closed', 'attempt_closed', true],
  ] as const)
    assert.equal(endedWithoutResearch({ status, closeReason: reason }), ended, reason);
  assert.equal(endedWithoutResearch({ status: 'active', closeReason: null } as never), false);
});

test('#147: a run its incomplete check stopped names the leads left open, and what a person can do', () => {
  const lead = (
    url: string,
    access: 'full_text' | 'abstract_only' | 'unavailable',
    disposition = 'unresolved',
    title: string | null = 'A synthetic paper'
  ) => ({ source: { title, url }, access, disposition });
  type Screen = Parameters<typeof openLeads>[0];
  const values = (retrieval: Screen['retrieval'], verdict = 'check_incomplete') =>
    openLeadRows(openLeads({ verdict, retrieval })).map((row) =>
      typeof row === 'string' ? row : `${row.label}: ${row.value}`
    );
  const search = 'The papers citing it were not all followed.';
  // Only what is still open is named, with what the screen could open of it; an address is shown whole.
  const long = `https://example.org/${'a'.repeat(900)}`;
  assert.deepEqual(
    values({
      materialLeads: [
        lead('https://example.org/settled', 'full_text', 'does_not_resolve'),
        lead('https://example.org/walled', 'unavailable', 'blocked_everywhere'),
        lead(long, 'unavailable', 'unresolved', null),
        lead('https://example.org/abstract', 'abstract_only'),
        lead('https://example.org/read', 'full_text'),
      ],
      unresolvedLeads: [
        search,
        'Not opened: http://example.org/abstract.',
        'math.example.org/questions/12 answered with a certificate error.',
      ],
    }),
    [
      `Open lead: Untitled source — ${long} · could not be opened`,
      'Open lead: A synthetic paper — https://example.org/abstract · only its abstract could be read',
      'Open lead: A synthetic paper — https://example.org/read · read, but not settled',
      // A page named only in a note is still named; a note on the search, or on a lead already shown, is not.
      'Open lead: math.example.org/questions/12 answered with a certificate error.',
    ]
  );
  // A path in another case may be another page; a host in another case is not.
  assert.deepEqual(
    values({
      materialLeads: [lead('https://example.org/Paper', 'unavailable')],
      unresolvedLeads: ['See https://example.org/paper.', 'See HTTPS://EXAMPLE.ORG/Paper.'],
    }).slice(1),
    ['Open lead: See https://example.org/paper.']
  );
  // With no open paper the screen's notes are quoted, made safe for the terminal.
  assert.deepEqual(values({ materialLeads: [], unresolvedLeads: [search] }), [`Open lead: ${search}`]);
  assert.doesNotMatch(values({ materialLeads: [], unresolvedLeads: ['bad\u001b[31mnote'] })[0]!, /\u001b/);
  assert.deepEqual(values({ materialLeads: [], unresolvedLeads: [] }), []);
  // A screen that passed on its own terms: the source no provider could open is what stopped the run, where there is
  // one. A screen with another verdict names no open lead.
  const passed = {
    materialLeads: [
      lead('https://example.org/settled', 'full_text', 'does_not_resolve'),
      lead('https://example.org/walled', 'unavailable', 'blocked_everywhere'),
    ],
    unresolvedLeads: [],
  };
  assert.deepEqual(values(passed, 'check_passed'), [
    'Open lead: A synthetic paper — https://example.org/walled · could not be opened',
  ]);
  assert.deepEqual(values({ ...passed, materialLeads: passed.materialLeads.slice(0, 1) }, 'check_passed'), []);
  assert.deepEqual(values(passed, 'prior_resolution_found'), []);
  // A long list is counted past its first six.
  const many = Array.from({ length: 8 }, (_, i) => lead(`https://example.org/${i}`, 'unavailable'));
  assert.deepEqual(values({ materialLeads: many, unresolvedLeads: [] }).slice(5), [
    'Open lead: A synthetic paper — https://example.org/5 · could not be opened',
    '2 more open leads not shown.',
  ]);

  const stopped = end('completed', 'check_incomplete');
  assert.equal(
    endLine({ ...stopped, openLeads: 1 }),
    'Attempt ended without a research result: its prior-resolution check left a lead open, so no solve was started.'
  );
  assert.match(endLine({ ...stopped, openLeads: 2 }), /check left 2 leads open, so no solve was started\.$/);
  // Leads that could not be read leave the general reason, and no other end speaks of them.
  assert.equal(endLine({ ...stopped, openLeads: 0 }), endLine(stopped));
  assert.equal(
    endLine({ ...end('completed', 'not_solve_ready'), openLeads: 2 }),
    endLine(end('completed', 'not_solve_ready'))
  );
  assert.equal(
    openLeadAdvice(1, 'ch run CH-7'),
    'You can read it yourself to see whether the problem is already settled. Run ch run CH-7 for a new check.'
  );
  assert.equal(openLeadAdvice(2, null), 'You can read them yourself to see whether the problem is already settled.');
});

test('#193: a refused solve names the model and the target; Opus 5.6 on cryptanalysis names the fields', () => {
  assert.equal(
    solveRefusedLine('claude-opus-5-6', 'cryptanalysis', 54),
    "Opus 5.6's safety check refused CH-54: it currently declines some research in number theory, complexity theory, cryptography and quantum algorithms."
  );
  // Any other category, or none, falls back to the model's name alone.
  assert.equal(solveRefusedLine('claude-opus-5-6', 'other_label', 54), "Opus 5.6's safety check refused CH-54.");
  assert.equal(solveRefusedLine('claude-opus-5-6', null, null), "Opus 5.6's safety check refused this problem.");
  // Another model's refusal is said with the name the site uses for it, never the Opus 5.6 fields.
  assert.equal(solveRefusedLine('claude-mythos-5-2', 'cryptanalysis', 54), "Fable 5.2's safety check refused CH-54.");
});

test('#157: a GO with nothing left in the seed inventory says so plainly, with the step that helps', () => {
  assert.equal(
    endLine(end('completed', 'inventory_exhausted', 'go'), 'npx coldharvest'),
    'Nothing left to research: no eligible open problem in your fields is left in the seed inventory for this attempt. Widen your fields with `npx coldharvest setup`, then run `npx coldharvest go` again.'
  );
  // A work type without inventory is not helped by other fields: it names the work type to choose.
  assert.match(
    endLine(end('completed', 'inventory_work_types', 'go'), 'ch'),
    /selected work type has no seed inventory\. Choose open problems with `ch setup` \(or `ch go --work-type open_problem`\)/
  );
  // An unreadable inventory is a failure to read, not an empty one.
  assert.match(
    endLine(end('completed', 'inventory_unreadable', 'go')),
    /^Attempt ended without a research result: .+could not be read\./
  );
  assert.ok(nothingLeftToRank(end('completed', 'inventory_exhausted', 'go')));
  assert.ok(nothingLeftToRank(end('completed', 'inventory_work_types', 'go')));
  assert.ok(!nothingLeftToRank(end('completed', 'inventory_unreadable', 'go')));
  assert.ok(!nothingLeftToRank(end('completed', 'research_complete', 'go')));
  assert.ok(!nothingLeftToRank(end('closed', 'inventory_exhausted', 'go')));
});

test('C3: an empty menu after the scout failed says the scout failed, not that the fields are used up', () => {
  type Header = { role: 'scout' | 'quick_screen'; state: 'returned' | 'failed' | 'unknown' | 'closed' | 'dispatched' };
  const after = (...tasks: Header[]) => ({ ...end('completed', 'inventory_exhausted', 'go'), tasks });
  // The rehearsal: two cycles whose scouts both stopped at the output contract, then an empty menu.
  const failed = after({ role: 'scout', state: 'failed' }, { role: 'scout', state: 'failed' });
  assert.equal(
    endLine(failed, 'ch'),
    'Attempt ended without a research result: the menu scout failed, and no eligible problem was left to offer this attempt. Run `ch go` again to start a new attempt.'
  );
  assert.doesNotMatch(endLine(failed, 'ch'), /Widen your fields/);
  // A failure, so the end card warns instead of informing.
  assert.ok(!nothingLeftToRank(failed));
  for (const state of ['unknown', 'closed'] as const)
    assert.match(endLine(after({ role: 'scout', state: 'returned' }, { role: 'scout', state })), /scout failed/);
  // The last scout decides: one that answered after an earlier failure leaves the inventory end as it is.
  for (const workflow of [
    after(
      { role: 'scout', state: 'failed' },
      { role: 'scout', state: 'returned' },
      { role: 'quick_screen', state: 'failed' }
    ),
    after(),
    end('completed', 'inventory_exhausted', 'go'),
  ]) {
    assert.match(endLine(workflow, 'ch'), /^Nothing left to research: .+Widen your fields with `ch setup`/);
    assert.ok(nothingLeftToRank(workflow));
  }
  // Only the inventory end is reread: another end after a failed scout keeps its own words.
  assert.match(
    endLine({ ...end('completed', 'inventory_work_types', 'go'), tasks: [{ role: 'scout', state: 'failed' }] }, 'ch'),
    /selected work type has no seed inventory/
  );
});

test('#179: a one-off selection whose scout failed or whose inventory could not be read is named again', () => {
  const failed = {
    ...end('completed', 'inventory_exhausted', 'go'),
    tasks: [{ role: 'scout', state: 'failed' }] as const,
  };
  const again = 'ch go --field math --subfield math.CO --provider openai';
  assert.equal(
    endLine(failed, 'ch', true, again),
    'Attempt ended without a research result: the menu scout failed, and no eligible problem was left to offer this attempt. Run `ch go --field math --subfield math.CO --provider openai` again to start a new attempt.'
  );
  assert.equal(
    endLine(end('completed', 'inventory_unreadable', 'go'), 'ch', true, again),
    'Attempt ended without a research result: the seed inventory for the selected fields could not be read. Try `ch go --field math --subfield math.CO --provider openai` again later.'
  );
  // A selection that cannot be spelled out is told to repeat it; a bare `go` would scout the saved fields.
  assert.match(endLine(failed, 'ch', true), /Run `ch go` with the same selection again to start a new attempt\.$/);
  assert.match(
    endLine(end('completed', 'inventory_unreadable', 'go'), 'ch', true),
    /Try `ch go` with the same selection again later\.$/
  );
  // A `go` given only a work type or providers is named again with them too.
  assert.match(
    endLine(failed, 'ch', false, 'ch go --work-type open_problem --provider openai'),
    /Run `ch go --work-type open_problem --provider openai` again to start a new attempt\.$/
  );
  assert.equal(
    endLine(end('completed', 'inventory_unreadable', 'go'), 'ch', false, 'ch go --provider openai'),
    'Attempt ended without a research result: the seed inventory for your fields could not be read. Try `ch go --provider openai` again later.'
  );
  // Without any options the words are as before.
  assert.match(endLine(failed, 'ch', false), /Run `ch go` again to start a new attempt\.$/);
  assert.match(endLine(end('completed', 'inventory_unreadable', 'go'), 'ch'), /Try `ch go` again later\.$/);
});

test('C4: a release end card links the target’s public page without promising a delay', () => {
  assert.deepEqual(publicPageRows(releaseProfile('https://coldharvest.example'), 137), [
    { label: 'Public page', value: 'https://coldharvest.example/catalog/137', exact: true },
  ]);
  // A development build has no website origin; an attempt without a target has no page.
  assert.deepEqual(publicPageRows(LOCAL_DEVELOPMENT, 137), []);
  assert.deepEqual(publicPageRows(releaseProfile('https://coldharvest.example'), null), []);
});

test('proposal dates read at the precision recorded, and a stated date is not repeated', () => {
  const output = launchOutput('target_resolution');
  output.candidate.documentedStatus.status = 'Open: no closed form found as of 2026-11-17';
  output.candidate.documentedStatus.asOf = { precision: 'day', value: '2026-11-17' };
  output.candidate.firstPosed = { precision: 'year', value: '2016' };
  output.retrieval.checkedAt = '2026-11-17T12:00:00.000Z';
  output.retrieval.sources[0].retrievedAt = '2026-11-17T08:15:30.250Z';
  const text = launchProposalLines(output as Parameters<typeof launchProposalLines>[0])
    .map((line) => line.text)
    .join('\n');
  assert.match(text, /^Documented status: Open: no closed form found as of 2026-11-17$/m);
  assert.doesNotMatch(text, /\(day\)|\(year\)/);
  assert.match(text, /First posed: 2016\./);
  assert.match(
    text,
    /^Resolver's search, checked 2026-11-17 \(recorded as 12:00 UTC, a placeholder, not a time of day\)$/m
  );
  assert.match(text, /^Retrieved 2026-11-17T08:15:30\.250Z; matches the exact statement: yes$/m);
  // A status that does not state its date gets it once.
  output.candidate.documentedStatus.status = 'Open';
  assert.match(
    launchProposalLines(output as Parameters<typeof launchProposalLines>[0])
      .map((line) => line.text)
      .join('\n'),
    /^Documented status: Open, as of 2026-11-17$/m
  );
  assert.equal(
    instantLine('2026-11-17T00:00:00.000Z'),
    '2026-11-17 (recorded as 00:00 UTC, a placeholder, not a time of day)'
  );
  assert.equal(instantLine('2026-11-17T12:00:00.001Z'), '2026-11-17T12:00:00.001Z');
  // Only an exact "as of" statement of the same value stands for the field: a year inside a number, a date of
  // something else, or a finer date that starts with the value keeps the as-of date shown.
  const shown = (status: string, asOf: { precision: 'day' | 'month' | 'year'; value: string }) => {
    output.candidate.documentedStatus.status = status;
    output.candidate.documentedStatus.asOf = asOf;
    return launchProposalLines(output as Parameters<typeof launchProposalLines>[0])
      .map((line) => line.text)
      .find((line) => line.startsWith('Documented status:'));
  };
  const year = { precision: 'year', value: '2016' } as const;
  assert.equal(shown('Open (OEIS A201634)', year), 'Documented status: Open (OEIS A201634), as of 2016');
  assert.equal(shown('Open since 2016', year), 'Documented status: Open since 2016, as of 2016');
  assert.equal(shown('Open as of 2016-05', year), 'Documented status: Open as of 2016-05, as of 2016');
  assert.equal(shown('Open, AS OF 2016.', year), 'Documented status: Open, AS OF 2016.');
  assert.equal(
    shown('Open; not as of 2026-11-170', { precision: 'day', value: '2026-11-17' }),
    'Documented status: Open; not as of 2026-11-170, as of 2026-11-17'
  );
});

test('a proposal that completes a catalog entry not ready for a solve says confirming adds its next version (#67 H08)', () => {
  const { card, output } = catalogResolution();
  const first = (cards: readonly (typeof card)[]) =>
    launchProposalLines(output as Parameters<typeof launchProposalLines>[0], cards)[1]!.text;
  assert.match(first([card]), /^Proposed existing catalog target: /);
  // The candidate's own title is shown beside the entry's, since Yes binds it.
  const retitled = { ...output, candidate: { ...output.candidate, title: 'A completed synthetic title' } };
  assert.match(
    launchProposalLines(retitled as Parameters<typeof launchProposalLines>[0], [{ ...card, solveReady: false }])[1]!
      .text,
    /^Proposed completion of catalog target CH-11 \(catalog title: .+\): A completed synthetic title\. Confirming adds what follows as its next version, ready for a solve\./
  );
  // Without the offered catalog (it could not be read), the choice is shown as before.
  assert.match(first([]), /^Proposed existing catalog target: /);
});

test('a proposal shows each stated source identifier and each related target before Yes binds them (#67 H05)', () => {
  const output = launchOutput('target_resolution');
  output.candidate.sources[0].sourceId = '10.2478/puma-2015-0016';
  output.retrieval.sources[0].sourceId = 'arXiv:2401.10027';
  output.candidate.relatedTargets = [
    { targetNo: 24, relation: 'possible_duplicate', distinction: null },
    { targetNo: 25, relation: 'distinct', distinction: 'Synthetic: another temperature range.' },
  ];
  const text = launchProposalLines(output as Parameters<typeof launchProposalLines>[0])
    .map((line) => line.text)
    .join('\n');
  assert.match(text, /^Source \(original\): .*; identifier 10\.2478\/puma-2015-0016$/m);
  assert.match(text, /^Retrieved source \(original\): .*; identifier arXiv:2401\.10027$/m);
  assert.match(text, /^Possible duplicate of catalog target CH-24$/m);
  assert.match(text, /Distinct from catalog target CH-25[\s\S]*Synthetic: another temperature range\./);
});

test('a related target distinction is shown as written, line breaks included (#67 H06)', () => {
  const output = launchOutput('target_resolution');
  output.candidate.relatedTargets = [
    { targetNo: 25, relation: 'distinct', distinction: 'Synthetic distinction:\n  first line\n  second line' },
  ];
  const lines = launchProposalLines(output as Parameters<typeof launchProposalLines>[0]).map((line) => line.text);
  const at = lines.findIndex((line) => line.startsWith('Distinct from catalog target CH-25'));
  assert.ok(at >= 0, lines.join('\n'));
  assert.ok(lines.slice(at).join('\n').includes('  first line\n  second line'), lines.slice(at, at + 4).join('\n'));
});

test('#189: a one-off selection with nothing eligible says so, without the advice to widen the settings', () => {
  const line = endLine(end('completed', 'inventory_exhausted', 'go'), 'ch', true);
  assert.match(
    line,
    /^Nothing eligible matches your selection: .+Nothing else was searched\. Run `ch go` with a wider selection\.$/
  );
  assert.doesNotMatch(line, /setup/);
  // A failed scout is still said as the failure, and other ends are unchanged.
  assert.match(
    endLine(end('completed', 'inventory_work_types', 'go'), 'ch', true),
    /selected work type has no seed inventory/
  );
});

test('a long filter selection survives the card renderer in full', async () => {
  const { scoutingRow } = await import('../src/launch/commands.ts');
  const { renderCard } = await import('../src/ui/card.ts');
  const subfields = Array.from({ length: 100 }, (_, i) => 'mathematics.combinatorics_' + i);
  const rows = [scoutingRow('This run', { subfields }, false), scoutingRow('Default', { fields: subfields }, false)];
  const card = { title: 'Filters', compact: true, tone: 'info' as const, rows };
  for (const columns of [null, 60]) {
    const rendered = renderCard(card, columns)
      .join('\n')
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
      .replace(/\n│  /gu, '');
    assert.equal(rendered.split('Combinatorics 99').length, 3);
    assert.doesNotMatch(rendered, /…/);
  }
});

test('#189: the selection line names subfields and the fields that count whole', async () => {
  const { scoutingLine } = await import('../src/launch/commands.ts');
  assert.equal(
    scoutingLine({
      workTypes: ['open_problem'],
      fields: ['physics', 'mathematics'],
      subfields: ['mathematics.combinatorics'],
    }),
    'Open problem · Mathematics › Combinatorics, All of Physics'
  );
  assert.equal(
    scoutingLine({ workTypes: ['open_problem'], fields: ['physics', 'mathematics'] }),
    'Open problem · Physics, Mathematics'
  );
});

// go-v2.64 (run 50): a GO whose preparation found the target settled says what settles it, and that nothing was solved.
test('go-v2.64: a known result that ended the run is said with its source, and nothing was solved', () => {
  const known = {
    title: 'A synthetic known theorem',
    url: 'https://example.org/synthetic/known-theorem',
    locator: 'Theorem 2',
  };
  assert.equal(
    settledLine(50, known, 'ch'),
    'CH-50 is already settled: A synthetic known theorem, Theorem 2. Nothing was solved; run `ch go` again for another pick.'
  );
  // A GO with options of its own is named with them, and a one-off selection is kept, as `endLine` names them.
  assert.match(
    settledLine(50, known, 'ch', false, 'ch go --provider claude'),
    /run `ch go --provider claude` again for/
  );
  assert.match(settledLine(50, known, 'ch', true), /run `ch go` with the same selection again for/);
  // An untitled source is named by its address; an unnumbered target is "this target".
  assert.equal(
    settledLine(null, { ...known, title: null }),
    'This target is already settled: https://example.org/synthetic/known-theorem, Theorem 2. Nothing was solved; run `coldharvest go` again for another pick.'
  );
  // Terminal control text in a source never reaches the screen.
  assert.doesNotMatch(settledLine(50, { ...known, title: 'Title\u001b[31m red' }), /\u001b/);
  // 0.1.25: a GO the same command follows with another names no command to type, and one line says it moves on.
  assert.equal(
    settledLine(50, known, 'ch', false, 'ch go --provider claude', true),
    'CH-50 is already settled: A synthetic known theorem, Theorem 2. Nothing was solved.'
  );
  assert.equal(goRestartLine(50), 'CH-50 is already settled (known result). Looking for another problem…');
  assert.equal(goRestartLine(null), 'This problem is already settled (known result). Looking for another problem…');
  assert.equal(maxGoRestarts, 2);
  // A GO the command would start on its own is started only as the account the settled one ran as.
  assert.equal(accountChangedLine({ accountId: 'a' }, 'a', '`ch go`', 'ch'), null);
  assert.equal(
    accountChangedLine({ accountId: 'b' }, 'a', '`ch go --provider claude`', 'ch'),
    'Another account is now signed in on this machine, so no other problem was looked for. Run `ch go --provider claude` to look for one as that account.'
  );
  assert.equal(
    accountChangedLine(null, 'a', '`ch go`', 'ch'),
    'This machine was signed out while the command ran, so no other problem was looked for. Run ch login, then `ch go` to look for one.'
  );
  assert.match(
    endLine(end('completed', 'known_result', 'go')),
    /found a known result that already settles it, so nothing was solved/
  );
  assert.match(endReason('known_result_unconfirmed'), /no independent screen remained to confirm it/);
  // Read from a delivered preparation output; anything else has none.
  const output = {
    kind: 'solve_preparation',
    targetVersionId: '00000000-0000-4000-8000-000000000002',
    preparedPrompt: null,
    knownResult: {
      source: { url: known.url, title: known.title, locator: null, role: 'prior_art', sourceId: null },
      reformulation: {
        knownStatement: 'Synthetic.',
        locator: 'Theorem 2',
        direction: 'equivalent',
        translation: ['Synthetic step.'],
        bridges: [],
      },
      explanation: 'Synthetic.',
    },
  };
  assert.deepEqual(preparationKnownResult(output), known);
  assert.equal(preparationKnownResult({ ...output, knownResult: null }), undefined);
  assert.equal(preparationKnownResult({ ...output, kind: 'novelty' }), undefined);
});
