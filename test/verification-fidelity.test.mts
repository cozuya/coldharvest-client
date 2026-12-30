import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { verificationCheckApproves } from '@coldharvest/contracts/go-v2';

import {
  fidelityLine,
  fidelityTitle,
  passedFidelity,
  recordedBlindCause,
  refusedPremises,
  rereviewConfirms,
  rereviewMayConfirm,
  secondCheckMissing,
  unreadCitations,
  verificationFidelityLabel,
  statementFidelity,
  verificationStatementReusable,
} from '../src/launch/verification-fidelity.ts';
import { missingBackTranslationEvidence } from '../src/launch/verification-delivery.ts';
import { judgeDisagreed } from '../src/launch/novelty-index.ts';
import { scopeConfirmed, verificationOutcome, verificationScopeDetails } from '../src/launch/verify-output.ts';

const typeSha256 = 'a'.repeat(64);
const citation = {
  binders: [1],
  paper: 'Ghebleh, Bruhat order on A(n,2)',
  theorem: 'Theorem 3.2',
  edition: 'arXiv:2401.15431v1',
  url: 'https://arxiv.org/abs/2401.15431v1',
  statement: 'The published statement.',
};
const scope = { checked: 'The core claim under the cited theorem.', omissions: [], hypotheses: [citation] };
const statement = (scoped: boolean) => ({ typeSha256, ...(scoped && { scope }) }) as never;
const item = (verdict: 'ok' | 'issue') => ({ verdict, reason: 'Compared.' });
const checklist = (clean: boolean) => ({
  quantifiers: item('ok'),
  domainsAndTypes: item('ok'),
  hypotheses: item(clean ? 'ok' : 'issue'),
  boundsAndConstants: item('ok'),
  edgeCases: item('ok'),
  junkValues: item('ok'),
});
const review = (fields: {
  verdict: string | null;
  target: string | null;
  clean?: boolean;
  follows?: boolean | undefined;
  scoped?: 'faithful' | 'unmatched';
}) =>
  ({
    typeSha256,
    verdict: fields.verdict,
    note: fields.verdict && 'A note.',
    targetVerdict: fields.target,
    targetNote: fields.target && 'The target note.',
    checklist: fields.target && checklist(fields.clean ?? true),
    ...(fields.target === 'stronger' &&
      fields.follows !== undefined && {
        catalogClaim: { follows: fields.follows, note: 'Instantiate n = 4.' },
      }),
    ...(fields.scoped && {
      scopeReview: { scope, assessments: [{ verdict: fields.scoped, reason: 'Compared with the source.' }] },
    }),
  }) as never;
const judged = (verdict: string | null, translated = true) =>
  ({
    typeSha256,
    translation: { statement: translated ? 'A translation.' : null },
    judge: verdict ? { verdict, reason: 'Judged.' } : null,
  }) as never;

