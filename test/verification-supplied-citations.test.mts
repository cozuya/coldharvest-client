import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  readSuppliedProof,
  retainSuppliedProof,
  sameSuppliedProof,
  savedSuppliedProof,
  SuppliedProofStop,
} from '../src/launch/verification-supplied.ts';
import { citationsFile, parseSuppliedCitations, suppliedScope } from '../src/launch/verification-supplied-citations.ts';

const citation = {
  paper: 'L. Author, On growth, J. Math. 1 (1998)',
  theorem: 'Theorem 1.1',
  edition: 'arXiv:math/0012108v1',
  url: 'https://arxiv.org/pdf/math/0012108v1',
  statement: 'The published statement.',
};
const file = (...premises: unknown[]) =>
  JSON.stringify({
    checked: 'The group is perfect, given the cited bounds.',
    premises: premises.map((premise) => ({ premise, ...citation })),
  });

/** An expression table as the audit driver writes one, from terms given as nested arrays. */
type Term = readonly [string, ...unknown[]];
const c = (name: string): Term => ['const', '`' + name, []];
const v = (i: number): Term => ['bvar', i];
const app = (fn: Term, ...args: Term[]): Term => args.reduce<Term>((head, arg) => ['app', head, arg], fn);
const all = (name: string, type: Term, body: Term): Term => ['forall', name, type, body, 'Lean.BinderInfo.default'];
const and = (a: Term, b: Term) => app(c('And'), a, b);
function table(type: Term, definitions: Record<string, Term> = {}) {
  const nodes: unknown[][] = [];
  const intern = (term: Term): number => {
    const node = term.map((part) =>
      Array.isArray(part) && typeof part[0] === 'string' ? intern(part as never) : part
    );
    const at = nodes.findIndex((item) => JSON.stringify(item) === JSON.stringify(node));
    return at >= 0 ? at : nodes.push(node) - 1;
  };
  const main = intern(type);
  const rows = Object.entries(definitions).map(([name, value]) => ['`' + name, [], intern(c('Prop')), intern(value)]);
  return JSON.stringify({ format: 'expr-table-v1', theorem: [[], main], definitions: rows, nodes });
}
const bind = (text: string, type: Term, definitions?: Record<string, Term>) =>
  suppliedScope(parseSuppliedCitations(text), table(type, definitions), 'Demo.main');

test('a citations file names each premise by its name or position, and binds it to the frozen type', () => {
  const type = all('`n', c('Nat'), all('`hBound', c('P'), all('Lean.Name.mkNum `x 1', c('Q'), app(c('R'), v(2)))));
  const scope = bind(file('hBound', 3), type);
  assert.deepEqual(
    scope.hypotheses.map(({ binders }) => binders),
    [[2], [3]]
  );
  assert.deepEqual(scope.hypotheses[0], { binders: [2], ...citation });
  assert.equal(scope.checked, 'The group is perfect, given the cited bounds.');
  assert.deepEqual(scope.omissions, []);
  // One theorem can supply several premises.
  assert.deepEqual(bind(file(['hBound', 3]), type).hypotheses[0]!.binders, [2, 3]);
  // A quoted name is the same with and without its quotes.
  const quoted = all('`«the bound»', c('P'), c('R'));
  assert.deepEqual(bind(file('the bound'), quoted).hypotheses[0]!.binders, [1]);
  assert.deepEqual(bind(file('«the bound»'), quoted).hypotheses[0]!.binders, [1]);
  assert.throws(
    () => bind(file('hbound'), type),
    /names the premise hbound, which is not a parameter of Demo\.main \(its parameters: n, hBound, number 3\)/u
  );
  assert.throws(() => bind(file('h'), all('`h', c('P'), all('`h', c('Q'), c('R')))), /names more than one parameter/u);
  assert.throws(() => bind(file('hBound', 2), type), /names one premise of Demo\.main twice/u);
  assert.throws(() => parseSuppliedCitations(file('hBound', 'hBound')), /names the premise hBound twice/u);
  // A type without a table can still be cited by position; the Lean check compares it with the theorem.
  const unread = suppliedScope(parseSuppliedCitations(file(1)), 'not a table', 'Demo.main');
  assert.deepEqual(unread.hypotheses[0]!.binders, [1]);
});

