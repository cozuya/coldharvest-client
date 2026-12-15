import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  extractPublicationRecipients,
  formatPublicationOutreach,
  publicationEmail,
  type PublicationOutreachInput,
  type PublicationPaperEvidence,
} from '../src/launch/publish/outreach.ts';
import { reviewedPublicationSummary } from '../src/launch/publish/scope.ts';
import { publicationAbout } from '../src/launch/publish/metadata.ts';
import { validatePublicationPackage, type CheckedPublicationPackage } from '../src/launch/publish/validation.ts';

const protectedFigureCaption = 'Synthetic private text';
let root: string;
let checked: CheckedPublicationPackage;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'publish-outreach-test-'));
  const staged = join(root, 'staged');
  const script = Buffer.from('#!/bin/sh\ntrue\n');
  await mkdir(staged, { mode: 0o700 });
  await writeFile(join(staged, 'verify.sh'), script, { mode: 0o700 });
  checked = await validatePublicationPackage(
    root,
    {
      title: 'A synthetic paper',
      root: staged,
      files: [
        {
          path: 'verify.sh',
          executable: true,
          byteLength: script.length,
          sha256: createHash('sha256').update(script).digest('hex'),
        },
      ],
    },
    {
      privateTexts: [protectedFigureCaption, 'Ada Researcher <ada@example.org>', 'épreuve.example'],
      privateFileSha256: [createHash('sha256').update('A digest-only target title').digest('hex')],
    },
    {
      run: async () => ({ exitCode: 0 }),
    }
  );
});
after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

const repository = 'https://github.com/sample-author/checked-claim';
const question = {
  url: 'https://papers.example.test/v2#section-5',
  location: 'Section 5, Question 1',
};
function paperEvidence(text: string, authors: [name: string, contact?: string][]): PublicationPaperEvidence {
  function span(value: string) {
    const start = text.indexOf(value);
    assert.ok(start >= 0, value);
    return { start, end: start + value.length };
  }
  return {
    text,
    authors: authors.map(([name, contact]) => ({
      name: span(name),
      ...(contact ? { contact: span(contact) } : {}),
    })),
  };
}

const paper = paperEvidence(
  `A synthetic paper title
A. Researcher, B. Author, C.   García and D. Author

A. Researcher — Correspondence: <A.Researcher+paper@example.test>.
C.   García — Electronic mail: c@example.test

Abstract
We thank someone at acknowledgments@example.test.
`,
  [
    ['A. Researcher', 'Correspondence: <A.Researcher+paper@example.test>.'],
    ['B. Author'],
    ['C.   García', 'Electronic mail: c@example.test'],
    ['D. Author'],
  ]
);
const proof: PublicationOutreachInput = {
  papers: [paper],
  question,
  title: 'A synthetic question',
  statementReview: 'Every instance satisfying H has property P.',
  claim: {
    kind: 'proof',
    scope: { kind: 'full', covered: 'Every instance satisfying H has property P.' },
    statement: '∀ x, H x → P x',
  },
  novelty: { verdict: 'no_prior_found', checkedAt: '2026-11-19T11:22:33Z' },
};

function draftFor(input: PublicationOutreachInput) {
  return publicationEmail(input, repository, checked, { author: 'Fixture Owner', status: 'Lean-checked' });
}

test('uses author names and literal associated addresses from the supplied paper', () => {
  const ambiguous = paperEvidence(
    `E. Someone and F. Other
Open mail: first@example.test, second@example.test
Written address: other [at] example [dot] test`,
    [
      ['E. Someone', 'Open mail: first@example.test, second@example.test'],
      ['F. Other', 'Written address: other [at] example [dot] test'],
    ]
  );
  assert.deepEqual(extractPublicationRecipients([paper, paper, ambiguous]), [
    { name: 'A. Researcher', email: 'A.Researcher+paper@example.test' },
    { name: 'B. Author', email: null },
    { name: 'C. García', email: 'c@example.test' },
    { name: 'D. Author', email: null },
    { name: 'E. Someone', email: null },
    { name: 'F. Other', email: null },
  ]);
  assert.throws(() => extractPublicationRecipients([{ ...paper, authors: [] }]), /No author names/);
  assert.throws(
    () => extractPublicationRecipients([{ ...paper, authors: [{ name: { start: 0, end: paper.text.length + 1 } }] }]),
    /outside the paper text/
  );
});