test('terminal results separate local proof checking from the model’s judgment of scope', () => {
  for (const label of ['matches', 'stronger', 'weaker', 'disputed', 'different'] as const) {
    const checked = label === 'matches' || label === 'stronger';
    const result = verificationOutcome({
      status: 'passed',
      statement: statement(true),
      review: review({ verdict: 'matches', target: 'faithful' }),
      backTranslation: judged('faithful'),
      fidelity: { label, unread: [], redraft: null },
    });
    // It rests on a cited theorem, so no label makes it read as a full proof.
    assert.equal(result.tone, 'warning');
    assert.match(result.title, checked ? /^Lean-checked under cited hypotheses$/ : /Weaker|Different|disputed/);
    assert.deepEqual(result.rows[0], { label: 'Proof', value: 'Passed local Lean check' });
    const lines = result.rows.map((row) => (typeof row === 'string' ? row : row.label + ' ' + row.value)).join('\n');
    assert.match(lines, /Statement Model review · /);
    assert.match(lines, checked ? /Checked conclusion/ : /Proposed conclusion/);
    assert.match(lines, checked ? /Assuming The published statement/ : /Proposed hypothesis The published statement/);
    if (!checked) assert.doesNotMatch(lines, /Checked conclusion|Assuming /);
  }
  const whole = verificationOutcome({
    status: 'passed',
    statement: statement(false),
    review: review({ verdict: 'matches', target: 'faithful' }),
    backTranslation: judged('faithful'),
    fidelity: { label: 'matches', unread: [], redraft: null },
  });
  assert.deepEqual([whole.tone, whole.title], ['success', 'Lean checked the proof locally']);
  // A scope that only leaves something out: both checks found it weaker than the problem, so it never reads as a full match.
  const left = { checked: 'The core.', omissions: [{ kind: 'independence', claim: 'The rest.' }], hypotheses: [] };
  const core = { typeSha256, scope: left } as never;
  const coreReview = {
    ...(review({ verdict: 'matches_scoped', target: 'weaker' }) as object),
    scopeReview: { scope: left, assessments: [] },
  } as never;
  assert.equal(verificationFidelityLabel(core, coreReview, judged('weaker'), []), 'matches');
  const partial = verificationOutcome({
    status: 'passed',
    statement: core,
    review: coreReview,
    backTranslation: judged('weaker'),
    fidelity: { label: 'matches', unread: [], redraft: null },
  });
  assert.deepEqual([partial.tone, partial.title], ['warning', 'Lean-checked (core claim)']);
  assert.ok(
    partial.rows.some(
      (row) =>
        typeof row !== 'string' &&
        row.value === 'Model review · weaker than asked: it proves only the core claim, which the review confirmed'
    )
  );
  assert.equal(fidelityTitle('matches', null, core), 'Lean-checked · weaker than asked (core claim)');
  const failed = verificationOutcome({
    status: 'failed',
    statement: statement(true),
    review: null,
    backTranslation: null,
  });
  assert.equal(failed.tone, 'stop');
  assert.equal(failed.title, 'Lean verification failed');
  assert.deepEqual(failed.rows, verificationScopeDetails(scope as never, false));
  // A declined re-review ran no Lean: its card says what it did not confirm and that the earlier check stands.
  const earlier = 'a2b4c6d8-0000-4000-8000-000000000001';
  for (const [status, title] of [
    ['failed', 'The re-review did not confirm the statement'],
    ['incomplete', 'The re-review did not finish'],
  ] as const) {
    const declined = {
      status,
      statement: statement(false),
      review: review({ verdict: 'matches', target: 'faithful' }),
      backTranslation: judged('weaker'),
      rereviewedFrom: earlier,
      proofExecutions: [],
      checker: null,
    };
    const card = verificationOutcome(declined);
    assert.deepEqual([card.tone, card.title], ['warning', title]);
    assert.deepEqual(card.rows, [
      {
        label: 'Earlier check',
        value: 'Check ' + earlier + ' keeps its Lean pass and its record. This re-review did not run Lean.',
      },
    ]);
    // One that went on to a proof of its own (an earlier client's) is a Lean check like any other.
    assert.equal(
      verificationOutcome({ ...declined, proofExecutions: [{}] as never }).title,
      'Lean verification ' + status
    );
  }
});

test('go-v2.78: a re-review is confirmed exactly when its label counts, and its review goes on only where some judge could confirm it', () => {
  for (const scoped of [undefined, 'faithful', 'unmatched'] as const)
    for (const verdict of verdicts)
      for (const target of targets)
        for (const follows of [true, false])
          for (const clean of [true, false]) {
            const frozen = statement(!!scoped);
            const found = review({ verdict, target, follows, clean, ...(scoped && { scoped }) });
            const at = [scoped, verdict, target, follows, clean].join(' ');
            const confirming = targets.filter((judge) => {
              const label = verificationFidelityLabel(frozen, found, judged(judge), []);
              const counts = label === 'matches' || label === 'stronger';
              assert.equal(rereviewConfirms(frozen, found, judged(judge)), counts, at + ' ' + judge);
              return counts;
            });
            assert.equal(rereviewMayConfirm(frozen, found), confirming.length > 0, at);
            for (const missing of [judged(null), judged(null, false), null])
              assert.equal(rereviewConfirms(frozen, found, missing), false, at);
          }
});

const verdicts = ['matches', 'matches_scoped', 'weaker', 'stronger', 'differs'];
const targets = ['faithful', 'weaker', 'stronger', 'different'];

test('no check the old rule approves gets a worse label than matches or stronger', () => {
  let approved = 0;
  for (const scoped of [false, true])
    for (const verdict of verdicts)
      for (const target of targets)
        for (const clean of [true, false])
          for (const follows of [undefined, true, false])
            for (const assessment of [undefined, 'faithful', 'unmatched'] as const)
              for (const judge of [...targets, null]) {
                if (target !== 'stronger' && follows !== undefined) continue;
                const s = statement(scoped);
                const r = review({ verdict, target, clean, follows, ...(assessment && { scoped: assessment }) });
                const b = judged(judge);
                const label = verificationFidelityLabel(s, r, b, []);
                if (verificationCheckApproves(s, r, b)) {
                  approved++;
                  assert.ok(label === 'matches' || label === 'stronger', JSON.stringify({ verdict, target, judge }));
                  assert.equal(label, target === 'stronger' ? 'stronger' : 'matches');
                }
              }
  // Faithful, scoped weaker and stronger-with-follows approvals were all exercised.
  assert.ok(approved >= 3);
});

