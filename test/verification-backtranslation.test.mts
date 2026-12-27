import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  backTranslationDefinitions,
  backTranslationFailure,
  backTranslationRecord,
  stripLeanComments,
  withLibraryDefinitions,
} from '../src/launch/verification-backtranslation.ts';

/** The definitions for a statement in the first source file (unless another is named). */
const definitionsOf = (
  sources: { relativePath: string; text: string }[],
  representation: string,
  declaration: string,
  statementPath = sources[0]?.relativePath ?? 'Main.lean'
) => backTranslationDefinitions(sources, representation, declaration, statementPath);

/** An expr-table-v1 type representation that uses these project definitions. */
const table = (names: string[]) =>
  JSON.stringify({
    format: 'expr-table-v1',
    theorem: [[], 0],
    definitions: names.map((name) => ['`' + name, [], 0, null]),
    nodes: [['sort', '0']],
  });

test('VF2: Lean comments are stripped, nested and doc comments included, and string literals are kept', () => {
  assert.equal(
    stripLeanComments('/-- doc /- nested -/ still doc -/\ndef a := "x -- y" -- trailing\n'),
    ' \ndef a := "x -- y" \n'
  );
});

test('VF2: the back-translation gets the project definitions the type uses, transitively and without comments', () => {
  const main = [
    'module',
    'public import Mathlib',
    'namespace CH1',
    '/-- The drafter’s words, which the translator must not see. -/',
    'def Bound (n : Nat) : Nat := Helper n + 1 -- a note',
    'def Helper (n : Nat) : Nat :=',
    '  2 * n',
    'def Unused : Nat := 0',
    'private theorem aux : True := trivial',
    'inductive Shape',
    '| square',
    '| circle',
    'end CH1',
    'public theorem main (n : Nat) : n ≤ CH1.Bound n := by sorry',
  ].join('\n');
  const { definitions, complete } = definitionsOf(
    [{ relativePath: 'CH1/Main.lean', text: main }],
    table(['CH1.Bound', 'CH1.Helper']),
    'main'
  );
  assert.equal(complete, true);
  assert.deepEqual(
    definitions.map(({ name }) => name),
    ['CH1.Bound', 'CH1.Helper']
  );
  assert.equal(definitions[0]!.source, 'def Bound (n : Nat) : Nat := Helper n + 1');
  assert.equal(definitions[1]!.source, 'def Helper (n : Nat) : Nat :=\n  2 * n');
  for (const { source } of definitions) assert.doesNotMatch(source, /--|\/-|drafter/);
  // A type with only library terms has no project definitions.
  assert.deepEqual(definitionsOf([{ relativePath: 'CH1/Main.lean', text: main }], table([]), 'main'), {
    definitions: [],
    complete: true,
  });
  // A representation that does not list its definitions cannot be back-translated.
  assert.equal(definitionsOf([], '[[], 0]', 'main').complete, false);
});

test('VF2: a failed translation records its receipt with no statement and no judge', () => {
  const receipt = (id: string) => ({
    executionId: id,
    route: { provider: 'anthropic' as const, mode: 'subscription' as const, modelId: 'm', effort: 'high' as const },
    elapsedMs: 1,
    spendMicrousd: 2,
  });
  const failed = backTranslationRecord('a'.repeat(64), { receipt: receipt('t'), output: null }, null);
  assert.deepEqual(failed, {
    typeSha256: 'a'.repeat(64),
    translation: { ...receipt('t'), statement: null },
    judge: null,
  });
  const unjudged = backTranslationRecord(
    'a'.repeat(64),
    { receipt: receipt('t'), output: { kind: 'verify_backtranslate', statement: 'For all n, n ≤ n + 1.' } },
    { receipt: receipt('j'), output: { kind: 'verify_backjudge', verdict: 'maybe', reason: 'x' } }
  );
  assert.deepEqual(unjudged.judge, { ...receipt('j'), verdict: null, reason: null });
});