test('a premise that is the claim itself is refused before anything runs, however it is split or named', () => {
  const claim =
    /cites a premise that is the claim of Demo\.main itself, or gives it at once, so nothing would be proved/u;
  const [P, Q, R] = [c('P'), c('Q'), c('R')];
  assert.throws(() => bind(file('h'), all('`h', P, P)), claim);
  // Its parts, in one premise or several, in any order; or the claim beside something else.
  assert.throws(() => bind(file('h'), all('`h', and(P, and(Q, R)), and(Q, P))), claim);
  assert.throws(() => bind(file('h', 'k'), all('`h', P, all('`k', Q, and(Q, P)))), claim);
  // The whole claim with its parameters, whatever their names, and a claim that mentions an earlier parameter.
  const forAll = (name: string) => all(name, c('Nat'), app(R, v(0)));
  assert.throws(() => bind(file('h'), all('`h', forAll('`a'), forAll('`n'))), claim);
  assert.throws(() => bind(file('h'), all('`n', c('Nat'), all('`h', app(R, v(0)), app(R, v(1))))), claim);
  assert.throws(() => bind(file('h'), all('`h', ['metadata', 'x', P], ['metadata', 'y', P])), claim);

  // Wherever the theorem puts its parameters: the premise says it for every value, or asks only what the theorem assumes.
  assert.throws(() => bind(file('h'), all('`n', c('Nat'), all('`h', forAll('`m'), app(R, v(1))))), claim);
  const guarded = all('`m', c('Nat'), all('`hm', app(P, v(0)), and(app(Q, v(1)), app(R, v(1)))));
  assert.throws(
    () => bind(file('h'), all('`n', c('Nat'), all('`hn', app(P, v(0)), all('`h', guarded, app(R, v(2)))))),
    claim
  );
  assert.throws(() => bind(file('h'), all('`h', all('`p', P, Q), all('`p', P, Q))), claim);
  // A claim or a premise that is given a name.
  assert.throws(() => bind(file('h'), all('`h', c('Claim'), and(P, Q)), { Claim: and(P, Q) }), claim);
  assert.throws(() => bind(file('h'), all('`h', c('Claim'), c('Claim')), { Claim: and(P, Q) }), claim);
  assert.throws(() => bind(file('h'), c('Main'), { Main: all('`h', P, P) }), claim);
  // One parameter for each of the premise's variables, wherever it stands.
  const pair = (a: Term, b: Term) => app(R, a, b);
  const twoOf = (body: Term, premise: Term) => all('`x', c('Nat'), all('`y', c('Nat'), all('`h', premise, body)));
  const same = all('`a', c('Nat'), pair(v(0), v(0)));
  assert.throws(() => bind(file('h'), twoOf(pair(v(1), v(1)), same)), claim);
  bind(file('h'), twoOf(pair(v(2), v(1)), same));
  // Each part of the claim may be a use of its own.
  assert.throws(() => bind(file('h'), twoOf(and(app(R, v(2)), app(R, v(1))), forAll('`m'))), claim);
  // A premise that asks for something the theorem does not assume says less than the claim.
  bind(file('h'), all('`n', c('Nat'), all('`h', guarded, app(R, v(1)))));
  // The parameter has the type the premise asks for: this one is about functions on another type.
  const about = (of: Term) => all('`a', of, app(R, v(0)));
  bind(file('h'), all('`n', c('Nat'), all('`h', about(c('Unit')), app(R, v(1)))));
  // A variable the claim binds itself is no parameter, so ∀ a, ∃ x, R a x does not give ∃ x, R x x.
  const some = (body: Term) => app(c('Exists'), ['lam', '`x', c('Nat'), body, 'Lean.BinderInfo.default']);
  bind(file('h'), all('`n', c('Nat'), all('`h', all('`a', c('Nat'), some(pair(v(1), v(0)))), some(pair(v(0), v(0))))));
  assert.throws(
    () =>
      bind(
        file('h'),
        all('`n', c('Nat'), all('`h', all('`a', c('Nat'), some(pair(v(1), v(0)))), some(pair(v(2), v(0)))))
      ),
    claim
  );
  // A definition with universe parameters is another statement at each of them.
  const at = (level: string): Term => ['const', '`C', [level]];
  const levels = table(all('`h', at('0'), at('1')));
  const row = levels.replace('"definitions":[]', '"definitions":[["`C",["u"],0,0]]');
  suppliedScope(parseSuppliedCitations(file('h')), row, 'Demo.main');

  // Not the claim: another statement, a part of it, an uncited premise, or the same words about another variable.
  bind(file('h'), all('`h', P, Q));
  bind(file('h'), all('`h', P, and(P, Q)));
  bind(file('h'), all('`h', P, all('`k', Q, Q)));
  bind(file(['m', 'h']), all('`n', c('Nat'), all('`m', c('Nat'), all('`h', app(R, v(0)), app(R, v(2))))));
});