test('CH-220218: the reviewer found it stronger with the claim following, the judge faithful: stronger', () => {
  const r = review({ verdict: 'matches', target: 'stronger', follows: true });
  assert.equal(verificationFidelityLabel(statement(false), r, judged('faithful'), []), 'stronger');
  // The judge alone finding it stronger is stronger too; a claim that does not follow is disputed.
  const faithful = review({ verdict: 'matches', target: 'faithful' });
  assert.equal(verificationFidelityLabel(statement(false), faithful, judged('stronger'), []), 'stronger');
  const unfollowed = review({ verdict: 'matches', target: 'stronger', follows: false });
  assert.equal(verificationFidelityLabel(statement(false), unfollowed, judged('faithful'), []), 'disputed');
});

test('labels for the checks that no longer stop', () => {
  const s = statement(false);
  const faithful = review({ verdict: 'matches', target: 'faithful' });
  assert.equal(verificationFidelityLabel(s, faithful, judged('faithful'), []), 'matches');
  // A checklist issue, a claim the reviewer did not match, or a missing judge: disputed, never a stop.
  assert.equal(
    verificationFidelityLabel(
      s,
      review({ verdict: 'matches', target: 'faithful', clean: false }),
      judged('faithful'),
      []
    ),
    'disputed'
  );
  assert.equal(
    verificationFidelityLabel(s, review({ verdict: 'weaker', target: 'faithful' }), judged('faithful'), []),
    'disputed'
  );
  assert.equal(verificationFidelityLabel(s, faithful, judged(null), []), 'disputed');
  assert.equal(verificationFidelityLabel(s, faithful, judged('faithful', false), []), 'disputed');
  assert.equal(verificationFidelityLabel(s, faithful, null, []), 'disputed');
  assert.equal(
    verificationFidelityLabel(s, review({ verdict: null, target: null }), judged('faithful'), []),
    'disputed'
  );
  // Consensus weaker or different, and different against anything that does not support the statement.
  assert.equal(
    verificationFidelityLabel(s, review({ verdict: 'weaker', target: 'weaker' }), judged('weaker'), []),
    'weaker'
  );
  assert.equal(
    verificationFidelityLabel(s, review({ verdict: 'differs', target: 'different' }), judged('different'), []),
    'different'
  );
  assert.equal(
    verificationFidelityLabel(s, review({ verdict: 'differs', target: 'different' }), judged('weaker'), []),
    'different'
  );
  assert.equal(
    verificationFidelityLabel(s, review({ verdict: 'differs', target: 'different' }), judged('faithful'), []),
    'disputed'
  );
});

test('a confirmed citation keeps matches; an unread or unconfirmed one is weaker, by name', () => {
  const scoped = statement(true);
  const confirmed = review({ verdict: 'matches_scoped', target: 'weaker', scoped: 'faithful' });
  assert.equal(verificationFidelityLabel(scoped, confirmed, judged('weaker'), []), 'matches');
  const rests = fidelityLine('matches', confirmed, judged('weaker'), [], scoped);
  assert.equal(
    rests,
    'Lean-checked · weaker than asked: it rests on Theorem 3.2 (Ghebleh, Bruhat order on A(n,2)), which the review confirmed'
  );
  // Nowhere does it read as a full proof: neither the report's heading nor the card.
  const passed = {
    status: 'passed',
    statement: scoped,
    review: confirmed,
    backTranslation: judged('weaker'),
    fidelity: { label: 'matches', unread: [], redraft: null },
  } as never;
  assert.equal(passedFidelity(passed)?.title, 'Lean-checked · weaker than asked, under cited hypotheses');
  const card = verificationOutcome(passed);
  assert.deepEqual([card.tone, card.title], ['warning', 'Lean-checked under cited hypotheses']);
  assert.ok(!JSON.stringify([card, passedFidelity(passed)]).includes('as stated'));
  // A scoped statement whose review assessed no citation rests on unconfirmed ones.
  assert.equal(
    verificationFidelityLabel(scoped, review({ verdict: 'matches', target: 'faithful' }), judged('faithful'), []),
    'weaker'
  );
  const unconfirmed = review({ verdict: 'weaker', target: 'weaker', scoped: 'unmatched' });
  assert.equal(verificationFidelityLabel(scoped, unconfirmed, judged('faithful'), []), 'weaker');
  const unread = unreadCitations(scoped, [{ citationUrl: citation.url, source: null }]);
  assert.deepEqual(unread, [{ url: citation.url, theorem: 'Theorem 3.2' }]);
  assert.equal(verificationFidelityLabel(scoped, confirmed, judged('weaker'), unread), 'weaker');
  assert.equal(
    fidelityLine('weaker', confirmed, judged('weaker'), unread, scoped),
    'Lean-checked · weaker than asked: it rests on Theorem 3.2 at https://arxiv.org/abs/2401.15431v1, which the review could not read'
  );
  assert.deepEqual(unreadCitations(scoped, [{ citationUrl: citation.url, source: { url: citation.url } }]), []);
});