test('keeps recipients in the printed byline order', () => {
  for (let count = 1; count <= paper.authors.length; count++) {
    const selected = [{ ...paper, authors: paper.authors.slice(0, count) }];
    assert.deepEqual(draftFor({ ...proof, papers: selected }).to, extractPublicationRecipients(selected));
  }
});

test('new outreach uses the target title and omits the raw record', () => {
  const selected = {
    ...proof,
    title: 'The graph question',
    question: { ...question, location: '21tkt.tex', assumptions: 'Recorded domain restriction.' },
    reviewedResult: 'Solver assertion.',
    statementReview: 'Review commentary.',
    searchLimits: ['Search coverage marker.'],
    claim: {
      ...proof.claim,
      outcome: 'partial',
      scope: { kind: 'unknown', verificationKind: 'conditional', assumptions: ['Another solver assertion.'] },
    },
    novelty: {
      verdict: 'prior_partial',
      checkedAt: '2026-11-19',
      relatedWork: 'Source prose.',
      distinction: 'Detail.',
    },
  } satisfies PublicationOutreachInput;
  const email = publicationEmail(selected, repository, checked, {
    author: 'Fixture Owner',
    status: 'Lean-checked under a cited hypothesis',
    headline: 'The number of checked examples is n!',
  });
  assert.equal(email.subject, 'Lean-checked result: The graph question');
  assert.deepEqual(email.body.split('\n\n'), [
    'Dear A. Researcher, B. Author, C. García and D. Author,',
    'The number of checked examples is n!',
    'Lean-checked under a cited hypothesis',
    'Repository: ' + repository,
    'The review leaves coverage of the original question undetermined, and the result depends on the stated hypotheses and addresses only part of the original question.',
    'The search found related or weaker prior work. I make no claim of priority.',
    'I’d welcome any feedback on the formalization.',
    'Best regards,\nFixture Owner',
  ]);
  assert.doesNotMatch(email.body, /Solver assertion|Recorded domain|Search coverage|Source prose|21tkt/iu);
});

test('short outreach keeps a refutation distinct from the target even without a reviewed headline', () => {
  const draft = draftFor({
    ...proof,
    title: 'Every graph is finite',
    claim: {
      kind: 'refutation',
      statement: 'There exists an infinite graph.',
      scope: { kind: 'full' },
      refutedStatement: 'Every graph is finite.',
    },
  });
  assert.equal(draft.subject, 'Lean-checked result: Every graph is finite');
  assert.match(draft.body, /scope and hypotheses of the refutation/);
  assert.match(draft.body, /a Lean-checked result for Every graph is finite\./);
  assert.doesNotMatch(draft.body, /There exists an infinite graph/);
});

test('short outreach retains title, recipient link and source-label preflight', () => {
  assert.throws(() => draftFor({ ...proof, title: 'A digest-only\u200b target title' }), /private material/i);
  assert.throws(() => draftFor({ ...proof, paperTitle: 'A digest-only\ntarget title' }), /private material/i);
  assert.throws(
    () =>
      draftFor({
        ...proof,
        claim: { ...proof.claim, scope: { kind: 'full', formalDisclosure: ['Checked result \u202e12'] } },
      }),
    /readable text/
  );
  assert.throws(
    () =>
      draftFor({
        ...proof,
        question: { ...question, assumptions: 'Restriction \u202e12' },
        claim: { ...proof.claim, scope: { kind: 'full', formalDisclosure: ['Checked result'] } },
      }),
    /readable text/
  );
  const encoded = 'https://papers.example.test/Synthetic%20private%20text';
  assert.throws(() => draftFor({ ...proof, papers: [paperEvidence(encoded, [[encoded]])] }), /shareable URL/);
  assert.throws(
    () => draftFor({ ...proof, question: { ...question, location: 'Question \u202e12' } }),
    /readable text/
  );
});

test('About includes the complete independently supported question restrictions or refer to the theorem', () => {
  const conclusion = 'Every graph admits this coloring.';
  const evidence = {
    ...proof,
    reviewedResult: conclusion,
    question: { ...question, assumptions: 'The graph is planar.' },
    claim: { ...proof.claim, scope: { kind: 'conditional', assumptions: ['The graph is finite.'] } },
  } satisfies PublicationOutreachInput;
  const checked = { ...evidence, statementReview: conclusion + ' The graph is planar. The graph is finite.' };
  for (const text of [publicationAbout(checked, false, []).description]) {
    assert.match(text, /Every graph admits this coloring/);
    assert.match(text, /The graph is planar/);
    assert.match(text, /The graph is finite/);
  }
  for (const variant of [
    { ...evidence, statementReview: 'The graph is finite.' },
    {
      ...evidence,
      question,
      claim: { ...proof.claim, scope: { kind: 'conditional' as const, covered: 'Under the theorem hypotheses.' } },
      statementReview: 'The graph is planar.',
    },
    {
      ...evidence,
      question,
      claim: {
        ...proof.claim,
        scope: { kind: 'full' as const, covered: 'Finite graphs only. Formal verification is still pending.' },
      },
    },
  ]) {
    for (const text of [publicationAbout(variant, false, []).description]) {
      assert.doesNotMatch(text, /Every graph admits this coloring|Formal verification is still pending/);
      assert.match(text, /formal statement/);
    }
  }
});