test('a cited premise about a parameter names it, or is stated for every value', () => {
  const bound = all('`n', c('Nat'), all('`hBound', app(c('Bound'), v(0)), app(c('Q'), v(1))));
  assert.throws(
    () => bind(file('hBound'), bound),
    /cites hBound, which is about n, a parameter of Demo\.main that its entry does not name\. State the premise for every value .* "premise": \["n","hBound"\]/u
  );
  assert.deepEqual(bind(file(['n', 'hBound']), bound).hypotheses[0]!.binders, [1, 2]);
  const forEvery = all('`hBound', all('`m', c('Nat'), app(c('Bound'), v(0))), all('`n', c('Nat'), app(c('Q'), v(0))));
  assert.deepEqual(bind(file('hBound'), forEvery).hypotheses[0]!.binders, [1]);
});

test('premises behind a `let` or the theorem’s own named statement are found as the Lean check counts them', () => {
  const body = all('`hBound', app(c('P'), v(0)), c('Q'));
  const local: Term = ['let', '`k', c('Nat'), c('one'), body, false];
  assert.deepEqual(bind(file('hBound'), local).hypotheses[0]!.binders, [1]);
  const named = all('`n', c('Nat'), c('Statement'));
  const statement = { Statement: all('`hBound', c('P'), c('Q')) };
  assert.deepEqual(bind(file('hBound'), named, statement).hypotheses[0]!.binders, [2]);
  // A `let` of a parameter is about that parameter.
  const alias = all('`n', c('Nat'), ['let', '`k', c('Nat'), v(0), body, false]);
  assert.throws(() => bind(file('hBound'), alias), /cites hBound, which is about n, a parameter/u);
  // A library definition is not the theorem's own, so it stays whole.
  assert.throws(() => bind(file('hBound'), named), /its parameters: n\)/u);
});

test('a statement too large to compare here is left to the review, without delay', () => {
  // Each definition is two of the one before it, so spelled out the last has 2^60 parts.
  const doubled = Object.fromEntries(
    Array.from({ length: 60 }, (_, i) => ['D' + (i + 1), and(c('D' + i), c('D' + i))] as const)
  );
  const started = performance.now();
  bind(file('h'), all('`h', c('D60'), c('Q')), { ...doubled, D0: c('P') });
  // One large term under each of 1200 binders, in a `let`: read at every depth, it is over twenty million steps.
  const nodes: unknown[][] = [
    ['const', '`P', []],
    ['const', '`Q', []],
    ['const', '`And', []],
  ];
  let large = 0;
  for (let i = 0; i < 6000; i++) large = nodes.push(['app', nodes.push(['const', '`c' + i, []]) - 1, large]) - 1;
  const both = nodes.push(['app', 2, large]) - 1;
  let under = 0;
  for (let i = 0; i < 1200; i++)
    under = nodes.push(['forall', '`a', 0, nodes.push(['app', both, under]) - 1, 'Lean.BinderInfo.default']) - 1;
  const premise = nodes.push(['forall', '`h', under, 1, 'Lean.BinderInfo.default']) - 1;
  const theorem = nodes.push(['let', '`k', 0, under, premise, false]) - 1;
  const many = JSON.stringify({ format: 'expr-table-v1', theorem: [[], theorem], definitions: [], nodes });
  assert.deepEqual(suppliedScope(parseSuppliedCitations(file('h')), many, 'Demo.main').hypotheses[0]!.binders, [1]);
  // One conjunction ten thousand parts deep, against itself but for its last part.
  const deep = (last: Term) => {
    const nodes: unknown[][] = [['const', '`And', []], ['const', '`P', []], [...last], ['const', '`Q', []]];
    let index = 2;
    for (let i = 0; i < 10_000; i++) index = nodes.push(['app', nodes.push(['app', 0, 1]) - 1, index]) - 1;
    const theorem = nodes.push(['forall', '`h', index, 3, 'Lean.BinderInfo.default']) - 1;
    return JSON.stringify({ format: 'expr-table-v1', theorem: [[], theorem], definitions: [], nodes });
  };
  suppliedScope(parseSuppliedCitations(file('h')), deep(c('P')), 'Demo.main');
  assert.throws(() => suppliedScope(parseSuppliedCitations(file('h')), deep(c('Q')), 'Demo.main'), /is the claim of/u);
  assert.ok(performance.now() - started < 10_000);
});