test('a supplied proof is refused for a premise that is the claim, cannot hold or says more than its source', () => {
  const of = (
    kind: string,
    verdicts: string[],
    reason = 'It is the conclusion.',
    listed = (items: (typeof citation)[]) => items
  ) => {
    const hypotheses = verdicts.map((_, i) => ({ ...citation, binders: [i + 1], paper: 'Paper ' + (i + 1) }));
    return refusedPremises(
      { ...(statement(true) as object), origin: { kind }, scope: { ...scope, hypotheses } } as never,
      {
        scopeReview: {
          scope: { ...scope, hypotheses: listed(hypotheses) },
          assessments: verdicts.map((verdict) => ({ verdict, reason })),
        },
      } as never
    );
  };
  assert.equal(
    of('supplied', ['faithful', 'restates_claim']),
    'The statement review refused a cited premise, so no proof was checked. Theorem 3.2 (Paper 2) is the claim itself: It is the conclusion.'
  );
  // An assessment is of the citation the review repeats beside it: listed in another order, it is still of that one; of
  // a citation the statement does not have, it refuses nothing.
  assert.match(
    of('supplied', ['faithful', 'vacuous'], 'It is false.', (items) => [...items].reverse())!,
    /Theorem 3\.2 \(Paper 1\) cannot hold: It is false\.$/u
  );
  for (const other of [{ theorem: 'Lemma 9' }, { url: citation.url + '2' }, { binders: [2] }])
    assert.equal(
      of('supplied', ['vacuous'], 'It is false.', (items) => items.map((item) => ({ ...item, ...other }))),
      null
    );
  assert.match(of('supplied', ['vacuous'])!, /cannot hold: /u);
  assert.match(of('supplied', ['overstrong'])!, /says more than its source: /u);
  // One the review could not match to its source goes on, labelled weaker; and a drafted statement is only labelled.
  assert.equal(of('supplied', ['faithful', 'unmatched']), null);
  assert.equal(of('written', ['restates_claim']), null);
  assert.equal(
    refusedPremises({ ...(statement(false) as object), origin: { kind: 'supplied' } } as never, {} as never),
    null
  );
  // The recorded cause keeps to the receipt's limit without cutting a character in two.
  const long = of('supplied', ['vacuous', 'vacuous'], '𝒢'.repeat(990))!;
  assert.ok(long.length <= 2000 && long.isWellFormed(), String(long.length));
});

test('panel b1-r1: one unread theorem cited for two binder groups is named once', () => {
  const twice = {
    typeSha256,
    scope: { ...scope, hypotheses: [citation, { ...citation, binders: [2] }] },
  } as never;
  const unread = unreadCitations(twice, [
    { citationUrl: citation.url, source: null },
    { citationUrl: citation.url, source: null },
  ]);
  assert.deepEqual(unread, [{ url: citation.url, theorem: 'Theorem 3.2' }]);
});

test('panel b1-r1: a weaker label with nothing unread names the citation the review did not confirm or assess', () => {
  const scoped = statement(true);
  // Both target verdicts faithful, yet weaker: the cited theorem was not confirmed. The note is not the reason.
  const unconfirmed = review({ verdict: 'matches', target: 'faithful', scoped: 'unmatched' });
  assert.equal(verificationFidelityLabel(scoped, unconfirmed, judged('faithful'), []), 'weaker');
  assert.equal(
    fidelityLine('weaker', unconfirmed, judged('faithful'), [], scoped),
    'Lean-checked · weaker than asked: it rests on Theorem 3.2 (Ghebleh, Bruhat order on A(n,2)), which the review did not confirm'
  );
  const unassessed = review({ verdict: 'matches', target: 'faithful' });
  assert.match(fidelityLine('weaker', unassessed, judged('faithful'), [], scoped), /which the review did not assess$/u);
  // Both checks finding the statement itself weaker: the review's own note.
  const s = statement(false);
  const weaker = review({ verdict: 'weaker', target: 'weaker' });
  assert.equal(verificationFidelityLabel(s, weaker, judged('weaker'), []), 'weaker');
  assert.equal(
    fidelityLine('weaker', weaker, judged('weaker'), [], s),
    'Lean-checked · weaker than asked: The target note.'
  );
});

