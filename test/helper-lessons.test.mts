// go-v2.66 (the helper A/B test, owner 2026-12-19): a solve given subfield helpers may report the lessons it used and
// rejected. The report is bound to the helpers the solve was given, and to each note's lines.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { helperRefreshInterval } from '@coldharvest/contracts/go-v2';
import { fixtureId, outputFixtures } from '@coldharvest/contracts/go-v2/fixtures';
import { outputContext } from '../src/launch/engine.ts';
import { modelGrammar, outputIssues } from '../src/launch/output.ts';
import { checkWords } from '../src/launch/rejections.ts';
import { launchInstructions, launchProfile, launchTask } from './helpers/launch-native.mts';

const headline = 'Proved the bound for every n at least 2.';
const helpers = [
  {
    id: fixtureId(61),
    subfieldKey: 'mathematics.combinatorics',
    version: 2,
    text: 'Check compactness first.\nTry small cases.\nAvoid parity arguments.',
  },
];
const report = (helperId: string, used: number[], rejected: number[] = []) => [
  { helperId, used, rejected: rejected.map((lesson) => ({ lesson, reason: 'Not this problem.' })) },
];

test('go-v2.66: a solve is bound to its helpers’ note lines; a report outside them is named while it can be fixed', () => {
  const profile = launchProfile('solve', 'openai');
  const context = (contractRevision: 'go-v2.65' | 'go-v2.66', subfieldHelpers?: unknown) =>
    outputContext(launchTask(profile), launchInstructions(profile, subfieldHelpers ? { subfieldHelpers } : {}), {
      selectedFieldKeys: [],
      contractRevision,
    });
  assert.deepEqual(context('go-v2.66', helpers).helperNoteLines, { [fixtureId(61)]: 3 });
  assert.deepEqual(context('go-v2.66').helperNoteLines, {});
  // An older plan's solve, and any other role, is bound as before.
  assert.equal('helperNoteLines' in context('go-v2.65', helpers), false);
  const critique = launchProfile('critique', 'openai');
  assert.equal(
    'helperNoteLines' in
      outputContext(launchTask(critique), launchInstructions(critique), {
        selectedFieldKeys: [],
        contractRevision: 'go-v2.66',
      }),
    false
  );

  const bound = context('go-v2.66', helpers);
  const solve = { ...structuredClone(outputFixtures().solve), snapshotId: null, headline } as Record<string, unknown>;
  const inline = (helperLessons: unknown, at = bound) => outputIssues('inline_solve', { ...solve, helperLessons }, at);
  assert.deepEqual(inline(report(fixtureId(61), [1, 3], [2])), []);
  assert.deepEqual(inline(null), []);
  assert.deepEqual(inline([]), []);
  const named = [{ path: 'helperLessons.0', rule: 'helper_lessons' }];
  // A line beyond the note, a helper the solve was not given, and any report from a solve given none.
  assert.deepEqual(inline(report(fixtureId(61), [4])), named);
  assert.deepEqual(inline(report(fixtureId(61), [1], [4])), named);
  assert.deepEqual(inline(report(fixtureId(62), [1])), named);
  assert.deepEqual(inline(report(fixtureId(61), [1]), context('go-v2.66')), named);
  // An older plan's solve was never asked for a report, and the service refuses one.
  assert.deepEqual(inline(report(fixtureId(61), [1]), context('go-v2.65', helpers)), [
    { path: 'helperLessons', rule: 'helper_lessons' },
  ]);
  assert.deepEqual(inline(null, context('go-v2.65', helpers)), []);

  const compact = structuredClone(outputFixtures().compact_solve) as { result: Record<string, unknown> };
  const result = (helperLessons: unknown) => ({ ...compact, result: { ...compact.result, headline, helperLessons } });
  assert.deepEqual(outputIssues('compact_solve', result(report(fixtureId(61), [2])), bound), []);
  assert.deepEqual(outputIssues('compact_solve', result(report(fixtureId(61), [2], [9])), bound), [
    { path: 'result.helperLessons.0', rule: 'helper_lessons' },
  ]);
  // The rule is said to the model in plain words.
  assert.match(checkWords.helper_lessons, /only the subfield helpers this solve was given/);
  assert.match(checkWords.helper_lessons_unique, /used or rejected, not both/);
});

test('go-v2.66: an inline solve’s grammar asks for the optional lesson report; an older plan’s does not', () => {
  const properties = (revision: 'go-v2.65' | 'go-v2.66') =>
    Object.keys(
      (modelGrammar('inline_solve', 'openai', 'subscription', revision).schema as { properties: object }).properties
    );
  assert.ok(properties('go-v2.66').includes('helperLessons'));
  assert.ok(properties('go-v2.66').includes('headline'));
  assert.ok(!properties('go-v2.65').includes('helperLessons'));
  // A helper is due for a refresh after this many eligible public runs beyond its last version (no response says it).
  assert.equal(helperRefreshInterval, 10);
});