test('recipient-facing review paragraphs carry a scoped paraphrase into About', () => {
  const conclusion = 'Every tree admits a coloring.';
  const conditions = 'Every tree is finite and bipartite.';
  const note =
    'Internal review commentary.\n\nPublication result: ' + conclusion + '\nPublication hypotheses: ' + conditions;
  const evidence = {
    ...proof,
    reviewedResult: 'Historical solver note.',
    statementReview: note,
    claim: { ...proof.claim, scope: { kind: 'conditional' as const, assumptions: [conditions] } },
  };
  for (const verdict of ['matches', 'mismatch']) {
    const value = { ...evidence, reviewedSummary: reviewedPublicationSummary({ verdict, note }) };
    for (const text of [publicationAbout(value, false, []).description]) {
      assert.equal(text.includes(conclusion), verdict === 'matches');
      assert.equal(text.includes(conditions), verdict === 'matches');
      assert.doesNotMatch(text, /Internal review commentary|Historical solver note/);
    }
  }
  const historical = {
    ...evidence,
    reviewedSummary: reviewedPublicationSummary({ verdict: 'matches', note }),
    claim: { ...evidence.claim, scope: { kind: 'conditional' as const, assumptions: ['Finite bipartite trees.'] } },
  };
  for (const text of [publicationAbout(historical, false, []).description]) {
    assert.match(text, /formal statement/);
    assert.ok(!text.includes(conclusion));
  }
  for (const result of [conclusion, 'Invisible\u2062multiplication', 'soft\u00adhyphen']) {
    const value = {
      ...evidence,
      reviewedResult: result,
      statementReview: result,
      claim: { ...proof.claim, scope: { kind: 'conditional' as const, assumptions: [result] } },
    };
    for (const text of [publicationAbout(value, false, []).description]) {
      assert.match(text, /formal statement/);
      assert.ok(!text.includes(result));
    }
  }
});