test('panel b1-r2: a dispute between agreeing verdicts names what the review found besides them', () => {
  const s = statement(false);
  const issue = review({ verdict: 'matches', target: 'faithful', clean: false });
  assert.equal(verificationFidelityLabel(s, issue, judged('faithful'), []), 'disputed');
  assert.equal(
    fidelityLine('disputed', issue, judged('faithful'), [], s),
    'Lean-checked · fidelity disputed: the statement review found issues in hypotheses'
  );
  const unfollowed = review({ verdict: 'matches', target: 'stronger', follows: false });
  assert.equal(verificationFidelityLabel(s, unfollowed, judged('stronger'), []), 'disputed');
  assert.match(
    fidelityLine('disputed', unfollowed, judged('stronger'), [], s),
    /the review did not confirm that the full answer to the problem follows from it$/u
  );
  const differs = review({ verdict: 'differs', target: 'faithful' });
  assert.equal(verificationFidelityLabel(s, differs, judged('faithful'), []), 'disputed');
  assert.match(
    fidelityLine('disputed', differs, judged('faithful'), [], s),
    /did not match the solve’s claim \(differs\)$/u
  );
  // Disagreeing verdicts are still named as such.
  assert.match(
    fidelityLine('disputed', differs, judged('weaker'), [], s),
    /the statement review found it faithful; the independent judge found it weaker$/u
  );
});

test('go-v2.66: a record whose blind check a provider refused says so, as the run that saw it does', () => {
  const s = statement(false);
  const faithful = review({ verdict: 'matches', target: 'faithful' });
  const stoppedJudge = {
    typeSha256,
    translation: { statement: 'A translation.' },
    judge: { verdict: null, reason: null, stopped: 'provider_refusal' },
  } as never;
  const stoppedTranslation = {
    typeSha256,
    translation: { statement: null, stopped: 'provider_refusal' },
    judge: null,
  } as never;
  for (const [backTranslation, which] of [
    [stoppedJudge, 'judge'],
    [stoppedTranslation, 'back-translation'],
  ] as const) {
    assert.equal(recordedBlindCause(backTranslation), 'refusal');
    assert.equal(
      fidelityLine('disputed', faithful, backTranslation, [], s),
      `Lean-checked · ${which} unavailable (provider refusal); the statement review found it faithful`
    );
  }
  // Without `stopped` the cause stays unknown, and a judge that gave its verdict has no stop to state.
  assert.equal(recordedBlindCause(judged(null)), null);
  assert.equal(recordedBlindCause(undefined), null);
  assert.equal(
    recordedBlindCause({
      typeSha256,
      translation: { statement: 'A translation.' },
      judge: { verdict: 'faithful', reason: 'Judged.', stopped: 'provider_refusal' },
    } as never),
    null
  );
});