test('a citations file that cannot be used says what is wrong with it', () => {
  const refuse = (text: string, cause: RegExp) => assert.throws(() => parseSuppliedCitations(text), cause);
  const entry = (change: object) =>
    JSON.stringify({ checked: 'The claim.', premises: [{ premise: 'h', ...citation, ...change }] });
  refuse('{', /^SuppliedCitationsError: is not JSON|^Error: is not JSON/u);
  refuse(JSON.stringify({ checked: 'The claim.', premises: [] }), /does not have the form it needs: premises/u);
  refuse(entry({ author: 'x' }), /does not have the form it needs: premises\[0\]/u);
  refuse(entry({ statement: '' }), /does not have the form it needs: premises\[0\]\.statement/u);
  refuse(entry({ url: 'not a link' }), /does not have the form it needs: premises\[0\]\.url/u);
  // One arXiv version, the same in both places, and nothing on a private address.
  refuse(entry({ edition: 'arXiv', url: 'https://arxiv.org/abs/math/0012108' }), /cannot fetch as one edition/u);
  refuse(entry({ edition: 'arXiv v2' }), /cannot fetch as one edition/u);
  refuse(entry({ edition: 'Preprint', url: 'https://10.0.0.1/paper.pdf' }), /cannot fetch as one edition/u);
  // Too long for the review, which repeats it, to answer within its own limit.
  const long = {
    ...citation,
    paper: '界'.repeat(500),
    edition: 'v1 ' + '界'.repeat(490),
    statement: '界'.repeat(2000),
  };
  const eight = Array.from({ length: 8 }, (_, i) => ({ premise: i + 1, ...long }));
  refuse(JSON.stringify({ checked: 'The claim.', premises: eight }), /is too long for the review to answer/u);
  parseSuppliedCitations(JSON.stringify({ checked: 'The claim.', premises: eight.slice(0, 2) }));
  parseSuppliedCitations('\uFEFF' + entry({ edition: 'arXiv v1', url: 'https://arxiv.org/abs/math/0012108' }));
});

test('the citations of a published check can be written back as a file, in plain ASCII', () => {
  const type = all('`h', c('P'), all('`k', c('Q'), c('R')));
  const text = JSON.stringify({
    checked: 'Théorème: 𝒢 isn’t “finite”.',
    premises: [{ premise: ['h', 'k'], ...citation, paper: "O'Brien\u202E, Über Gruppen" }],
  });
  const scope = bind(text, type);
  const written = citationsFile(scope);
  assert.match(written, /^[\x20-\x7e]+$/u);
  assert.deepEqual(bind(written, type), scope);
});

test('a saved check keeps its citations, and other citations are another proof', async (t) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'ch-citations-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const at = (name: string) => path.join(directory, name);
  await fs.writeFile(at('Main.lean'), 'module\n\npublic theorem main (h : True) : 1 = 1 := rfl\n');
  await fs.writeFile(at('Verification.lean'), 'module\n\npublic import Main\n');
  await fs.writeFile(at('citations.json'), file('h'));
  const proof = { main: at('Main.lean'), verification: at('Verification.lean') };
  const cited = { ...proof, citations: at('citations.json') };
  const read = await readSuppliedProof(cited);
  const scope = suppliedScope(read.citations!, table(all('`h', c('True'), c('P'))), 'main');
  const saved = at('saved');
  await fs.mkdir(saved, { mode: 0o700 });
  await retainSuppliedProof(saved, { ...read, scope });
  assert.deepEqual(await savedSuppliedProof(saved), { ...read, scope });
  assert.equal(await sameSuppliedProof(saved, read), true);
  assert.equal(await sameSuppliedProof(saved, await readSuppliedProof(proof)), false);
  await fs.writeFile(at('citations.json'), file(1));
  assert.equal(await sameSuppliedProof(saved, await readSuppliedProof(cited)), false);

  // They are public with the check, so the privacy check reads them before anything else is done.
  await assert.rejects(
    readSuppliedProof(cited, (text) => {
      if (text.includes('cited bounds')) throw new Error('private material');
    }),
    /private material/u
  );
  await fs.writeFile(at('citations.json'), '[]');
  await assert.rejects(readSuppliedProof(cited), (error: unknown) => {
    assert.ok(error instanceof SuppliedProofStop);
    assert.match(error.lines[0]!, /^The citations cannot be used: citations\.json does not have the form it needs: /u);
    assert.match(error.lines[0]!, /Nothing was started or recorded, and nothing was spent\.$/u);
    assert.match(error.lines[1]!, /"premises": \[\{"premise": "hName"/u);
    return true;
  });
});