test('a review can explicitly affirm an unconditional result and historical compiler text stays in the proof', () => {
  const result = 'The two sequences agree.';
  const scope = { kind: 'full' as const, covered: 'The entire question is answered.' };
  const summary = reviewedPublicationSummary({
    verdict: 'matches',
    note: 'Publication result: ' + result + '\nPublication hypotheses: none',
  });
  const input = {
    ...proof,
    reviewedResult: 'Historical text.',
    reviewedSummary: summary,
    claim: { ...proof.claim, scope },
  };
  for (const text of [publicationAbout(input, false, []).description]) {
    assert.ok(text.includes(result));
    assert.doesNotMatch(text, /Checked condition — none/);
  }
  const restricted = {
    ...input,
    claim: { ...input.claim, scope: { ...scope, covered: 'For finite sequences only.' } },
  };
  for (const hypotheses of ['none', 'The first terms match.', 'For finite sequences only.']) {
    const value = { ...restricted, reviewedSummary: { result, hypotheses } };
    for (const text of [publicationAbout(value, false, []).description]) {
      assert.equal(text.includes(result), hypotheses === restricted.claim.scope.covered);
      if (text.includes(result)) assert.ok(text.includes(restricted.claim.scope.covered));
      else assert.match(text, /formal statement/);
    }
  }
  const combined = {
    ...restricted,
    question: { ...restricted.question, assumptions: 'The sequences are increasing.' },
    claim: { ...restricted.claim, scope: { ...restricted.claim.scope, assumptions: ['The first terms match.'] } },
  };
  const multipart = 'For finite sequences only. The indices start at zero.';
  const extra = 'The sequences are increasing.';
  for (const hypotheses of [
    multipart + ' ' + extra,
    'For finite sequences only. ' + extra + ' The indices start at zero.',
    'For finite sequences only. The indices do not start at zero. ' + extra,
    'The indices start at zero. ' + extra,
  ]) {
    const value = {
      ...restricted,
      question: { ...restricted.question, assumptions: extra },
      claim: { ...restricted.claim, scope: { ...restricted.claim.scope, covered: multipart } },
      reviewedSummary: { result, hypotheses },
    };
    for (const text of [publicationAbout(value, false, []).description]) {
      assert.equal(text.includes(result), hypotheses === multipart + ' ' + extra);
      if (!text.includes(result)) assert.match(text, /formal statement/);
    }
  }
  const multiline = 'The first case holds.\n\nThe second case follows.';
  const historical = {
    ...proof,
    reviewedResult: multiline,
    statementReview: multiline,
    claim: { ...proof.claim, scope: { kind: 'full' as const, covered: multiline } },
  };
  const about = publicationAbout(historical, false, []).description;
  assert.ok(about.includes('The first case holds. The second case follows.'));
  assert.doesNotMatch(about, /[\r\n]/);
  for (const question of ['Is there a coloring?', 'Is there a coloring? \t']) {
    const value = {
      ...proof,
      reviewedResult: question,
      statementReview: question.trim(),
      claim: { ...proof.claim, scope: { kind: 'full' as const, covered: question } },
    };
    for (const text of [publicationAbout(value, false, []).description]) {
      assert.match(text, /formal statement/);
      assert.ok(!text.includes(question.trim()));
    }
  }
  const restrictions = ['For finite sequences only.', 'The sequences are increasing.', 'The first terms match.'];
  for (const hypotheses of [
    restrictions.join(' '),
    ...restrictions.map((_, i) => restrictions.filter((_, j) => i !== j).join(' ')),
    'For finite sequences only. It is false that the sequences are increasing. The first terms match.',
  ]) {
    const value = { ...combined, reviewedSummary: { result, hypotheses } };
    for (const text of [publicationAbout(value, false, []).description]) {
      assert.equal(text.includes(result), hypotheses === restrictions.join(' '));
      if (!text.includes(result)) assert.match(text, /formal statement/);
    }
  }
  const omitted = {
    ...input,
    reviewedSummary: reviewedPublicationSummary({ verdict: 'matches', note: 'Publication result: ' + result }),
  };
  for (const text of [publicationAbout(omitted, false, []).description]) {
    assert.match(text, /formal statement/);
    assert.ok(!text.includes(result));
  }
  for (const form of ['P x', '∀ n : ℕ, Nat.succ n = n + 1']) {
    const input = {
      ...proof,
      reviewedResult: form,
      statementReview: form,
      claim: { ...proof.claim, statement: form, scope: { kind: 'full' as const, covered: form } },
    };
    for (const text of [publicationAbout(input, false, []).description]) {
      assert.match(text, /formal statement/);
      assert.ok(!text.includes(form));
    }
  }
});