test('#179 (CH-5741): a label disputed only by a missing blind verdict reads as judge unavailable, never as a disagreement', () => {
  const s = statement(false);
  const faithful = review({ verdict: 'matches', target: 'faithful' });
  // The judge gave no verdict (its provider stopped it, or its call failed): the record holds no cause, so it is
  // "judge unavailable"; the run that saw the stop names it.
  for (const [backTranslation, which] of [
    [judged(null), 'judge'],
    [{ ...(judged('faithful') as object), judge: { verdict: null, reason: null } } as never, 'judge'],
    [judged(null, false), 'back-translation'],
  ] as const) {
    assert.equal(verificationFidelityLabel(s, faithful, backTranslation, []), 'disputed');
    assert.equal(
      fidelityLine('disputed', faithful, backTranslation, [], s),
      `Lean-checked · ${which} unavailable; the statement review found it faithful`
    );
    assert.equal(
      fidelityLine('disputed', faithful, backTranslation, [], s, 'Model review', 'refusal'),
      `Model review · ${which} unavailable (provider refusal); the statement review found it faithful`
    );
    const check = {
      status: 'passed' as const,
      statement: s,
      review: faithful,
      backTranslation,
      fidelity: { label: 'disputed' as const, unread: [], redraft: null },
    };
    assert.equal(passedFidelity(check)?.title, `Lean-checked · ${which} unavailable`);
    assert.equal(verificationOutcome(check).title, `Statement match unconfirmed: ${which} unavailable`);
    assert.doesNotMatch(JSON.stringify(verificationOutcome(check)), /disputed|no verdict/);
  }
  // A review that did not approve it is its own dispute, reported as without the judge change, never as "unavailable".
  for (const declined of [
    review({ verdict: 'matches', target: 'faithful', clean: false }),
    review({ verdict: 'matches', target: 'weaker' }),
  ]) {
    assert.equal(verificationFidelityLabel(s, declined, judged(null), []), 'disputed');
    const check = {
      status: 'passed' as const,
      statement: s,
      review: declined,
      backTranslation: judged(null),
      fidelity: { label: 'disputed' as const, unread: [], redraft: null },
    };
    assert.equal(passedFidelity(check)?.title, 'Lean-checked · fidelity disputed');
    assert.equal(verificationOutcome(check).title, 'Statement match disputed');
    assert.match(passedFidelity(check)!.line, /^Lean-checked · fidelity disputed/u);
    assert.doesNotMatch(passedFidelity(check)!.line, /unavailable|did not match the solve/u);
  }
  assert.match(
    fidelityLine('disputed', review({ verdict: 'matches', target: 'weaker' }), judged(null), [], s),
    /the statement review found it weaker/u
  );
  // 0.1.34: a publication says what the one review found when only the second check is missing; a finding stays one.
  const missing = (reviewed: typeof faithful, judge: ReturnType<typeof judged>) =>
    secondCheckMissing({
      statement: s,
      review: reviewed,
      backTranslation: judge,
      fidelity: { label: 'disputed' as const, unread: [], redraft: null },
    });
  assert.equal(missing(faithful, judged(null)), 'approved');
  assert.equal(missing(review({ verdict: 'stronger', target: 'stronger', follows: true }), judged(null)), 'stronger');
  assert.equal(missing(review({ verdict: 'matches', target: 'stronger', follows: true }), judged(null)), 'stronger');
  assert.equal(missing(review({ verdict: 'matches', target: 'weaker' }), judged(null)), 'weaker');
  assert.equal(missing(faithful, judged('different')), null);
  // A judge that gave a verdict is still a finding: a negative verdict against the review's is a dispute between the
  // two checks, named as such; both negative, a different statement.
  for (const verdict of ['different', 'weaker']) {
    assert.equal(verificationFidelityLabel(s, faithful, judged(verdict), []), 'disputed');
    const check = {
      status: 'passed' as const,
      statement: s,
      review: faithful,
      backTranslation: judged(verdict),
      fidelity: { label: 'disputed' as const, unread: [], redraft: null },
    };
    assert.equal(passedFidelity(check)?.title, 'Lean-checked · fidelity disputed');
    assert.equal(verificationOutcome(check).title, 'Statement match disputed');
    assert.equal(
      fidelityLine('disputed', faithful, judged(verdict), [], s),
      `Lean-checked · fidelity disputed: the statement review found it faithful; the independent judge found it ${verdict}`
    );
  }
  const differs = review({ verdict: 'matches', target: 'different' });
  assert.equal(verificationFidelityLabel(s, differs, judged('different'), []), 'different');
  assert.equal(fidelityTitle('different'), 'Lean-checked · a different statement');
});

test('panel b1-r3: each label says only what the checks found', () => {
  const s = statement(false);
  // The judge alone found it stronger: the review never assessed whether the claim follows.
  const faithful = review({ verdict: 'matches', target: 'faithful' });
  assert.equal(verificationFidelityLabel(s, faithful, judged('stronger'), []), 'stronger');
  assert.equal(
    fidelityLine('stronger', faithful, judged('stronger'), [], s),
    'Lean-checked · proves more than asked: the independent judge found it stronger than the problem'
  );
  // The judge alone found it different: its reason, not the reviewer's note of a weaker statement.
  const weaker = review({ verdict: 'weaker', target: 'weaker' });
  assert.equal(verificationFidelityLabel(s, weaker, judged('different'), []), 'different');
  assert.equal(
    fidelityLine('different', weaker, judged('different'), [], s),
    'Lean-checked · this proves a different statement from the catalog problem: Judged.'
  );
  // Both found it stronger, with no catalog-claim assessment recorded (an earlier review): not assessed.
  const unassessed = review({ verdict: 'matches', target: 'stronger' });
  assert.equal(verificationFidelityLabel(s, unassessed, judged('stronger'), []), 'disputed');
  assert.match(fidelityLine('disputed', unassessed, judged('stronger'), [], s), /was not assessed$/u);
});

