import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  approvedMainFindings,
  leanWarnings,
  moduleSourcePosition,
  proofMainSource,
  refusedStatementWarnings,
  statementWarningLines,
  type LeanWarning,
} from '../src/launch/verification-main-file.ts';
import { VerificationWarningsError } from '../src/launch/verification-checker.ts';
import { statementCheckDiagnostics } from '../src/launch/statement-check.ts';

// CH-125753: the synthetic Lake project of the handoff: the same module drafted (`sorry`) and proved, with and
// without the two linter warnings a final `--wfail` build refuses.
const fixture = (name: string) =>
  readFileSync(new URL('./fixtures/statement-warnings/' + name + '.lean', import.meta.url), 'utf8');
const draft = fixture('Draft');

// Lake's output for the draft build (no --wfail), in the pinned Lean 4.35.0's wording (Lean/AddDecl.lean,
// Lean/Linter/UnusedVariables.lean and Lean/Linter/CheckUnivs.lean).
const unused = [
  'warning: ././Draft.lean:7:31: Variable name `l` is not explicitly referenced.',
  '',
  'Hint: The binding can be removed (if unused) or named `_` (if used implicitly). Alternatively, prefix the name with `_` to silence this warning:',
  '  _\u0332l',
  '',
  'Note: This linter can be disabled with `set_option linter.unusedVariables false`',
].join('\n');
const universes =
  'warning: ././Draft.lean:8:0: `Probe.Pair`: universes `v`, `w` only occur together. This usually means there is a `max` expression in the type where none of these universes appear on their own.';
const placeholder = 'warning: ././Draft.lean:10:8: declaration uses `sorry`';
const build = (...warnings: string[]) =>
  ['⚠ [2/3] Built Draft (1.1s)', ...warnings, 'Build completed successfully (3 jobs).'].join('\n');
const refused = (output: string, source = draft, approved = false) =>
  refusedStatementWarnings(source, 'Draft.lean', 'Probe.claim', leanWarnings(output), approved).map(
    ({ line, column }) => line + ':' + column
  );

test('CH-125753: the draft build’s warnings are read with their positions, once each, a linter note included', () => {
  const warnings = leanWarnings(build(unused, universes, placeholder, unused));
  assert.deepEqual(
    warnings.map(({ file, line, column }) => [file, line, column]),
    [
      ['Draft.lean', 7, 31],
      ['Draft.lean', 8, 0],
      ['Draft.lean', 10, 8],
    ]
  );
  assert.match(warnings[0]!.message, /^Variable name `l` is not explicitly referenced\. Hint: .* Note: This linter/);
  // Errors, progress and unpositioned messages are not warnings in a file.
  assert.deepEqual(leanWarnings('error: ././Draft.lean:3:0: unknown identifier\nwarning: manifest out of date'), []);
});

test('CH-125753: each linter warning is refused alone and together; the main theorem’s placeholder never is', () => {
  assert.deepEqual(refused(build(unused, placeholder)), ['7:31']);
  assert.deepEqual(refused(build(universes, placeholder)), ['8:0']);
  assert.deepEqual(refused(build(unused, universes)), ['7:31', '8:0']);
  assert.deepEqual(refused(build(unused, universes, placeholder)), ['7:31', '8:0']);
  // The clean control: only the expected placeholder, at the theorem's name or at its `sorry`.
  assert.deepEqual(refused(build(placeholder), fixture('CleanDraft')), []);
  // At the `sorry` itself, and in an older Lean's quoting.
  assert.deepEqual(refused(build('warning: ././Draft.lean:11:2: declaration uses `sorry`'), fixture('CleanDraft')), []);
  assert.deepEqual(refused(build("warning: ././Draft.lean:10:8: declaration uses 'sorry'"), fixture('CleanDraft')), []);
  // Another file's warnings are its own: only the statement's file is the approved module.
  assert.deepEqual(refused(build('warning: ././Other.lean:1:0: unused variable `x`')), []);
});