test('VF2: definitions are found by the compiler names, end at any command, and an unsendable one is incomplete', () => {
  const text = [
    'namespace Foo',
    'mutual',
    'def a : Nat → Nat',
    '  | 0 => 0',
    '  | n + 1 => b n',
    'def b : Nat → Nat',
    '  | 0 => 1',
    '  | n + 1 => a n',
    'end',
    '#check a',
    '  def c(n : Nat) : Nat := n',
    "def d : Char := '\"' -- a quote character",
    'structure P where',
    '  x : Nat',
    'end Foo',
    'namespace Bar',
    'def c : Nat := 3',
    'end Bar',
  ].join('\n');
  const sources = [{ relativePath: 'Foo.lean', text }];
  const { definitions, complete } = definitionsOf(
    sources,
    table(['Foo.a', 'Foo.a.match_1', 'Foo.b', 'Foo.c', 'Foo.d', 'Foo.P', 'Foo.P.mk', 'Foo.P.x']),
    'main'
  );
  assert.equal(complete, true);
  // Bar.c shares a short name with Foo.c and is not sent.
  assert.deepEqual(
    definitions.map(({ name }) => name),
    ['Foo.a', 'Foo.b', 'Foo.c', 'Foo.d', 'Foo.P']
  );
  assert.ok(!definitions[1]!.source.includes('#check'));
  assert.equal(definitions[2]!.source, 'def c(n : Nat) : Nat := n');
  assert.equal(definitions[3]!.source, "def d : Char := '\"'");
  // A constant with no exact source here (an anonymous instance), a used definition under `include`, `omit` or
  // `variable … in`, a project notation, or one over the bounds: nothing is sent.
  assert.deepEqual(definitionsOf(sources, table(['Foo.instAddP']), 'main'), {
    definitions: [],
    complete: false,
  });
  for (const opaque of [
    'section\nvariable (k : Nat)\ninclude k\ndef R (n : Nat) : Prop := n = k\nend\n',
    'section\nvariable (k : Nat)\nomit k\ndef R (n : Nat) : Prop := n = 0\nend\n',
    'variable (k : Nat) in\ndef R (n : Nat) : Prop := n = k\n',
  ])
    assert.equal(definitionsOf([{ relativePath: 'R.lean', text: opaque }], table(['R']), 'main').complete, false);
  const notation = 'notation "⟪" x "⟫" => x + 1\ndef S (n : Nat) : Nat := ⟪n⟫\n';
  assert.equal(definitionsOf([{ relativePath: 'S.lean', text: notation }], table(['S']), 'main').complete, false);
  // A name defined twice (two modules, or private declarations of the same name) is ambiguous.
  const twice = [
    { relativePath: 'S.lean', text: 'import A\nimport B\n' },
    { relativePath: 'A.lean', text: 'private def bound : Nat := 1\n' },
    { relativePath: 'B.lean', text: 'private def bound : Nat := 2\n' },
  ];
  assert.equal(definitionsOf(twice, table(['_private.B.0.bound']), 'main').complete, false);
  // A definition under the theorem's name is sent; only names generated beside the theorem are left out.
  const nested = 'def main.bound : Nat := 4\ntheorem main : main.bound = 4 := rfl\n';
  assert.deepEqual(
    definitionsOf(
      [{ relativePath: 'M.lean', text: nested }],
      table(['main.bound', 'main.match_1']),
      'main'
    ).definitions.map(({ name }) => name),
    ['main.bound']
  );
  // An unrelated notation does not block a type that uses no project definitions.
  assert.equal(definitionsOf([{ relativePath: 'S.lean', text: notation }], table([]), 'main').complete, true);
  const long = definitionsOf(
    [{ relativePath: 'Big.lean', text: 'def big : Nat := ' + '1 + '.repeat(6000) + '1' }],
    table(['big']),
    'main'
  );
  assert.deepEqual(long, { definitions: [], complete: false });
});

test('VF2: only the statement file and the project modules it imports are read for its definitions', () => {
  const sources = [
    // An earlier statement of the same attempt declares the same name; the new statement does not import it.
    { relativePath: 'ColdHarvestStatement1.lean', text: 'namespace Foo\ndef S : Nat := 1\nend Foo\n' },
    {
      relativePath: 'ColdHarvestStatement2.lean',
      text: 'import Mathlib\npublic import CH.Defs\ntheorem main : Foo.S = 2 := rfl\n',
    },
    { relativePath: 'CH/Defs.lean', text: 'namespace Foo\ndef S : Nat := 2\nend Foo\n' },
  ];
  const { definitions, complete } = backTranslationDefinitions(
    sources,
    table(['Foo.S']),
    'main',
    'ColdHarvestStatement2.lean'
  );
  assert.equal(complete, true);
  assert.deepEqual(definitions, [{ name: 'Foo.S', source: 'def S : Nat := 2' }]);
  // A statement file that is not among the sources cannot be read.
  assert.equal(backTranslationDefinitions(sources, table([]), 'main', 'Missing.lean').complete, false);
});

test('VF2: a declaration ends where its indentation does, and anything the reader cannot delimit is not sent', () => {
  const one = (text: string, names: string[], declaration = 'main') =>
    definitionsOf([{ relativePath: 'Main.lean', text }], table(names), declaration);
  // A body written at the margin is not cut off silently.
  assert.equal(one('def IsGood (n : Nat) : Prop :=\n∃ k, n = k ^ 2 + 1\n', ['IsGood']).complete, false);
  // An equally indented command after a definition is not part of it.
  const indented = one('namespace N\n  def bound := 3\n  #check bound\nend N\n', ['N.bound']);
  assert.deepEqual(indented, { definitions: [{ name: 'N.bound', source: 'def bound := 3' }], complete: true });
  // An explicit declaration under the theorem's name is sent even if it looks generated.
  assert.deepEqual(
    one('def main._limit : Nat := 3\n', ['main._limit']).definitions.map(({ name }) => name),
    ['main._limit']
  );
  // A structure's own field and constructor are covered by its source; a declaration the reader missed is not.
  const structure = 'structure Foo where\n  x : Nat\nopen Nat in def Foo.good (f : Foo) : Prop := f.x = 1\n';
  assert.equal(one(structure, ['Foo', 'Foo.x', 'Foo.mk']).complete, true);
  assert.equal(one(structure, ['Foo', 'Foo.good']).complete, false);
});