test('panel b1-r2: assessments of another scope do not confirm or fault this statement’s citations', () => {
  const scoped = statement(true);
  const other = {
    ...(review({ verdict: 'matches_scoped', target: 'weaker', scoped: 'unmatched' }) as object),
    scopeReview: {
      scope: { ...scope, checked: 'Another reading.' },
      assessments: [{ verdict: 'unmatched', reason: 'Compared.' }],
    },
  } as never;
  assert.equal(verificationFidelityLabel(scoped, other, judged('weaker'), []), 'weaker');
  assert.match(fidelityLine('weaker', other, judged('weaker'), [], scoped), /which the review did not assess$/u);
});

test('go-v2.72: a full statement both checks call stronger, whose one issue is the hypotheses it drops, is stronger', () => {
  const s = statement(false);
  const dropped = review({ verdict: 'stronger', target: 'stronger', follows: true, clean: false });
  assert.equal(verificationFidelityLabel(s, dropped, judged('stronger'), []), 'stronger');
  assert.equal(
    fidelityLine('stronger', dropped, judged('stronger'), [], s),
    'Lean-checked · proves more than asked; the full answer to the problem follows from it'
  );
  // The agreement rule still refuses the hypotheses issue: a later check drafts the statement afresh.
  const fidelity = { label: 'stronger', unread: [], redraft: null } as never;
  assert.equal(verificationStatementReusable(s, dropped, judged('stronger'), fidelity), false);
  // Only that issue, only both checks, only a full statement whose catalog claim follows.
  assert.equal(verificationFidelityLabel(s, dropped, judged('faithful'), []), 'disputed');
  const unfollowed = review({ verdict: 'stronger', target: 'stronger', follows: false, clean: false });
  assert.equal(verificationFidelityLabel(s, unfollowed, judged('stronger'), []), 'disputed');
  const scoped = review({ verdict: 'stronger', target: 'stronger', follows: true, clean: false, scoped: 'faithful' });
  assert.equal(verificationFidelityLabel(statement(true), scoped, judged('stronger'), []), 'disputed');
});

test('panel b1-r1: a failed check is reused only where the service will finish the reuse (the agreement rule)', () => {
  const s = statement(false);
  const fidelity = (label: string) => ({ label, unread: [], redraft: null }) as never;
  const agreed = review({ verdict: 'matches', target: 'faithful' });
  assert.equal(verificationStatementReusable(s, agreed, judged('faithful'), fidelity('matches')), true);
  const strongerAgreed = review({ verdict: 'matches', target: 'stronger', follows: true });
  assert.equal(verificationStatementReusable(s, strongerAgreed, judged('stronger'), fidelity('stronger')), true);
  // CH-220218's pair labels stronger, but the reviewer and judge disagree: drafted afresh, never reused.
  assert.equal(verificationStatementReusable(s, strongerAgreed, judged('faithful'), fidelity('stronger')), false);
  assert.equal(verificationStatementReusable(s, agreed, judged('stronger'), fidelity('stronger')), false);
  // Labels that do not count are never reused.
  for (const label of ['disputed', 'weaker', 'different'])
    assert.equal(verificationStatementReusable(s, agreed, judged('faithful'), fidelity(label)), false);
});

test('each label reads as a statement about the statement, never about the checkers', () => {
  const s = statement(false);
  const r = review({ verdict: 'matches', target: 'stronger', follows: true });
  const lines = (['matches', 'stronger', 'disputed', 'weaker', 'different'] as const).map((label) =>
    fidelityLine(label, r, judged('faithful'), [], s)
  );
  for (const line of lines) {
    assert.match(line, /^Lean-checked · /u);
    assert.doesNotMatch(line, /unreliable|not approved|failed/iu);
  }
  assert.equal(
    lines[2],
    'Lean-checked · fidelity disputed: the statement review found it stronger; the independent judge found it faithful'
  );
});