test('new outreach states the recorded scope and novelty without reproducing evidence', () => {
  const loc = '21tkt.tex';
  for (const [scope, expected] of [
    [{ kind: 'full' }, 'The checked statement gives the exact scope and hypotheses.'],
    [{ kind: 'conditional' }, 'The result depends on the stated hypotheses.'],
    [
      { kind: 'partial', remaining: 'Unproved conclusion marker' },
      'The result addresses only part of the original question.',
    ],
    [{ kind: 'unknown' }, 'The review leaves coverage of the original question undetermined.'],
  ] as const) {
    const draft = draftFor({ ...proof, question: { ...question, location: loc }, claim: { ...proof.claim, scope } });
    assert.equal(draft.subject, 'Lean-checked result: A synthetic question');
    assert.ok(draft.body.split('\n\n').includes(expected));
    assert.match(
      draft.body,
      /no earlier result covering the full claim in the sources checked\. I make no claim of priority/
    );
    assert.doesNotMatch(draft.body, /21tkt|Unproved conclusion marker|Every instance/);
  }
  const inconclusive = draftFor({ ...proof, novelty: { verdict: 'inconclusive', checkedAt: '2026-11-19' } });
  // go-v2.29: a prior_partial label with no cited related source claims no related work.
  const unsupported = draftFor({
    ...proof,
    novelty: { verdict: 'prior_partial', checkedAt: '2026-11-19', relatedWork: null, distinction: 'Partly known.' },
  });
  assert.doesNotMatch(unsupported.body, /related or weaker/);
  const partlyChecked = draftFor({
    ...proof,
    novelty: {
      verdict: 'inconclusive',
      checkedAt: '2026-11-19',
      headline:
        "Couldn't find any record of someone else doing this proof/solution on the internet.\n\nCouldn't check: no usable report came back from OpenAI.",
    },
  });
  assert.match(unsupported.body, /could not establish how much/);
  for (const { body } of [inconclusive, partlyChecked]) {
    assert.match(body, /The search was incomplete\..*full claim remains open/);
    assert.doesNotMatch(body, /Couldn't find any record|no earlier result/);
  }
  assert.doesNotMatch(inconclusive.body, /inconclusive/);
  const paperLimit = 'No report cited the supplied DOI directly. Check the paper before drawing conclusions.';
  const missingPaper = draftFor({
    ...proof,
    novelty: { verdict: 'no_prior_found', checkedAt: '2026-11-19', paperLimit },
  });
  assert.ok(missingPaper.body.includes('The search was incomplete. ' + paperLimit));
  assert.doesNotMatch(missingPaper.body, /no earlier result/);
});

test('the copyable draft contains only the recipient header, subject and message', () => {
  const draft = draftFor(proof);
  const rendered = formatPublicationOutreach(draft);
  assert.match(
    rendered,
    /^To: A\. Researcher <A\.Researcher\+paper@example\.test>, B\. Author, C\. García <c@example\.test>, D\. Author\nSubject: Lean-checked result:/
  );
  assert.ok(rendered.includes(draft.body));
  assert.doesNotMatch(rendered, /Gmail:|Mailto:|Compose links/);
});

test('authors without printed emails appear in the draft without blank compose links', () => {
  const draft = draftFor({ ...proof, papers: [paperEvidence('B. Author', [['B. Author']])] });
  const rendered = formatPublicationOutreach(draft);
  assert.match(rendered, /^To: B\. Author\n/);
  assert.doesNotMatch(rendered, /Gmail:|Mailto:/);
});

test('printed address parsing refuses grouped mailboxes and preserves full Unicode addresses and printed casing', () => {
  const evidence = paperEvidence(
    `A. Author — Email: {alice, bob}@university.edu
B. Author — Email: élise@example.org
C. Author — Email: carol@EXAMPLE.ORG, carol@example.org
D. Author`,
    [
      ['A. Author', '{alice, bob}@university.edu'],
      ['B. Author', 'élise@example.org'],
      ['C. Author', 'carol@EXAMPLE.ORG, carol@example.org'],
      ['D. Author'],
    ]
  );
  const second = paperEvidence('D. Author — d@example.org', [['D. Author', 'd@example.org']]);
  assert.deepEqual(extractPublicationRecipients([evidence, second]), [
    { name: 'A. Author', email: null },
    { name: 'B. Author', email: 'élise@example.org' },
    { name: 'C. Author', email: 'carol@EXAMPLE.ORG' },
    { name: 'D. Author', email: null },
    { name: 'D. Author', email: 'd@example.org' },
  ]);
});

test('preserves a complete printed international mailbox without inventing an address suffix', () => {
  const evidence = paperEvidence(
    'A. Author — paral·lel@example.org\nB. Author — other✨local@example.org\nC. Author — 電郵：chen@example.org',
    [
      ['A. Author', 'paral·lel@example.org'],
      ['B. Author', 'other✨local@example.org'],
      ['C. Author', 'chen@example.org'],
    ]
  );
  assert.deepEqual(extractPublicationRecipients([evidence]), [
    { name: 'A. Author', email: 'paral·lel@example.org' },
    { name: 'B. Author', email: null },
    { name: 'C. Author', email: 'chen@example.org' },
  ]);
});

test('normalizes paper and claim line endings before printing the email', () => {
  const draft = draftFor({
    ...proof,
    statementReview: 'Hypotheses Consequence Scope',
    claim: {
      kind: 'proof',
      statement: '∀ x, H x → P x',
      scope: { kind: 'full', covered: 'Hypotheses\rConsequence\r\nScope' },
    },
  });
  assert.doesNotMatch(draft.body, /Hypotheses Consequence Scope/);
  assert.doesNotMatch(draft.body, /\r/);
});

test('author-scoped evidence cannot turn a clipped address into a different mailbox', () => {
  const evidence = paperEvidence(
    'A. Author — alice@example.org\nB. Author — bob@example.org\nC. Author — c@example.eſu',
    [
      ['A. Author', 'lice@example.org'],
      ['B. Author', 'bob@example.or'],
      ['C. Author', 'c@example.eſu'],
    ]
  );
  assert.deepEqual(extractPublicationRecipients([evidence]), [
    { name: 'A. Author', email: null },
    { name: 'B. Author', email: null },
    { name: 'C. Author', email: 'c@example.eſu' },
  ]);
});

test('the copyable recipient line quotes a display name with punctuation', () => {
  const article = paperEvidence('Jane Doe, Jr. — jane@example.org', [['Jane Doe, Jr.', 'jane@example.org']]);
  const draft = draftFor({ ...proof, papers: [article] });
  assert.match(formatPublicationOutreach(draft), /^To: "Jane Doe, Jr\." <jane@example\.org>/);
});

test('paired quotes enclose a literal address and unsupported TeX cannot yield an address suffix', () => {
  const evidence = paperEvidence(
    String.raw`A. Author — Email: 'alice@example.org'
B. Author — Email: jane\_doe@example.org
C. Author — Email: o'neil@example.org`,
    [
      ['A. Author', "'alice@example.org'"],
      ['B. Author', String.raw`jane\_doe@example.org`],
      ['C. Author', "o'neil@example.org"],
    ]
  );
  assert.deepEqual(extractPublicationRecipients([evidence]), [
    { name: 'A. Author', email: 'alice@example.org' },
    { name: 'B. Author', email: null },
    { name: 'C. Author', email: "o'neil@example.org" },
  ]);
});

test('credential parameters never reach either compose link', () => {
  for (const suffix of [
    '?access_token=synthetic-private-value',
    '?auth=synthetic-private-value',
    '?download_token=synthetic-private-value',
    '?url=' + encodeURIComponent('https://downloads.example.test/item?X-Amz-Signature=synthetic-private-value'),
    '?url=' + encodeURIComponent('//downloads.example.test/item?X-Amz-Signature=synthetic-private-value'),
    '?jwt=synthetic-private-value',
    '?key=synthetic-private-value',
    '?download=eyJwYXBlciI6.eyJmaXh0dXJlIn0.offline',
    '?access%5Ftoken=synthetic-private-value',
    '?X-Amz-Signature=synthetic-private-value',
    '#section?refresh_token=synthetic-private-value',
    '#sig=synthetic-private-value&return=/question?section=5',
    '?PHPSESSID=synthetic-private-value',
    ';jsessionid=synthetic-private-value',
    '%3Bjsessionid%3Dsynthetic-private-value',
  ]) {
    assert.throws(
      () =>
        draftFor({
          ...proof,
          question: { ...question, url: 'https://papers.example.test/v2' + suffix },
        }),
      (error: Error) => {
        assert.match(error.message, /shareable URL without credentials/);
        assert.doesNotMatch(error.message, /synthetic-private-value/);
        return true;
      }
    );
  }
});

test('recognizes literal addresses inside paper markup while excluding unsupported quoted local parts', () => {
  const evidence = paperEvidence(
    String.raw`A. Author — **a@example.org**
B. Author — \email{b@example.org}
C. Author — |c@example.org|
D. Author — "researcher@lab.example domain"@mail.example.org`,
    [
      ['A. Author', '**a@example.org**'],
      ['B. Author', String.raw`\email{b@example.org}`],
      ['C. Author', '|c@example.org|'],
      ['D. Author', '"researcher@lab.example domain"@mail.example.org'],
    ]
  );
  assert.deepEqual(extractPublicationRecipients([evidence]), [
    { name: 'A. Author', email: 'a@example.org' },
    { name: 'B. Author', email: 'b@example.org' },
    { name: 'C. Author', email: 'c@example.org' },
    { name: 'D. Author', email: null },
  ]);
});

test('the draft uses the exact package exclusions across displayed recipients, subject and full body', () => {
  for (const variant of [
    { ...proof, papers: [paperEvidence(protectedFigureCaption, [[protectedFigureCaption]])] },
    { ...proof, claim: { ...proof.claim, statement: protectedFigureCaption } },
    { ...proof, question: { ...question, location: protectedFigureCaption } },
  ]) {
    assert.throws(
      () => draftFor(variant),
      (error: Error) => {
        assert.match(error.message, /private material/i);
        assert.doesNotMatch(error.message, /Synthetic private text/);
        return true;
      }
    );
  }
  const draft = draftFor(proof);
  assert.ok(Object.isFrozen(draft) && Object.isFrozen(draft.to) && draft.to.every(Object.isFrozen));
  assert.throws(() => formatPublicationOutreach({ ...draft }), /requires a checked draft/);
});

test('decoded source URL components respect the checked package private-text list', () => {
  for (const source of [
    'https://papers.example.test/?q=Synthetic+private+text',
    'https://papers.example.test/Synthetic%20private%20text#question-1',
    'https://papers.example.test/?q=Synthetic%2520private%2520text',
    'https://papers.example.test/#Synthetic%20private%20text',
    'https://épreuve.example/question',
  ]) {
    assert.throws(() => draftFor({ ...proof, question: { ...question, url: source } }), /shareable URL/);
  }
  assert.throws(
    () =>
      draftFor({
        ...proof,
        novelty: {
          verdict: 'prior_partial',
          checkedAt: '2026-11-20',
          distinction: 'The hypotheses differ.',
          relatedWork: 'See https://papers.example.test/?q=Synthetic+private+text',
        },
      }),
    /shareable URL/
  );
});

test('excludes URL substrings and international dot continuations while accepting balanced underscores', () => {
  const evidence = paperEvidence(
    'A. Author — https://mastodon.social/@alice.smith\n' +
      'B. Author — b@university.ac．uk\nC. Author — __c@example.org__\nD. Author — mailto:d@example.org',
    [
      ['A. Author', 'https://mastodon.social/@alice.smith'],
      ['B. Author', 'b@university.ac．uk'],
      ['C. Author', '__c@example.org__'],
      ['D. Author', 'mailto:d@example.org'],
    ]
  );
  assert.deepEqual(extractPublicationRecipients([evidence]), [
    { name: 'A. Author', email: null },
    { name: 'B. Author', email: null },
    { name: 'C. Author', email: 'c@example.org' },
    { name: 'D. Author', email: 'd@example.org' },
  ]);
});

test('a public legacy-encoded source path is accepted without adding a source link', () => {
  const draft = draftFor({
    ...proof,
    question: { ...question, url: 'https://papers.example.test/caf%E9#section-5' },
  });
  assert.doesNotMatch(formatPublicationOutreach(draft), /caf%E9#section-5/);
});

test('uses literal addresses and leaves braced lists and contact URI syntax unnamed', () => {
  const contexts: [string, string, string | null][] = [
    ['A. Author', String.raw`\email{alice@example.org,bob@example.org}`, null],
    ['B. Author', 'www.example.org/@ada.smith', null],
    ['C. Author', 'mailto:ada%2Bpaper@example.org', null],
    ['D. Author', 'mailto:?to=ada@example.org', null],
    ['E. Author', 'ada@university.xn--p1ai', 'ada@university.xn--p1ai'],
    ['F. Author', 'mailto:literal+tag@example.org', 'literal+tag@example.org'],
    ['G. Author', String.raw`Email:~alice@example.org`, null],
  ];
  const evidence = paperEvidence(
    contexts.map(([name, contact]) => name + ' — ' + contact).join('\n'),
    contexts.map(([name, contact]) => [name, contact])
  );
  assert.deepEqual(
    extractPublicationRecipients([evidence]),
    contexts.map(([name, , email]) => ({ name, email }))
  );
});

test('international author names and complete UTF-8 addresses retain their printed form', () => {
  const evidence = paperEvidence(
    'علی\u200cرضا — élise@example.org\nB. Author — helene@université.example\nC. Author — o’neil@example.org',
    [
      ['علی\u200cرضا', 'élise@example.org'],
      ['B. Author', 'helene@université.example'],
      ['C. Author', 'o’neil@example.org'],
    ]
  );
  const draft = draftFor({ ...proof, papers: [evidence] });
  assert.deepEqual(draft.to, [
    { name: 'علی\u200cرضا', email: 'élise@example.org' },
    { name: 'B. Author', email: 'helene@université.example' },
    { name: 'C. Author', email: 'o’neil@example.org' },
  ]);
  assert.match(formatPublicationOutreach(draft), /^To: علی\u200cرضا/);
  const rendered = formatPublicationOutreach(draft);
  assert.equal(
    rendered.split('\n')[0],
    'To: علی\u200cرضا <élise@example.org>, B. Author <helene@université.example>, C. Author <o’neil@example.org>'
  );
  const hyphenated = 'alice‐smith@example.org';
  const hyphenatedEvidence = paperEvidence('D. Author — ' + hyphenated, [['D. Author', hyphenated]]);
  const hyphenatedDraft = draftFor({ ...proof, papers: [hyphenatedEvidence] });
  assert.equal(hyphenatedDraft.to[0]?.email, hyphenated);
  assert.match(formatPublicationOutreach(hyphenatedDraft), /alice‐smith@example\.org/);
  const controlName = 'Author\u202E';
  const controlEvidence = paperEvidence(controlName, [[controlName]]);
  assert.throws(() => draftFor({ ...proof, papers: [controlEvidence] }), /readable text/);
});

test('checks the assembled recipient line against the validated exclusions', () => {
  const paper = paperEvidence('Ada Researcher — ada@example.org', [['Ada Researcher', 'ada@example.org']]);
  assert.throws(
    () => draftFor({ ...proof, papers: [paper] }),
    (error: Error) => {
      assert.match(error.message, /private material/i);
      assert.doesNotMatch(error.message, /Ada Researcher/);
      return true;
    }
  );
});

test('rejects signed Markdown image destinations and title URLs inside the draft body', () => {
  for (const statement of [
    'See ![figure](https://files.example.test/figure.png?sig=synthetic-value).',
    'See [paper](/read "https://files.example.test/download?sig=synthetic-value").',
  ]) {
    assert.throws(() => draftFor({ ...proof, claim: { ...proof.claim, statement } }), /shareable URL/);
  }
});

test('bare website query and fragment contacts cannot substitute for a printed mailbox', () => {
  const query = 'www.papers.example.test?contact=author@example.org';
  const fragment = 'papers.example.test#contact=author@example.org';
  const actual = 'author@example.org';
  const evidence = paperEvidence('A. Author — ' + query + '\nB. Author — ' + fragment + ' (' + actual + ')', [
    ['A. Author', query],
    ['B. Author', fragment + ' (' + actual + ')'],
  ]);
  assert.deepEqual(extractPublicationRecipients([evidence]), [
    { name: 'A. Author', email: null },
    { name: 'B. Author', email: actual },
  ]);
});

test('checks nested relative redirects without rejecting shareable anchors and paths', () => {
  const redirect = (target: string) => 'https://papers.example.test/reference?next=' + encodeURIComponent(target);
  for (const target of [
    '/appendix?PHPSESSID=synthetic-fixture',
    '../appendix?PHPSESSID=synthetic-fixture',
    'appendix?PHPSESSID=synthetic-fixture',
  ]) {
    assert.throws(
      () => draftFor({ ...proof, question: { ...proof.question, url: redirect(target) } }),
      /shareable URL/
    );
  }
  for (const target of ['/appendix?edition=two', '#definition']) {
    assert.ok(
      !draftFor({ ...proof, question: { ...proof.question, url: redirect(target) } }).body.includes(redirect(target))
    );
  }
});

test('outreach question URL rejects template credentials', () => {
  const url = 'https://papers.example.test/reproduction?api_key=YOUR_API_KEY';
  assert.throws(() => draftFor({ ...proof, question: { ...proof.question, url } }), /shareable URL/);
});

test('keeps the complete printed mailbox when a domain label uses an international hyphen', () => {
  const address = 'a@cs.université‐paris.fr';
  const evidence = paperEvidence('A. Author — ' + address, [['A. Author', address]]);
  const draft = draftFor({ ...proof, papers: [evidence] });
  assert.deepEqual(draft.to, [{ name: 'A. Author', email: address }]);
  assert.ok(formatPublicationOutreach(draft).includes(address));
});

test('excludes attached printed contact labels from the mailbox', () => {
  const evidence = paperEvidence(
    'A. Author — E-mail—alice@example.org\nB. Author — e-mail-team@example.org\nC. Author — c‐lab@example.org',
    [
      ['A. Author', 'E-mail—alice@example.org'],
      ['B. Author', 'e-mail-team@example.org'],
      ['C. Author', 'c‐lab@example.org'],
    ]
  );
  assert.deepEqual(extractPublicationRecipients([evidence]), [
    { name: 'A. Author', email: 'alice@example.org' },
    { name: 'B. Author', email: 'e-mail-team@example.org' },
    { name: 'C. Author', email: 'c‐lab@example.org' },
  ]);
});

test('recognizes a mailbox before sentence punctuation and refuses a clipped domain', () => {
  for (const stop of ['。', '．', '｡']) {
    const address = 'alice@example.org';
    const literal = address + stop;
    const terminal = paperEvidence('A. Author — ' + literal, [['A. Author', literal]]);
    assert.deepEqual(extractPublicationRecipients([terminal]), [{ name: 'A. Author', email: address }]);
    const continuation = literal + 'fr';
    const unparsed = paperEvidence('A. Author — ' + continuation, [['A. Author', continuation]]);
    assert.deepEqual(extractPublicationRecipients([unparsed]), [{ name: 'A. Author', email: null }]);
  }
});