test('VF2: a command on the same line as a definition, and a table without its nodes, are not sent', () => {
  const one = (text: string, names: string[]) =>
    definitionsOf([{ relativePath: 'Main.lean', text }], table(names), 'main');
  assert.equal(one('def bound : Nat := 3 theorem main : bound = 3 := rfl\n', ['bound']).complete, false);
  assert.equal(one('def bound : Nat :=\n    3\n    #check bound\n', ['bound']).complete, false);
  // An array literal is not a command.
  assert.equal(one('def bounds : Array Nat :=\n  #[1, 2]\n', ['bounds']).complete, true);
  for (const representation of [
    '{"format":"expr-table-v1","definitions":[]}',
    '{"format":"expr-table-v1","theorem":[[],0],"definitions":[["`bound",[],3,null]],"nodes":[["sort","0"]]}',
  ])
    assert.equal(
      definitionsOf([{ relativePath: 'Main.lean', text: 'def bound := 1\n' }], representation, 'main').complete,
      false
    );
});

test('VF2: string contents are not read as commands, and cardinality and universe syntax are not boundaries', () => {
  const one = (text: string, names: string[]) =>
    definitionsOf([{ relativePath: 'Main.lean', text }], table(names), 'main');
  const text = 'def banner : String := "first\ntheorem inside a string\nlast"\n';
  assert.deepEqual(one(text, ['banner']), {
    definitions: [{ name: 'banner', source: 'def banner : String := "first\ntheorem inside a string\nlast"' }],
    complete: true,
  });
  assert.equal(one('def size (s : Finset Nat) : Nat := #s\n', ['size']).complete, true);
  assert.deepEqual(
    one('def F.{u} (α : Type u) := α\n', ['F']).definitions.map(({ name }) => name),
    ['F']
  );
});

test('VF2: a raw string is read to its own delimiter, and a quoted name component is not another name', () => {
  const one = (text: string, names: string[]) =>
    definitionsOf([{ relativePath: 'Main.lean', text }], table(names), 'main');
  // Not cut at the quote inside it: whole, it still holds `--`, which the contract does not let a source carry.
  assert.deepEqual(one('def s := r#"prefix" -- suffix"#\n', ['s']), { definitions: [], complete: false });
  const multiline = 'def t := r#"a "quoted"\ntheorem inside"#\n';
  assert.deepEqual(one(multiline, ['t']).definitions, [{ name: 't', source: multiline.trim() }]);
  const both = 'namespace Foo\ndef bar : Nat := 1\nend Foo\ndef «Foo.bar» : Nat := 2\n';
  assert.deepEqual(one(both, ['«Foo.bar»']).definitions, [{ name: '«Foo.bar»', source: 'def «Foo.bar» : Nat := 2' }]);
});

const fixture = (name: string) => readFileSync(new URL(`./fixtures/backtranslation/${name}`, import.meta.url), 'utf8');
/** A table whose definitions have exactly these leading binders (`name` or null for a generated name, binder info). */
const binderTable = (definitions: Record<string, [string | null, string][]>) => {
  const nodes: unknown[] = [['sort', 'Lean.Level.zero']];
  const entries = Object.entries(definitions).map(([name, binders]) => {
    let body = 0;
    for (const [binder, info] of [...binders].reverse()) {
      nodes.push([
        'forall',
        binder === null ? 'Lean.Name.mkNum `inst 1' : '`' + binder,
        0,
        body,
        'Lean.BinderInfo.' + info,
      ]);
      body = nodes.length - 1;
    }
    return ['`' + name, [], body, null];
  });
  return JSON.stringify({ format: 'expr-table-v1', theorem: [[], 0], definitions: entries, nodes });
};

test('CH-220218 and CH-86748: the variables the compiler included are sent with each definition', () => {
  for (const [name, theorem, count] of [
    ['ch220218', 'CH220218.nonTightBruhatCover', 11],
    ['ch86748', 'BruhatTightChains.cover_with_jump_three', 10],
  ] as const) {
    const { definitions, complete } = definitionsOf(
      [{ relativePath: 'S.lean', text: fixture(`${name}.lean`) }],
      fixture(`${name}.table.json`),
      theorem
    );
    assert.equal(complete, true, name);
    assert.equal(definitions.length, count, name);
    for (const { name: defined, source } of definitions) {
      // Only the type abbreviation before the variable, and definitions that bind their own `n`, are sent without it.
      const own = /^(abbrev|def) (Mat|BinaryMatrix|cycleMatrix|lower|upper)\b/u.test(source);
      assert.equal(source.startsWith('variable {n : ℕ}\n\n'), !own, defined);
    }
  }
});