test('CH-125753: another warning on the main theorem, and another declaration’s sorry, are refused', () => {
  const helper = draft.replace('theorem claim', 'theorem helper : True := by\n  sorry\n\ntheorem claim');
  // The helper's `sorry` (line 10) is not the placeholder; the main theorem's (now line 13) is.
  assert.deepEqual(
    refused(
      build(
        'warning: ././Draft.lean:10:8: declaration uses `sorry`',
        'warning: ././Draft.lean:13:8: declaration uses `sorry`'
      ),
      helper
    ),
    ['10:8']
  );
  // A warning on the main theorem other than its placeholder counts.
  assert.deepEqual(
    refused(build('warning: ././Draft.lean:10:0: this tactic is never executed', placeholder), fixture('CleanDraft')),
    ['10:0']
  );
  // A sibling indented under a namespace ends the main theorem's command: its own `sorry` still counts.
  const indented = [
    'namespace Probe',
    '  theorem claim : True := by',
    '    sorry',
    '  theorem helper : True := by',
    '    sorry',
    'end Probe',
    '',
  ].join('\n');
  assert.deepEqual(
    refusedStatementWarnings(
      indented,
      'Draft.lean',
      'Probe.claim',
      leanWarnings(
        build(
          'warning: ././Draft.lean:2:10: declaration uses `sorry`',
          'warning: ././Draft.lean:4:10: declaration uses `sorry`'
        )
      )
    ).map(({ line }) => line),
    [4]
  );
  // Two namespaces can each have a `claim`: either may be the main theorem, so neither placeholder counts.
  const twice = [
    'namespace Probe',
    '  theorem claim : True := by',
    '    sorry',
    'end Probe',
    'namespace Other',
    'theorem claim : True := trivial',
    'end Other',
    '',
  ].join('\n');
  assert.deepEqual(
    refusedStatementWarnings(
      twice,
      'Draft.lean',
      'Probe.claim',
      leanWarnings(build('warning: ././Draft.lean:2:10: declaration uses `sorry`'))
    ),
    []
  );
});

test('CH-125753: the main theorem ends where another declaration starts, and its namespace names it', () => {
  const at = (text: string, declaration: string, ...positions: string[]) =>
    refusedStatementWarnings(
      text,
      'Draft.lean',
      declaration,
      leanWarnings(build(...positions.map((p) => 'warning: ././Draft.lean:' + p + ': declaration uses `sorry`')))
    ).map(({ line, column }) => line + ':' + column);
  // Lean accepts a following declaration at any indentation; its `sorry` is its own.
  const indented = 'theorem claim : True := by sorry\n  def unfinished : Nat := by sorry\n';
  assert.deepEqual(at(indented, 'claim', '1:8', '2:6'), ['2:6']);
  // Two theorems named `claim` in two namespaces: only the declaration's own placeholder is expected.
  const two = [
    'namespace Foo',
    'theorem claim : True := by sorry',
    'end Foo',
    'namespace Bar',
    'theorem claim : True := by sorry',
    'end Bar',
    '',
  ].join('\n');
  assert.deepEqual(at(two, 'Foo.claim', '2:8', '5:8'), ['5:8']);
  assert.deepEqual(at(two, 'Bar.claim', '2:8', '5:8'), ['2:8']);
});

test('CH-125753: after approval, a helper theorem’s proof may absorb a warning about its binders; a definition’s may not', () => {
  const helper = draft.replace('theorem claim', 'theorem helper (n : Nat) : True := by trivial\n\ntheorem claim');
  const binder = 'warning: ././Draft.lean:10:16: Variable name `n` is not explicitly referenced.';
  // A proof round may change the helper's proof to use `n`; a new draft renames it before approval.
  assert.deepEqual(refused(build(binder), helper, true), []);
  assert.deepEqual(refused(build(binder), helper), ['10:16']);
  // A definition's binder is part of what was approved, even when its value is a tactic proof.
  const definition = draft.replace('theorem claim', 'def two (n : Nat) : Nat := by exact 2\n\ntheorem claim');
  assert.deepEqual(refused(build(binder.replace(':16:', ':8:')), definition, true), ['10:8']);
});

test('CH-125753: a placeholder with no theorem of the declaration’s name to place it in is not refused', () => {
  // Lean accepted it, and the expected placeholder cannot be told from another: the guard's own fallback.
  assert.deepEqual(refused(build(placeholder), draft.replace('theorem claim', 'theorem other')), []);
  const inline = draft.replace(
    'theorem claim : True := by\n  sorry',
    'set_option maxRecDepth 2000 in theorem claim : True := by sorry'
  );
  assert.deepEqual(refused(build('warning: ././Draft.lean:10:42: declaration uses `sorry`'), inline), []);
  // The other warnings still count.
  assert.deepEqual(refused(build(unused, placeholder), inline), ['7:31']);
  // An absolute file name counts only when it ends in the statement's own file.
  assert.deepEqual(refused(build('warning: /tmp/p/Draft.lean:8:0: x', 'warning: /tmp/p/OtherDraft.lean:8:0: x')), [
    '8:0',
  ]);
});