test('panel b1-r3: a labelled check needs the evidence of every back-translation receipt, judged or not', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ch-fidelity-evidence-'));
  const receipt = (executionId: string) => ({
    executionId,
    spendMicrousd: 1,
    route: { provider: 'anthropic', mode: 'subscription', modelId: 'claude-sonnet-5-5', effort: 'high' },
  });
  // A translation that returned nothing usable, so no judge ran: no verdict, yet labelled (disputed).
  const backTranslation = { typeSha256, translation: { ...receipt('t-1'), statement: null }, judge: null } as never;
  const fidelity = { label: 'disputed', unread: [], redraft: null } as never;
  assert.equal(
    await missingBackTranslationEvidence(directory, { backTranslation, fidelity }),
    'evidence/phase-t-1.json'
  );
  // An unlabelled check without a judge verdict, or a reused approval, needs none here.
  assert.equal(await missingBackTranslationEvidence(directory, { backTranslation }), null);
  assert.equal(
    await missingBackTranslationEvidence(directory, { backTranslation, fidelity, reusedApprovalFrom: 'earlier' }),
    null
  );
});

test('panel b1-r3: scope prose reads as checked only for a pass the reviews confirmed', () => {
  const labelled = (label: string) => ({ status: 'passed', fidelity: { label, unread: [], redraft: null } }) as never;
  for (const label of ['matches', 'stronger']) assert.equal(scopeConfirmed(labelled(label)), true, label);
  for (const label of ['weaker', 'different', 'disputed']) {
    assert.equal(scopeConfirmed(labelled(label)), false, label);
    const rows = verificationScopeDetails(scope as never, scopeConfirmed(labelled(label)));
    assert.equal(rows[0]!.label, 'Proposed conclusion');
    assert.equal(rows.at(-1)!.label, 'Proposed hypothesis');
  }
  // A pass from before labels keeps its approved scope; a failed check never confirms one.
  assert.equal(scopeConfirmed({ status: 'passed' } as never), true);
  assert.equal(scopeConfirmed({ status: 'failed', fidelity: { label: 'matches' } } as never), false);
});

test('disproof judge: a pass its judge alone made disputed or different is the one eligible; an agreeing judge or a re-review is not', () => {
  const check = (scoped: boolean, judge: string, extra: object = {}) => {
    const approved = scoped
      ? review({ verdict: 'matches_scoped', target: 'weaker', scoped: 'faithful' })
      : review({ verdict: 'matches', target: 'faithful' });
    const backTranslation = judged(judge);
    const label = verificationFidelityLabel(statement(scoped), approved, backTranslation, []);
    return {
      label,
      check: {
        id: 'c',
        status: 'passed',
        manifest: {},
        statement: statement(scoped),
        review: approved,
        backTranslation,
        proofExecutions: [{}],
        checker: null,
        fidelity: { label, unread: [], redraft: null },
        ...extra,
      } as never,
    };
  };
  // A scoped approval's judge that said `different` makes the label `different`, not `disputed`.
  assert.equal(check(true, 'different').label, 'different');
  assert.equal(judgeDisagreed(check(true, 'different').check), true);
  assert.equal(check(false, 'different').label, 'disputed');
  assert.equal(judgeDisagreed(check(false, 'different').check), true);
  assert.equal(check(true, 'weaker').label, 'matches');
  assert.equal(judgeDisagreed(check(true, 'weaker').check), false);
  assert.equal(judgeDisagreed(check(false, 'different', { rereviewedFrom: 'b' }).check), false);
});

test('run 119: a dispute between compatible verdicts names the checklist, implication or claim in order', () => {
  const line = (clean: boolean, follows?: boolean) =>
    fidelityLine(
      'disputed',
      review({ verdict: 'stronger', target: 'stronger', clean, follows }),
      judged('faithful'),
      [],
      statement(false)
    );
  assert.match(line(true, true), /it says more than the solve’s own claim$/);
  assert.match(line(true, false), /did not confirm that the full answer/);
  assert.match(line(true), /was not assessed/);
  assert.match(line(false, false), /issues in hypotheses/);
});

test('a faithful judge confirms a clean stronger review only from go-v2.82', () => {
  const r = review({ verdict: 'stronger', target: 'stronger', follows: true });
  const s = statement(false);
  for (const revision of ['go-v2.72', 'go-v2.81', 'go-v2.82', 'go-v2.83']) {
    const current = revision === 'go-v2.82' || revision === 'go-v2.83';
    assert.equal(statementFidelity(s, r, judged('faithful'), [], revision).label, current ? 'stronger' : 'disputed');
    assert.equal(rereviewConfirms(s, r, judged('faithful'), revision), current);
    assert.equal(statementFidelity(s, r, judged('stronger'), [], revision).label, 'stronger');
    const matches = review({ verdict: 'matches', target: 'stronger', follows: true });
    assert.equal(statementFidelity(s, matches, judged('faithful'), [], revision).label, 'stronger');
  }
});