test('the compiler decides which section variables a definition has, and an unclear one sends nothing', () => {
  const text = fixture('scopes.lean');
  const table = JSON.parse(fixture('scopes.table.json'));
  const only = (name: string) =>
    definitionsOf(
      [{ relativePath: 'S.lean', text }],
      JSON.stringify({ ...table, definitions: table.definitions.filter((entry: string[]) => entry[0] === '`' + name) }),
      'T.main'
    );
  const prefix = (name: string) => {
    const { definitions, complete } = only(name);
    assert.equal(complete, true, name);
    return definitions[0]!.source.includes('\n\n') ? definitions[0]!.source.split('\n\n')[0] : null;
  };
  // A hypothesis only a tactic uses is part of the definition, though its source never names it.
  assert.equal(prefix('T.tacticUse'), 'variable {n : Nat} (hn : 4 ≤ n)');
  assert.equal(prefix('T.plain'), 'variable {n : Nat}');
  // Its own `n` shadows the variable; neither instance is part of a definition that uses none.
  assert.equal(prefix('T.shadow'), null);
  assert.equal(prefix('T.listed'), 'variable {α : Type}');
  // One of two unnamed instance variables: which one is not known here (#156).
  assert.deepEqual(only('T.picked'), { definitions: [], complete: false, unclearVariables: ['T.picked'] });
});

test('CH-19492: only a unique ordered match of Lean’s unnamed instances is sent', () => {
  const recovered = definitionsOf(
    [{ relativePath: 'S.lean', text: fixture('ch19492.lean') }],
    fixture('ch19492.table.json'),
    'SquareInterval.square_interval'
  );
  assert.equal(recovered.complete, true);
  assert.equal(recovered.definitions.length, 15);
  for (const name of ['equivariant', 'shift', 'action']) {
    const source = recovered.definitions.find((item) => item.name === 'SquareInterval.' + name)?.source;
    assert.equal(source?.split('\n\n')[0], 'variable {U V : Type*} [Group U] [Group V] (R : U → V → Prop)');
  }
  assert.doesNotMatch(JSON.stringify(recovered.definitions), /Proof note|square_interval|sorry/);
  const text = fixture('instances.lean');
  const table = JSON.parse(fixture('instances.table.json'));
  const only = (name: string) =>
    definitionsOf(
      [{ relativePath: 'S.lean', text }],
      JSON.stringify({ ...table, definitions: table.definitions.filter((entry: string[]) => entry[0] === '`' + name) }),
      'I.main'
    );
  assert.deepEqual(only('I.both'), {
    definitions: [{ name: 'I.both', source: 'variable {U V : Type} [W U] [W V]\n\ndef both : U × V := (W.v, W.v)' }],
    complete: true,
  });
  // With one of two adjacent instances absent, neither a class-name suffix nor its printed arguments prove which.
  for (const name of ['I.second', 'I.twice'])
    assert.deepEqual(only(name), { definitions: [], complete: false, unclearVariables: [name] }, name);
  // A definition Lean gave neither instance is sent with the variables it has.
  const { definitions, complete } = only('I.related');
  assert.equal(complete, true);
  assert.equal(definitions[0]!.source.split('\n\n')[0], 'variable {U V : Type} (R : U → V → Prop)');
});

test('CH-124192: named binders anchor anonymous instances across scopes without exposing unrelated source', () => {
  const prelude = [
    'module',
    'public import Mathlib',
    '@[expose] public section',
    'namespace Example',
    'variable (A : Type) [Inhabited A] -- private comment',
    'section',
    'variable {B : Type} [Inhabited B] {C : Type} [Inhabited C]',
  ];
  const body = 'def triple (x : B) : A × B × C := (default, default, default)';
  const text = [
    ...prelude,
    '/- private hint -/',
    body,
    'def skipped : Nat := 17',
    'end',
    'def first : A := default',
    'theorem hidden : True := by trivial',
    'end Example',
  ].join('\n');
  const instance: [null, string] = [null, 'instImplicit'];
  const match = (binders: [string | null, string][], source = text) =>
    definitionsOf(
      [{ relativePath: 'S.lean', text: source }],
      binderTable({
        'Example.triple': binders,
        'Example.first': [['A', 'default'], instance],
      }),
      'Example.hidden'
    );
  const all: [string | null, string][] = [
    ['A', 'default'],
    instance,
    ['B', 'implicit'],
    instance,
    ['C', 'implicit'],
    instance,
    ['x', 'default'],
  ];
  assert.deepEqual(match(all), {
    definitions: [
      {
        name: 'Example.triple',
        source: 'variable (A : Type) [Inhabited A] {B : Type} [Inhabited B] {C : Type} [Inhabited C]\n\n' + body,
      },
      { name: 'Example.first', source: 'variable (A : Type) [Inhabited A]\n\ndef first : A := default' },
    ],
    complete: true,
  });
  // A variable's own binder can anchor the following instance even when the preceding instance is omitted.
  const fewer = text.replace('A × B × C := (default, default, default)', 'A × B × C := (default, x, default)');
  const picked = match(
    all.filter((_, i) => i !== 3),
    fewer
  );
  assert.equal(picked.complete, true);
  assert.equal(
    picked.definitions[0]!.source.split('\n\n')[0],
    'variable (A : Type) [Inhabited A] {B : Type} {C : Type} [Inhabited C]'
  );
  for (const change of ['include A', 'omit A', 'variable {A : Type}', 'variable [Inhabited C]']) {
    const refused = match(all, text.replace(body, change + '\n' + body));
    assert.equal(refused.complete, false, change);
    assert.deepEqual(refused.definitions, [], change);
  }
});