test('CH-125753: an approved statement leaves warnings in definitions’ tactic proofs to the proof rounds', () => {
  const tactic = draft.replace(
    'abbrev Pair.{v,w} := Type v × Type w',
    'def two : Nat := by\n  have unused : 1 = 1 := rfl\n  exact 2'
  );
  const inProof = 'warning: ././Draft.lean:9:7: unused variable `unused`';
  // A new draft fixes it before approval; an approved one may fix it in a proof round (the guard allows it there).
  assert.deepEqual(refused(build(unused, inProof), tactic), ['7:31', '9:7']);
  assert.deepEqual(refused(build(unused, inProof), tactic, true), ['7:31']);
  // The definitions themselves cannot change after approval: both handoff warnings stay refused.
  assert.deepEqual(refused(build(unused, universes, placeholder), draft, true), ['7:31', '8:0']);
  // An approved file the source guard cannot lay out has no guarded text to hold a round to: a theorem from existing
  // Lean that is already proved, whose proof a round may change to fix its warning.
  assert.deepEqual(refused(build(unused), draft.replace('theorem claim', 'theorem other'), true), []);
  const proved = draft.replace('by\n  sorry', 'by simp [Nat.add_comm]');
  assert.deepEqual(
    refused(
      build(unused, 'warning: ././Draft.lean:10:27: This simp argument is unused:\n  Nat.add_comm'),
      proved,
      true
    ),
    []
  );
  assert.deepEqual(refused(build(unused), proved), ['7:31']);
});

test('CH-125753: the warnings are checked in the module form that is reviewed and frozen, and shown in the drafted file', () => {
  // A legacy header: the client converts it to the module form every proof round starts from, shifting lines.
  const legacy =
    'import Mathlib.Data.Nat.Basic\n\ndef bad (n : Nat) : Nat := 0\n\ntheorem claim : True := by\n  sorry\n';
  const prepared = proofMainSource(legacy);
  assert.notEqual(prepared, legacy);
  const at = (text: string, needle: string) => text.slice(0, text.indexOf(needle)).split('\n').length;
  const line = at(prepared, 'def bad');
  const output = build(
    'warning: ././Main.lean:' + line + ':8: Variable name `n` is not explicitly referenced.',
    'warning: ././Main.lean:' + at(prepared, 'theorem claim') + ':8: declaration uses `sorry`'
  );
  const warnings = refusedStatementWarnings(prepared, 'Main.lean', 'claim', leanWarnings(output));
  assert.deepEqual(
    warnings.map((warning) => warning.line),
    [line]
  );
  // The formalizer's check names the position in the file it wrote.
  const diagnostics = statementCheckDiagnostics(
    new VerificationWarningsError(warnings, []),
    new Set(['Main.lean']),
    (_file, l, column) => moduleSourcePosition(legacy, l, column)
  );
  assert.deepEqual(
    diagnostics.map(({ file, line, column }) => [file, line, column]),
    [['Main.lean', at(legacy, 'def bad'), 8]]
  );
  assert.match(
    diagnostics[0]!.message,
    /^warning: Variable name `n` is not explicitly referenced\. The final proof build refuses every warning/
  );
  // Staging may rename the drafter's module: the diagnostic names the file the drafter wrote.
  const renamed = statementCheckDiagnostics(
    new VerificationWarningsError([{ ...warnings[0]!, file: 'ColdHarvestStatement1.lean' }], []),
    new Set(['ColdHarvestStatement1.lean']),
    (_file, l, column) => moduleSourcePosition(legacy, l, column),
    (file) => (file === 'ColdHarvestStatement1.lean' ? 'Main.lean' : file)
  );
  assert.deepEqual(
    renamed.map(({ file, line }) => [file, line]),
    [['Main.lean', at(legacy, 'def bad')]]
  );
});

test('CH-125753: the refusal names no compiler text; the terminal shows at most six warnings', () => {
  const warnings: LeanWarning[] = Array.from({ length: 8 }, (_, index) => ({
    file: 'CH/Main.lean',
    line: index + 3,
    column: 0,
    message: 'unused variable `x' + index + '`',
  }));
  const error = new VerificationWarningsError(warnings, []);
  assert.equal(
    error.message,
    'Lean reported 8 warnings in the statement file (the first at CH/Main.lean:3), and the final proof build refuses every warning.'
  );
  assert.doesNotMatch(error.message, /unused/);
  const lines = statementWarningLines(warnings);
  assert.deepEqual(lines.slice(0, 2), [
    '  CH/Main.lean:3:0: unused variable `x0`',
    '  CH/Main.lean:4:0: unused variable `x1`',
  ]);
  assert.equal(lines.at(-1), '  … and 2 more');
  assert.equal(lines.length, 7);
});

test('CH-125753: the source guard keeps its three outcomes on the handoff fixtures', () => {
  const check = (approved: string, proof: string) =>
    approvedMainFindings(fixture(approved), fixture(proof), 'Probe.claim', 'Example.lean');
  assert.deepEqual(check('Draft', 'Proof'), []);
  // The warnings sit in approved definitions: fixing them there is a change the guard refuses.
  const findings = check('Draft', 'CleanProof');
  assert.ok(findings?.length);
  assert.match(findings.join('\n'), /abbrev Arrows, abbrev Pair/);
  assert.deepEqual(check('CleanDraft', 'CleanProof'), []);
});