test('ambiguous anonymous instances, including namespace aliases, never send a partial definition list', () => {
  const representation = binderTable({
    safe: [],
    pick: [
      ['V', 'implicit'],
      [null, 'instImplicit'],
    ],
  });
  for (const context of ['[W V] [I.W (V)]', '[I.W (V)] [W V]', '[W V] [W V]', '[W V] [Inhabited V]']) {
    const text = 'def safe : Nat := 1\nvariable {V : Type} ' + context + '\ndef pick : V := W.v\n';
    const refused = definitionsOf([{ relativePath: 'S.lean', text }], representation, 'main');
    assert.deepEqual(refused, { definitions: [], complete: false, unclearVariables: ['pick'] });
    assert.match(backTranslationFailure(refused), /section binders directly on pick/);
  }
});

test('CH-125752: section instances stay distinct from a definition’s own header and local instances', () => {
  const section = 'variable {A : Type} [Inhabited A] [BEq A]';
  const body = [
    'def decidePair (a : A) (B : Type) [Inhabited B] [BEq B] : Bool :=',
    '  letI : Inhabited (A × B) := ⟨(a, default)⟩',
    '  (default : A × B) == (default, default)',
  ].join('\n');
  const text = ['section', section, body, 'end', 'theorem ignored : True := trivial'].join('\n');
  const anon: [null, string] = [null, 'instImplicit'];
  const table = binderTable({
    decidePair: [['A', 'implicit'], anon, anon, ['a', 'default'], ['B', 'default'], anon, anon],
    'decidePair._proof_1': [],
  });
  assert.deepEqual(definitionsOf([{ relativePath: 'S.lean', text }], table, 'main'), {
    complete: true,
    definitions: [{ name: 'decidePair', source: section + '\n\n' + body }],
  });
});

test('anonymous instance positions need intact compiler names, binder info and domain references', () => {
  const text = 'variable {V : Type} [Inhabited V] [BEq V]\ndef pick : V × Bool := (default, (default : V) == default)';
  const original = binderTable({
    pick: [
      ['V', 'implicit'],
      [null, 'instImplicit'],
      [null, 'instImplicit'],
    ],
  });
  const resolve = (table: string) => definitionsOf([{ relativePath: 'S.lean', text }], table, 'main');
  assert.equal(resolve(original).complete, true);
  for (const [index, value] of [
    [1, '`inst'],
    [1, 'Lean.Name.mkNum unrelated'],
    [1, {}],
    [2, 1],
    [4, 'unknown.instImplicit'],
    [4, 'Lean.BinderInfo.implicit'],
  ] as const) {
    const broken = JSON.parse(original);
    broken.nodes[1][index] = value;
    const rejected = resolve(JSON.stringify(broken));
    assert.equal(rejected.complete, false);
    assert.deepEqual(rejected.definitions, []);
  }
});

test('diagnostics show only a few ordinary names and no binder or definition text', () => {
  const names = ['«private-value»', 'x'.repeat(500), 'first', 'second', 'third', 'fourth'];
  const text = [
    'variable {V : Type} [First V] [Other V]',
    ...names.map((name) => 'def ' + name + ' : V := secretBody'),
  ].join('\n');
  const table = binderTable(
    Object.fromEntries(
      names.map((name) => [
        name,
        [
          ['V', 'implicit'],
          [null, 'instImplicit'],
        ],
      ])
    )
  );
  const rejected = definitionsOf([{ relativePath: 'S.lean', text }], table, 'main');
  assert.equal(rejected.complete, false);
  assert.deepEqual(rejected.definitions, []);
  assert.deepEqual(rejected.unclearVariables, ['first', 'second', 'third']);
  const reason = backTranslationFailure(rejected);
  assert.doesNotMatch(reason, /fourth|private-value|xxxx|secretBody|First V|Other V/);
  assert.ok(reason.length <= 512);
});

test('a binder the written type gives itself is not taken for the section variable of its name', () => {
  const text = fixture('written-types.lean');
  const table = JSON.parse(fixture('written-types.table.json'));
  const only = (name: string) =>
    definitionsOf(
      [{ relativePath: 'S.lean', text }],
      JSON.stringify({ ...table, definitions: table.definitions.filter((entry: string[]) => entry[0] === '`' + name) }),
      'R.main'
    );
  // Lean gave each of these the leading binder `n : Nat` of its own type, not the section's `n : Bool`.
  assert.deepEqual(only('R.viaForall'), { definitions: [], complete: false, unclearVariables: ['R.viaForall'] });
  assert.deepEqual(only('R.viaTypeOf'), { definitions: [], complete: false, unclearVariables: ['R.viaTypeOf'] });
  // The section's `n` before a binder the type writes under another name is sent.
  const { definitions, complete } = only('R.usesVariable');
  assert.equal(complete, true);
  assert.equal(definitions[0]!.source.split('\n\n')[0], 'variable (n : Bool)');
});

test('section variables: the compiler’s binders are matched exactly, and only binder syntax in the type is doubted', () => {
  const one = (text: string, binders: Record<string, [string | null, string][]>) =>
    definitionsOf([{ relativePath: 'V.lean', text }], binderTable(binders), 'main');
  const sent = (text: string, binders: Record<string, [string | null, string][]>) => {
    const { definitions, complete } = one(text, binders);
    assert.equal(complete, true, text);
    return definitions.map(({ source }) => source);
  };
  // A scope command after its modifiers is a command at the line's start: the file's definitions stay sendable.
  for (const opening of ['noncomputable section', 'public section', '@[expose] public section', 'meta section'])
    assert.deepEqual(sent(`${opening}\ndef R : Nat := 1\nend\n`, { R: [] }), ['def R : Nat := 1']);
  // A named instance is matched by its name, a generated binder only by an unnamed one.
  const instances = 'variable {α β : Type} [Inhabited β] [h : Inhabited α]\ndef pick : α := h.default\n';
  assert.deepEqual(
    sent(instances, {
      pick: [
        ['α', 'implicit'],
        ['h', 'instImplicit'],
      ],
    }),
    ['variable {α : Type} [h : Inhabited α]\n\ndef pick : α := h.default']
  );
  const reversed = 'variable {α β : Type} [h : Inhabited β] [Inhabited α]\ndef pick : α := default\n';
  assert.deepEqual(
    sent(reversed, {
      pick: [
        ['α', 'implicit'],
        [null, 'instImplicit'],
      ],
    }),
    ['variable {α : Type} [Inhabited α]\n\ndef pick : α := default']
  );
  // A variable in parentheses in the value, or in a type's application, is a use, not a binder.
  for (const definition of [
    'def f : Nat := (n + 1) * 2',
    'def f : Nat := Fintype.card (Fin n)',
    // A remainder and an anonymous binder in the written type are not holes Lean fills in.
    'def f : Fin (n % 3 + 1) := 0',
    'def f : ∀ _ : Nat, Nat := fun _ => n',
    'def f : (_ : Nat) → Nat := fun _ => n',
  ])
    assert.deepEqual(sent(`variable (n : Nat)\n${definition}\n`, { f: [['n', 'default']] }), [
      `variable (n : Nat)\n\n${definition}`,
    ]);
  for (const [uncertain, binders] of [
    // A type Lean infers may carry another definition's binders: `g` has `f`'s `n`, not the variable.
    ['def f (n : Nat) : Nat := n + 1\nvariable (n : String)\ndef T := f\n', [['n', 'default']]],
    // The written type binds the name itself, escaped or not.
    ['variable (n : Bool)\ndef T : ∀ «n» : Nat, Nat := fun x => x\n', [['n', 'default']]],
    ['variable (n : Bool)\ndef T : (n : Nat) → Nat := fun x => x\n', [['n', 'default']]],
    ['variable (n : Bool)\ndef T : forall n : Nat, Nat := fun x => x\n', [['n', 'default']]],
    // A type Lean completes itself may be another definition's, binders and all.
    ['def f (n : Nat) : Nat := n\nvariable (n : Bool)\ndef T : _ := f\n', [['n', 'default']]],
    ['def f (n : Nat) : Nat := n\nvariable (n : Bool)\ndef T : type_of% f := f\n', [['n', 'default']]],
    // An anonymous variable is not matched to a generated binder.
    ['variable (_ n : Nat)\ndef T : Nat := n\n', [['n', 'default']]],
  ] as const)
    assert.equal(one(uncertain, { T: binders as unknown as [string | null, string][] }).complete, false, uncertain);
  // A binder chain that leaves the table is not read as the end of the type.
  const broken = JSON.stringify({
    format: 'expr-table-v1',
    theorem: [[], 0],
    definitions: [['`T', [], 1, null]],
    nodes: [
      ['sort', 'Lean.Level.zero'],
      ['metadata', '{}', 7],
    ],
  });
  assert.equal(
    definitionsOf([{ relativePath: 'V.lean', text: 'variable (n : Nat)\ndef T : Nat := n\n' }], broken, 'main')
      .complete,
    false
  );
  // Nor is a binder whose domain is not in the table, or a node that is not one.
  for (const nodes of [
    [
      ['sort', 'Lean.Level.zero'],
      ['forall', '`n', 9, 0, 'Lean.BinderInfo.default'],
    ],
    [['sort', 'Lean.Level.zero'], []],
  ])
    assert.equal(
      definitionsOf(
        [{ relativePath: 'V.lean', text: 'variable (n : Nat)\ndef T : Nat := n\n' }],
        JSON.stringify({ format: 'expr-table-v1', theorem: [[], 0], definitions: [['`T', [], 1, null]], nodes }),
        'main'
      ).complete,
      false
    );
});

test('section variables: names, groups and scopes are read exactly, and an uncertain scope sends nothing', () => {
  const one = (text: string, binders: Record<string, [string | null, string][]>) =>
    definitionsOf([{ relativePath: 'V.lean', text }], binderTable(binders), 'main');
  // Of a group, only the names the compiler included.
  const grouped = 'variable {α β : Type} (xs : List α)\ndef Q : Prop := xs = xs\n';
  assert.deepEqual(
    one(grouped, {
      Q: [
        ['α', 'implicit'],
        ['xs', 'default'],
      ],
    }).definitions,
    [{ name: 'Q', source: 'variable {α : Type} (xs : List α)\n\ndef Q : Prop := xs = xs' }]
  );
  // `namespace A.B` opens A and B: after `end B`, A is still open, with the variables declared in it.
  const nested = 'namespace A.B\nend B\nvariable (k : ℕ)\ndef R : Prop := k = k\nend A\n';
  assert.deepEqual(one(nested, { 'A.R': [['k', 'default']] }).definitions, [
    { name: 'A.R', source: 'variable (k : ℕ)\n\ndef R : Prop := k = k' },
  ]);
  // A body line that starts with an identifier like `include'` is not a command; the definition keeps its body.
  const primed = "def include' : ℕ := 1\ndef S : ℕ :=\n  include' + 1\n";
  assert.deepEqual(one(primed, { S: [] }).definitions, [{ name: 'S', source: "def S : ℕ :=\n  include' + 1" }]);
  // An escaped identifier is not a command.
  assert.equal(one('def «include» : ℕ := 0\ndef S : ℕ := «include»\n', { S: [] }).complete, true);
  // A later `include … in` does not reach back to a definition before it.
  const later = 'def P : ℕ := 1\nvariable (n : ℕ) (hn : 0 < n)\ninclude hn in\ntheorem t : n = n := rfl\n';
  assert.equal(one(later, { P: [] }).complete, true);
  for (const [uncertain, binders] of [
    // An inline include, omit or section end, after another command on the same line.
    ['variable (n : ℕ) include n\ntheorem T : n = n := rfl\n', [['n', 'default']]],
    ['variable (n : ℕ)\ndef A : ℕ := n omit n\ndef T : ℕ := n\n', [['n', 'default']]],
    ['section\nvariable (n : ℕ)\n#check n end\ndef T : ℕ := 0\n', []],
    // A variable local to one command, by a preceding `… in`.
    ['open Nat in\nvariable (n : ℕ)\ndef T : ℕ := n\n', [['n', 'default']]],
    // A binder update without a type, and a name bound twice in scope.
    ['variable (n : ℕ)\nvariable {n}\ndef T : ℕ := n\n', [['n', 'implicit']]],
    ['variable (n : ℕ)\nsection\nvariable (n : ℤ)\ndef T : Prop := n = n\nend\n', [['n', 'default']]],
    // The compiler's binders do not fit the variables and the header (an auto-bound implicit, say).
    [
      'variable (n : ℕ)\ndef T (x : Fin k) : ℕ := n\n',
      [
        ['n', 'default'],
        ['k', 'implicit'],
        ['x', 'default'],
      ],
    ],
    // A binder the table does not describe readably.
    ['variable (n : ℕ)\ndef T : ℕ := n\n', [['n', 'unknown']]],
  ] as const)
    assert.equal(one(uncertain, { T: binders as unknown as [string | null, string][] }).complete, false, uncertain);
});

test('#179 (CH-55329): the library predicates a type uses follow its project definitions, whole and comment-free', () => {
  const torsionFree = [
    '/-- A monoid is torsion-free if powers by non-zero `n` are injective on commuting pairs. -/',
    '@[to_additive, mk_iff]',
    'class IsMulTorsionFree (M : Type*) [Monoid M] where',
    '  eq_of_pow_eq_pow_of_commute ⦃n : ℕ⦄ (hn : n ≠ 0) ⦃a b : M⦄ (hab : Commute a b)',
    '    (hn : a ^ n = b ^ n) : a = b',
  ].join('\n');
  const uniqueRoots = [
    '/-- A monoid has unique roots if exponentiation by every non-zero `n : ℕ` is injective. -/',
    '@[mk_iff]',
    'class HasUniqueRoots (M : Type*) [Monoid M] where',
    '  -- every pair, commuting or not',
    '  pow_left_injective ⦃n : ℕ⦄ (hn : n ≠ 0) : Injective fun a : M ↦ a ^ n',
  ].join('\n');
  const project = { name: 'Main.p', source: 'def p (G : Type) [Group G] : Prop := IsMulTorsionFree G' };
  const library = [
    { name: 'HasUniqueRoots', source: uniqueRoots },
    { name: 'IsMulTorsionFree', source: torsionFree },
    // `to_additive` generates it with its original's source, which does not declare it.
    { name: 'IsAddTorsionFree', source: torsionFree },
    // A project definition of the same name is the one sent.
    { name: 'Main.p', source: 'def p : Prop := True' },
    // A literal that reads as a comment cannot be sent without comments.
    { name: 'Quoted', source: 'def Quoted : Prop := "a--b" = "c"' },
    { name: 'Long', source: 'def Long : Prop := ' + 'True ∧ '.repeat(4000) + 'True' },
  ];
  const sent = withLibraryDefinitions({ definitions: [project], complete: true }, library);
  assert.equal(sent.complete, true);
  assert.deepEqual(
    sent.definitions.map(({ name }) => name),
    ['Main.p', 'HasUniqueRoots', 'IsMulTorsionFree']
  );
  assert.equal(
    sent.definitions[2]!.source,
    [
      '@[to_additive, mk_iff]',
      'class IsMulTorsionFree (M : Type*) [Monoid M] where',
      '  eq_of_pow_eq_pow_of_commute ⦃n : ℕ⦄ (hn : n ≠ 0) ⦃a b : M⦄ (hab : Commute a b)',
      '    (hn : a ^ n = b ^ n) : a = b',
    ].join('\n')
  );
  assert.equal(
    sent.definitions[1]!.source,
    [
      '@[mk_iff]',
      'class HasUniqueRoots (M : Type*) [Monoid M] where',
      '  pow_left_injective ⦃n : ℕ⦄ (hn : n ≠ 0) : Injective fun a : M ↦ a ^ n',
    ].join('\n')
  );
  // An incomplete set sends nothing more (no translation is requested); the contract's count is kept.
  const incomplete = { definitions: [project], complete: false };
  assert.equal(withLibraryDefinitions(incomplete, library), incomplete);
  const many = Array.from({ length: 63 }, (_, i) => ({ name: 'P' + i, source: 'def P' + i + ' : Prop := True' }));
  assert.deepEqual(
    withLibraryDefinitions({ definitions: many, complete: true }, library)
      .definitions.map(({ name }) => name)
      .slice(-2),
    ['P62', 'HasUniqueRoots']
  );
});

test('#179 (B2 panel): a library aid is the declaration its header names, never a mention of the name', () => {
  const send = (name: string, source: string) =>
    withLibraryDefinitions({ definitions: [] as { name: string; source: string }[], complete: true }, [
      { name, source },
    ]).definitions.map((item) => item.source);
  // `to_additive` names the copy; the source declares the original.
  assert.deepEqual(send('IsAddFoo', '@[to_additive IsAddFoo]\ndef IsMulFoo (M : Type) : Prop := True'), []);
  assert.deepEqual(send('Subadditive', '@[to_additive Subadditive]'), []);
  assert.deepEqual(send('IsMulFoo', '@[to_additive IsAddFoo]\ndef IsMulFoo (M : Type) : Prop := True'), [
    '@[to_additive IsAddFoo]\ndef IsMulFoo (M : Type) : Prop := True',
  ]);
  // A qualified header, or the last component inside its namespace.
  assert.deepEqual(send('Set.Foo', 'def Set.Foo (s : Set Nat) : Prop := True').length, 1);
  assert.deepEqual(send('Set.Foo', 'protected def Foo (s : Set Nat) : Prop := True').length, 1);
  assert.deepEqual(send('Set.Foo', 'def Bar (Foo : Nat) : Prop := True'), []);
  assert.deepEqual(send('Foo', 'theorem Foo : True := trivial'), []);
});

test('#179 (B2 panel): an anonymous instance binder whose domain is not a node leaves the table unread', () => {
  const text = fixture('instances.lean');
  const table = JSON.parse(fixture('instances.table.json'));
  const both = table.definitions.find((entry: unknown[]) => entry[0] === '`I.both');
  let index = both[2] as number;
  for (let node = table.nodes[index]; node?.[0] === 'forall' || node?.[0] === 'metadata'; node = table.nodes[index]) {
    if (node[0] === 'metadata') {
      index = node[2];
      continue;
    }
    if (/instImplicit/u.test(node[4])) table.nodes[node[2]] = null;
    index = node[3];
  }
  const resolved = backTranslationDefinitions(
    [{ relativePath: 'S.lean', text }],
    JSON.stringify({ ...table, definitions: [both] }),
    'I.main',
    'S.lean'
  );
  assert.equal(resolved.complete, false);
});

test('definitions that cannot be sent give actionable guidance without copying private source', () => {
  const message = backTranslationFailure({ complete: false, definitions: [] });
  assert.match(message, /explicit parameters/);
  assert.match(message, /local notation/);
  assert.match(message, /20,000 characters/);
  assert.ok(message.length <= 512);
});
