import { verificationTypeDigest } from '@coldharvest/contracts/go-v2';
import { readVerificationRestatement, restatementRefusal } from '../src/launch/verification-checker.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { canonicalTransportJson } from '@coldharvest/contracts/go-v2';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkVerificationProject,
  verificationProjectFiles,
  freezeVerificationType,
  preferredDisplayInspection,
  withVerificationDraft,
  onlyStagedModulesCompiled,
  leanModuleHeader,
  VerificationDraftError,
  VerificationDisplayLimitError,
  stoppedOnCheckerLimits,
  type VerificationLocalResult,
} from '../src/launch/verification-checker.ts';
import {
  runVerificationSandbox,
  verificationAuditDiagnostics,
  verificationAuditOutput,
  verificationCommandOutcome,
  replayRecord,
  verificationCommandRetryable,
  verificationCommandStop,
  verificationRunCopy,
  verificationUnavailableReason,
  unavailableBecause,
  processReason,
  leanActionTimeoutMs,
  proofBuildLimits,
  publicationAuditTimeoutMs,
  buildLimitCause,
  verificationBuildTimeoutMs,
  verificationProcessLimits,
  verificationProofBuildTimeoutMs,
  type LeanAction,
  type VerificationCommandRun,
} from '../src/launch/verification-runner.ts';
import { publicationReplayScope } from '../src/launch/publish/replay-limits.ts';
import { withLibraryDefinitions } from '../src/launch/verification-backtranslation.ts';
import { latestRecheck } from '../src/launch/publish/evidence.ts';
import { checkerLimitsRecheck, moduleFormRecheck, typeMatchRecheck } from '../src/launch/verification-proof.ts';
import {
  assertVerificationSourceInventory,
  auditVerificationSource,
  forbiddenSourceCause,
  verificationModuleName,
  captureVerificationSources,
  VerificationSourceTreeError,
} from '../src/launch/verification-snapshot.ts';
import { ensureVerificationToolchain, type VerificationToolchain } from '../src/launch/verification-toolchain.ts';
import { publicationReplayDiagnostics, publicationReplayStop } from '../src/launch/publish/replay.ts';
import { stageVerificationStatement } from '../src/launch/verification-inputs.ts';

test('Lean sources reject reserved roots and paths that alias under case or normalization', () => {
  for (const root of ['init', 'lEaN', 'lake', 'STD', 'mathlib', 'mathlibtest', 'qq'])
    assert.throws(() => verificationModuleName(root + '/Probe.lean'), VerificationSourceTreeError);
  for (const paths of [
    ['Cafe\u0301.lean', 'Café.lean'],
    ['Proof.lean', 'proof.lean'],
    ['Theory/A.lean', 'theory/B.lean'],
  ])
    assert.throws(
      () => assertVerificationSourceInventory(paths.map((relativePath) => ({ relativePath, byteLength: 1 }))),
      /colliding paths/
    );
  assert.equal(verificationModuleName('Café.lean'), 'Café');
});

test('a drafted statement moves to its own module when a parent path would alias', async (t) => {
  const { leanPath, scratchRoot } = await fixture(t);
  await fs.mkdir(path.join(leanPath, 'Theory'));
  await fs.writeFile(path.join(leanPath, 'Theory', 'A.lean'), 'def a := 1\n');
  const previous = await captureVerificationSources(leanPath);
  const { relativePath, sources } = await stageVerificationStatement(scratchRoot, previous, {
    relativePath: 'theory/B.lean',
    bytes: Buffer.from('theorem b : True := by sorry\n'),
    declaration: 'b',
  });
  assert.equal(relativePath, 'ColdHarvestStatement1.lean');
  assert.deepEqual(
    sources.map(({ relativePath }) => relativePath),
    [relativePath, 'Theory/A.lean']
  );
  const alias = await stageVerificationStatement(scratchRoot, previous, {
    relativePath: 'verification.lean',
    bytes: Buffer.from('theorem b : True := by sorry\n'),
    declaration: 'b',
  });
  assert.equal(alias.relativePath, 'ColdHarvestStatement1.lean');
  await assert.rejects(
    stageVerificationStatement(scratchRoot, [previous[0]!, { ...previous[0]!, relativePath: 'theory/B.lean' }], {
      relativePath: 'Main.lean',
      bytes: Buffer.from(''),
      declaration: 'b',
    }),
    /colliding paths/
  );
});

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'verification-checker-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const leanPath = path.join(root, 'lean');
  const scratchRoot = path.join(root, 'scratch');
  await fs.mkdir(leanPath, { mode: 0o700 });
  await fs.mkdir(scratchRoot, { mode: 0o700 });
  return { root, leanPath, scratchRoot };
}

test('source audit and snapshot retain exact bytes and refuse files reached through links', async (t) => {
  const { root, leanPath } = await fixture(t);
  const script = Buffer.from(
    'module\n/- sorry /- axiom -/ -/\n#check "sorry"\ntheorem exampleTheorem : True := trivial\n'
  );
  const main = path.join(leanPath, 'Main.lean');
  await fs.writeFile(main, script);
  assert.equal(auditVerificationSource(script).forbidden, null);
  assert.deepEqual(
    (await captureVerificationSources(leanPath)).map(({ bytes }) => bytes),
    [script]
  );
  for (const forbidden of [
    'sorry',
    'admit',
    'axiom',
    'unsafe',
    'extern',
    'implemented_by',
    'run_elab',
    'run_meta',
    'by_elab',
    'run_conv',
    'simproc',
    'grind_propagator',
    'register_option',
    'declare_syntax_cat',
    'macro',
  ]) {
    assert.equal(auditVerificationSource(Buffer.from(forbidden)).forbidden, forbidden);
  }
  assert.equal(
    auditVerificationSource(Buffer.from('def sample := "{value}"')).forbidden,
    'unsupported string or comment syntax'
  );
  assert.equal(auditVerificationSource(Buffer.from('theorem t : True := by sorry'), true).forbidden, null);
  const native = Buffer.from('theorem t : (List.range 3).length = 3 := by native_decide');
  assert.equal(auditVerificationSource(native, true).forbidden, 'native_decide');
  assert.equal(auditVerificationSource(native).forbidden, null);
  assert.equal(auditVerificationSource(Buffer.from('example : 1 = 1 := by decide +native'), true).forbidden, 'native');
  assert.equal(auditVerificationSource(Buffer.from('theorem t : True := «sorryAx» _ false')).forbidden, 'sorryAx');
  assert.equal(auditVerificationSource(Buffer.from('def «my value» : Nat := 1')).forbidden, null);
  assert.equal(auditVerificationSource(Buffer.from('example : Nat := eval% 2 + 2')).forbidden, 'eval%');
  const cardinality = 'open Finset in\ntheorem t (s : Finset Nat) : #s = s.card := rfl\nexample := #v[1, 2]';
  assert.equal(auditVerificationSource(Buffer.from(cardinality)).forbidden, null);
  for (const command of ['#eval 1', 'theorem t : True := trivial #exit', '# eval 1', '#guard_msgs in'])
    assert.notEqual(auditVerificationSource(Buffer.from(command)).forbidden, null, command);
  assert.equal(auditVerificationSource(Buffer.from('example := Polynomial.eval 0 p')).forbidden, null);
  const started = performance.now();
  assert.equal(
    auditVerificationSource(Buffer.from('«'.repeat(200_000))).forbidden,
    'unsupported string or comment syntax'
  );
  assert.ok(performance.now() - started < 2_000);
  const identifierRun = performance.now();
  assert.equal(auditVerificationSource(Buffer.from('def x := ' + 'a'.repeat(200_000))).forbidden, null);
  assert.ok(performance.now() - identifierRun < 2_000);
  assert.equal(
    auditVerificationSource(Buffer.from('example := s!"{1}"')).forbidden,
    'unsupported string or comment syntax'
  );
  const escapedQuotes = performance.now();
  assert.equal(
    auditVerificationSource(Buffer.from('"' + '\\"'.repeat(200_000))).forbidden,
    'unsupported string or comment syntax'
  );
  assert.ok(performance.now() - escapedQuotes < 2_000);
  for (const [source, forbidden] of [
    ['def T := Natᵒᵈrun_cmd pure ()', 'run_cmd'],
    // Verify V3: a proof may declare an instance; a statement draft may not (below).
    ['def s : Set Nat := ∅ᶜinstance : Inhabited Nat := ⟨1⟩', null],
    ['example := Natᵒᵈeval% 1', 'eval%'],
    ['#evalx 1', '#evalx'],
    ['@[ simp] theorem t : True := trivial', null],
    ['@[\n  expose] public def d := 1', null],
    ['@[ simp, instance] theorem t : True := trivial', 'attribute'],
    ['def xrun_cmd := 1\ndef stopping := 2', null],
    ['1axiom', 'axiom'],
    ['!macro', 'macro'],
    ['42?run_meta', 'run_meta'],
    ['1.2e+4eval%', 'eval%'],
    ['0x1_fmacro', 'macro'],
    ['0b10_01unsafe', 'unsafe'],
    ["def label1axiom := 0o17\ndef label!macro := 1.2e+4\ndef label'run_meta := 0xface", null],
    ['def a : List Char := [\'😀\',\'"\']\nrun_cmd pure ()\ndef b := "x" -- "', 'run_cmd'],
    [
      "theorem t : True := by\n  have _f := λ'\"' => 1\n  axiom bad : False\n  have _g := λ'\"' => 2\n  trivial",
      'axiom',
    ],
    ["def α' := 1\ndef x₁' := α'\ndef q := '\"'\ndef p := ' '", null],
    ['def s := "a \\" -- not a comment"\ndef t := 1 -- "', null],
  ] as const)
    assert.equal(auditVerificationSource(Buffer.from(source)).forbidden, forbidden, source);
  // A statement draft keeps the instance ban: there, a canonical instance is elided from the approved display.
  const drafted = auditVerificationSource(Buffer.from('module\ninstance : Inhabited Nat := ⟨1⟩\n'), true);
  assert.deepEqual([drafted.forbidden, drafted.line], ['instance', 2]);
  assert.match(drafted.hint!, /haveI, letI or inferInstanceAs/);
  assert.equal(auditVerificationSource(Buffer.from('module\ninstance : Inhabited Nat := ⟨1⟩\n')).forbidden, null);
  const outside = path.join(root, 'outside.lean');
  await fs.writeFile(outside, 'def outside := True\n');
  await fs.symlink(outside, path.join(leanPath, 'Linked.lean'));
  await assert.rejects(captureVerificationSources(leanPath), VerificationSourceTreeError);
  await fs.rm(path.join(leanPath, 'Linked.lean'));
  await fs.writeFile(path.join(leanPath, 'Proof-2.lean'), '');
  await assert.rejects(captureVerificationSources(leanPath), VerificationSourceTreeError);
  await assert.rejects(
    captureVerificationSources(path.join(root, 'missing')),
    (error) => !(error instanceof VerificationSourceTreeError)
  );
});

test('only the staged modules may have compiled files in the project build', async (t) => {
  const { root } = await fixture(t);
  const build = path.join(root, 'lib');
  await fs.mkdir(path.join(build, 'Sub'), { recursive: true });
  for (const name of ['Main.olean', 'Main.olean.hash', 'Main.ilean', 'Main.trace', 'Sub/Helper.olean.private'])
    await fs.writeFile(path.join(build, name), '');
  const sources = ['Main.lean', 'Sub/Helper.lean', 'Verification.lean'].map((relativePath) => ({
    relativePath,
    module: relativePath.slice(0, -5).replace('/', '.'),
    bytes: Buffer.from(relativePath === 'Sub/Helper.lean' ? '/- a /- nested -/ note -/\n-- line\nmodule\n' : ''),
    sha256: '',
  }));
  assert.equal(await onlyStagedModulesCompiled(build, sources), true);
  // V2: a split part of a file outside the module system is refused (the replay would read it, the audit not).
  await fs.writeFile(path.join(build, 'Main.olean.private'), '');
  assert.equal(await onlyStagedModulesCompiled(build, sources), false);
  await fs.rm(path.join(build, 'Main.olean.private'));
  const alias = path.join(root, 'build-alias');
  await fs.symlink(build, alias);
  assert.equal(await onlyStagedModulesCompiled(alias, sources), false);
  await fs.mkdir(path.join(build, 'Std'));
  await fs.writeFile(path.join(build, 'Std', 'Extra.olean'), '');
  assert.equal(await onlyStagedModulesCompiled(build, sources), false);
  await fs.rm(path.join(build, 'Std'), { recursive: true });
  await fs.writeFile(path.join(build, 'Other.olean'), '');
  assert.equal(await onlyStagedModulesCompiled(build, sources), false);
});

test('V2: a module-system header is found after whitespace and nested comments', () => {
  for (const [text, split] of [
    ['module\nimport Mathlib\n', true],
    ['  -- a note\n/- outer /- inner -/ still -/\nmodule\n', true],
    ['import Mathlib\nmodule\n', false],
    ['modules := 1\n', false],
    ['/- unterminated module', false],
    ['', false],
  ] as const)
    assert.equal(leanModuleHeader(Buffer.from(text)), split, text);
});

test('a reserved local name reports its first source line before later attributes and hash commands', () => {
  const source = [
    '-- instance and constant here are comments',
    'example : True := by',
    '  have constant : True := trivial',
    '  exact constant',
    '@[instance] def later := 1',
    '#eval 1',
  ].join('\n');
  const found = auditVerificationSource(Buffer.from(source));
  assert.equal(found.forbidden, 'constant');
  assert.equal(found.line, 3);
  assert.match(found.hint!, /local declaration, rename it/);
  assert.equal(auditVerificationSource(Buffer.from('def constant := 1\n/- unclosed')).forbidden, 'constant');
  const longName = auditVerificationSource(Buffer.from('def register_' + 'x'.repeat(2500) + ' := 1'));
  assert.match(longName.forbidden!, /^register_x+…$/u);
  assert.ok(longName.forbidden!.length <= 128);
  assert.match(auditVerificationSource(Buffer.from('theorem t : True := by admit'), true).hint!, /Use sorry/);
  for (const [text, hint] of [
    ['example : True := by sorry', 'Replace the placeholder with a proof'],
    ['attribute [instance] foo', 'use haveI, letI or inferInstanceAs'],
    ['@[ext] def x := 1', 'Remove @[ext]: only the @[simp] and @[expose] attributes are supported.'],
    ['#eval 1', 'Remove this command'],
    ['example := eval% 2', 'ordinary Lean term'],
    ['example := "a{b}"', 'Check delimiters'],
  ] as const) {
    const audit = auditVerificationSource(Buffer.from(text));
    assert.ok(audit.hint, text);
    assert.ok(audit.hint.includes(hint), text);
    assert.doesNotMatch(audit.hint, /rename/i);
  }
  assert.equal(auditVerificationSource(Buffer.from('-- comment\nexample := "unclosed')).line, 2);
});

test('#179 (CH-55329): a refused attribute is named as written, with the supported ones and what to do instead', () => {
  const cause = (text: string, statement = false) => {
    const audit = auditVerificationSource(Buffer.from(text), statement);
    assert.equal(audit.forbidden, 'attribute', text);
    return forbiddenSourceCause('Main.lean', audit);
  };
  const ext = cause('theorem a : True := trivial\n\n@[ext]\nstructure Block where\n  x : Nat\n');
  assert.match(
    ext,
    /^Main\.lean:3: Forbidden Lean source mechanism: attribute\. Remove @\[ext\]: only the @\[simp\] and @\[expose\] attributes are supported\. Instead of @\[ext\], state the extensionality lemma as an ordinary theorem whose conclusion is the equality /u
  );
  assert.doesNotMatch(ext, /typeclass|instance/u);
  // Within a list, with arguments, or as a command; a statement draft is told the same.
  assert.match(
    cause('@[simp,  ext 100] theorem t : True := trivial'),
    /Remove ext 100 from @\[simp, ext 100\]: only the @\[simp\] and @\[expose\] attributes are supported\. Instead of @\[ext\]/u
  );
  // Only the unsupported items of a list are named for removal.
  assert.equal(
    cause('@[simp, to_additive (attr := simp)] def x := 1'),
    'Main.lean:1: Forbidden Lean source mechanism: attribute. Remove to_additive (attr := simp) from @[simp, to_additive (attr := simp)]: only the @[simp] and @[expose] attributes are supported.'
  );
  // The command is refused whatever it names: all of it is removed.
  assert.match(
    cause('attribute [local ext] Block', true),
    /Remove the command attribute \[local ext\]: only the @\[simp\] and @\[expose\] attributes are supported, written on a declaration\. Instead of @\[ext\]/u
  );
  assert.equal(
    cause('attribute [simp] f'),
    'Main.lean:1: Forbidden Lean source mechanism: attribute. Remove the command attribute [simp]: only the @[simp] and @[expose] attributes are supported, written on a declaration.'
  );
  // Supported attributes in one list are written apart; a closing bracket inside an argument, or a word in a comment,
  // is read as Lean reads it.
  assert.equal(
    cause('@[simp, expose] def f := 1'),
    'Main.lean:1: Forbidden Lean source mechanism: attribute. Write @[simp, expose] as @[simp] @[expose]: only the @[simp] and @[expose] attributes are supported, each in its own @[…].'
  );
  assert.equal(
    cause('@[simp, aesop (rule_sets := [Foo])] def f := 1'),
    'Main.lean:1: Forbidden Lean source mechanism: attribute. Remove aesop (rule_sets := [Foo]) from @[simp, aesop (rule_sets := [Foo])]: only the @[simp] and @[expose] attributes are supported.'
  );
  assert.equal(
    cause('@[simp /- ext -/, aesop] def f := 1'),
    'Main.lean:1: Forbidden Lean source mechanism: attribute. Remove aesop from @[simp /- ext -/, aesop]: only the @[simp] and @[expose] attributes are supported.'
  );
  // `ext` must be the attribute, not part of another name.
  assert.equal(
    cause('@[extensible] def x := 1'),
    'Main.lean:1: Forbidden Lean source mechanism: attribute. Remove @[extensible]: only the @[simp] and @[expose] attributes are supported.'
  );
  // An instance keeps its typeclass advice, which depends on the kind of file.
  assert.match(
    cause('attribute [instance] foo'),
    /Remove the command attribute \[instance\]: .* Declare a typeclass instance with instance,/u
  );
  assert.match(
    cause('@[instance] def i := 1', true),
    /Remove @\[instance\]: .* use haveI, letI or inferInstanceAs inside the proof\.$/u
  );
  // One that cannot be shown whole is not quoted.
  assert.match(
    cause('@[simp, ' + 'a'.repeat(200) + '] def x := 1'),
    /attribute\. Remove the unsupported attribute: only the @\[simp\]/u
  );
});

test('the source audit handles nested Lean comments with a bounded forward scan', () => {
  const starts = '/- '.repeat(40000);
  const ends = '-/ '.repeat(40000);
  const before = performance.now();
  const clean = auditVerificationSource(Buffer.from(starts + '#eval example ' + ends + '\ndef value := 1\n'));
  assert.equal(clean.forbidden, null);
  assert.match(clean.code, /def value := 1/);
  assert.ok(performance.now() - before < 2500);
  assert.match(auditVerificationSource(Buffer.from('/- /-')).forbidden ?? '', /comment syntax/);
});

test('the source audit separates numeric character literals and Lean documentation delimiters', () => {
  const char = String.fromCharCode(39, 34, 39);
  const source = 'def token := 2' + char + '\n' + '/--/ documentation text -/\ndef sentinel := 7\n';
  const audited = auditVerificationSource(Buffer.from(source));
  assert.equal(audited.forbidden, null);
  assert.match(audited.code, /^def token := 2 +\n +\ndef sentinel := 7\n$/);
});

test('V2: the kernel replay names every project module, within the receipt argument limit', () => {
  const modules = (count: number) => Array.from({ length: count }, (_, index) => 'Project.M' + index);
  assert.deepEqual(replayRecord(['Main', 'Verification']), ['/lean/bin/leanchecker', 'Main', 'Verification']);
  assert.deepEqual(replayRecord(modules(47)), ['/lean/bin/leanchecker', ...modules(47)]);
  const long = replayRecord(modules(60));
  assert.equal(long.length, 48);
  assert.deepEqual(long.slice(0, 47), ['/lean/bin/leanchecker', ...modules(46)]);
  assert.equal(long.at(-1), '(and 14 more project modules)');
});

test('CH-55532: an unavailable command says why, in fixed text only', () => {
  const run = (stderr: string, extra: object = {}) => ({
    args: ['/private/path/lean'],
    stdout: '',
    stderr,
    outcome: 'unavailable' as const,
    exitCode: null,
    outputLimited: false,
    ...extra,
  });
  // The client's own diagnostic lines name the stage; nothing else from stderr is repeated.
  const noise = 'error at /Users/someone/secret/Main.lean: token sk-SYNTHETIC\n';
  for (const [stderr, reason] of [
    ['ColdHarvest macOS solve job failed during footprint sampling.', 'the macOS job failed during footprint sampling'],
    ['ColdHarvest macOS solve job failed during admission.', 'the macOS job failed during admission'],
    ['ColdHarvest macOS solve job failed during disk sampling.', 'the macOS job failed during disk sampling'],
    ['ColdHarvest macOS solve job failed during exit reporting.', 'the macOS job failed during exit reporting'],
    ['ColdHarvest macOS solve job failed during teardown.', 'the macOS job failed during teardown'],
    [
      'ColdHarvest could not start or confirm cleanup of the macOS solve job.',
      'the macOS job could not start or confirm its cleanup',
    ],
    ['sandbox-exec: sandbox_apply: Operation not permitted', 'the macOS sandbox refused to run it'],
    ['bwrap: Creating new namespace failed', 'Bubblewrap refused to run it'],
    ['Failed to connect to bus: No medium found', 'its memory scope could not be started'],
  ]) {
    assert.equal(verificationUnavailableReason(run(noise + stderr + '\n' + noise)), reason, stderr);
    assert.equal(
      verificationCommandStop('Lean statement inspection', run(noise + stderr)),
      'Lean statement inspection unavailable: ' + reason + '.'
    );
  }
  // The controller's line can follow a child's unfinished line; a stage outside the fixed set, or text after the line,
  // is not a stage.
  assert.equal(
    verificationUnavailableReason(run('partial outputColdHarvest macOS solve job failed during teardown.')),
    'the macOS job failed during teardown'
  );
  for (const stderr of [
    'ColdHarvest macOS solve job failed during /Users/x.',
    'ColdHarvest macOS solve job failed during footprint sampling. /Users/x',
  ])
    assert.equal(verificationUnavailableReason(run(stderr)), 'no cause was reported', stderr);
  assert.equal(
    verificationUnavailableReason(run('', { outputLimited: true })),
    'its output exceeded the evidence bound'
  );
  assert.equal(verificationUnavailableReason(run(noise)), 'no cause was reported');
  // The reason the runner recorded follows a copy of the run (the kernel replay copies its last run), and only then.
  const recorded = unavailableBecause(run(''), 'its process could not be confirmed stopped');
  assert.equal(
    verificationCommandStop('Lean kernel replay', verificationRunCopy({ ...recorded, stdout: 'all' }, recorded)),
    'Lean kernel replay unavailable: its process could not be confirmed stopped.'
  );
  assert.equal(verificationUnavailableReason({ ...recorded }), 'no cause was reported');
  assert.equal(verificationUnavailableReason(verificationRunCopy(run(''), run(''))), 'no cause was reported');
  // A finished process's own state names the reason.
  const child = { localProcessStopped: true, macControlFailed: false, failure: null, exitSignal: null, exitCode: null };
  for (const [state, reason] of [
    [{ localProcessStopped: false }, 'its process could not be confirmed stopped'],
    [{ macControlFailed: true }, 'the macOS job reported a control failure'],
    [{ failure: 'missing_binary' }, 'its sandbox or Lean program could not be started'],
    [{ failure: 'output_limit' }, 'its output exceeded the evidence bound'],
    [{ failure: 'transport' }, 'its process failed (transport)'],
    [{ exitSignal: 'SIGSEGV' }, 'Lean ended by SIGSEGV'],
    [{ exitCode: 134 }, 'Lean ended by SIGABRT'],
    [{ exitCode: 1 }, 'no cause was reported'],
  ] as const)
    assert.equal(processReason({ ...child, ...state } as never), reason, JSON.stringify(state));
  // Other outcomes keep their wording.
  for (const outcome of ['exited', 'timeout', 'oom', 'interrupted'] as const) {
    assert.equal(verificationUnavailableReason({ ...run(''), outcome }), null, outcome);
    assert.equal(verificationCommandStop('Lean build', { ...run(''), outcome }), 'Lean build ' + outcome + '.');
    // The macOS guard measures the volume, so the stop names the likely other writer and asks to let it finish.
    assert.match(
      verificationCommandStop('Lean build', { ...run(''), outcome: 'unavailable', diskLimit: 'growth' }),
      /^Lean checking paused: more than 2 GiB was written to this disk while it ran, often by another program \(for example another coldharvest run\)\. Let that finish first\.$/
    );
  }
  assert.equal(
    verificationCommandStop('Lean build', run('', { diskLimit: 'free_space' })),
    'The verification volume ran below 4 GiB free. Free space before retrying.'
  );
});

test('signal-killed and resource-limited sandbox commands are not proof failures', () => {
  const run = { aborted: false, timedOut: false, failed: false, stderr: '' };
  assert.equal(verificationCommandOutcome({ ...run, exitCode: 1 }), 'exited');
  assert.equal(verificationCommandOutcome({ ...run, exitCode: 137 }), 'oom');
  assert.equal(verificationCommandOutcome({ ...run, exitCode: 134 }), 'unavailable');
  assert.equal(verificationCommandOutcome({ ...run, exitCode: 1, stderr: 'std::bad_alloc' }), 'oom');
  assert.equal(verificationCommandOutcome({ ...run, exitCode: 0, aborted: true }), 'interrupted');
  // V2: a memory scope that systemd-run could not start never ran Lean; that is not a failed replay.
  for (const stderr of [
    'Failed to start transient scope unit: Unit ch.scope already exists.',
    'Failed to connect to bus: No medium found',
  ])
    assert.equal(verificationCommandOutcome({ ...run, exitCode: 1, stderr }), 'unavailable', stderr);
  assert.equal(verificationCommandOutcome({ ...run, exitCode: null, timedOut: true }), 'timeout');
  const observation = { args: ['lean'], stdout: '', stderr: '', exitCode: null, outputLimited: false };
  for (const outcome of ['oom', 'timeout'] as const)
    assert.equal(verificationCommandRetryable({ ...observation, outcome }), false);
  for (const outcome of ['interrupted', 'unavailable'] as const)
    assert.equal(verificationCommandRetryable({ ...observation, outcome }), true);
  assert.equal(verificationCommandRetryable({ ...observation, outcome: 'unavailable', outputLimited: true }), false);
});

test('optional display outcomes retain the known refusal and chronological commands', () => {
  const run = {
    args: ['qualified'],
    stdout: '',
    stderr: '',
    exitCode: 1,
    outputLimited: false,
    outcome: 'exited' as const,
  };
  const full = {
    run,
    report: null,
    displayLimited: true,
    cause:
      'The complete Lean type cannot be displayed within the statement limit (90000 UTF-16 code units, limit 65536).',
  };
  for (const outcome of ['exited', 'oom', 'timeout', 'unavailable', 'interrupted'] as const) {
    const concise = { run: { ...run, args: ['elided'], outcome }, report: null };
    const result = preferredDisplayInspection(full, concise, false);
    assert.equal(result.cause, ['unavailable', 'interrupted'].includes(outcome) ? undefined : full.cause);
    assert.deepEqual(result.displayRuns, [full.run, concise.run]);
  }
  const table = {
    run: { ...run, args: ['elided'] },
    report: null,
    displayLimited: true,
    cause: 'The exact Lean type representation exceeds its size limit.',
  };
  assert.equal(preferredDisplayInspection(full, table, false).cause, table.cause);
  const canceled = { run: { ...run, args: ['elided'], outcome: 'interrupted' as const }, report: null };
  assert.equal(preferredDisplayInspection(full, canceled, true, true).cause, undefined);
  assert.equal(preferredDisplayInspection(full, canceled, false, true).cause, full.cause);
  const citation = {
    run: { ...run, args: ['elided'] },
    report: null,
    cause: 'A cited binder position is outside the theorem or occurs twice.',
  };
  assert.equal(preferredDisplayInspection(full, citation, false).cause, citation.cause);
});

test('bounded instance synthesis leaves a failed slot explicit and reconstructs the type', {
  skip: !process.env.COLDHARVEST_TEST_LEAN_ROOT,
  timeout: 240_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: process.env.COLDHARVEST_TEST_LEAN_ROOT!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const { root } = await fixture(t);
  const driver = await fs.readFile(new URL('../src/launch/verification-audit.lean', import.meta.url), 'utf8');
  const probe = await fs.readFile(new URL('./fixtures/verification-instance-slot.lean', import.meta.url), 'utf8');
  const file = path.join(root, 'slot-probe.lean');
  await fs.writeFile(file, driver + '\n' + probe);
  const result = spawnSync(path.join(toolchain.bin, 'lean'), [file], {
    cwd: root,
    env: { PATH: '/usr/bin:/bin' },
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /maximum number of heartbeats/);
});

test('publication audit diagnostics retain the killed command, cgroup limit and stderr', () => {
  const run = {
    args: ['/lean/bin/lean', '--run', '/audit.lean'],
    stdout: '',
    stderr: 'audit was stopped',
    outcome: 'oom' as const,
    exitCode: null,
    outputLimited: false,
    auditObservation: {
      exitCode: 137,
      signal: null,
      elapsedMs: 1876,
      cgroupCounters: '0 0 0\n1 1 0\n',
      memoryLimit: false,
    },
  };
  const declarationAudit = { ...verificationAuditDiagnostics(run), completed: false };
  const replay: VerificationLocalResult = {
    status: 'incomplete',
    cause: 'Lean declaration audit did not complete.',
    checker: {
      build: null,
      kernelReplay: null,
      warnings: null,
      sourceAudit: 'clean',
      nonvacuity: 'unestablished',
      mainTypeSha256: null,
      declarations: [],
      unproven: [],
      usesNativeDecide: false,
      nativeDecideAxioms: [],
    },
    toolchain: { lean: 'v4.35.0', mathlib: '', toolchainSha256: '', manifestSha256: '' },
    files: [],
    declarationAudit,
  };
  const diagnostic = publicationReplayDiagnostics(replay).independent.declarationAudit!;
  assert.deepEqual(diagnostic.args, run.args);
  assert.equal(diagnostic.exitCode, 137);
  assert.equal(diagnostic.outcome, 'oom');
  assert.equal(diagnostic.signal, 'SIGKILL');
  assert.equal(diagnostic.elapsedMs, 1876);
  assert.deepEqual(diagnostic.limits, ['memory']);
  assert.equal(diagnostic.stderrTail, run.stderr);
  assert.match(diagnostic.log, /stderr:\naudit was stopped/u);
  assert.match(publicationReplayStop(replay), /under memory pressure.*less busy/u);
  const canceled = verificationAuditDiagnostics({
    ...run,
    auditObservation: { ...run.auditObservation, cgroupCounters: '0 0 0\n' },
  });
  assert.deepEqual(canceled.limits, []);
  assert.deepEqual(canceled.cgroup.oomKills, { before: 0, after: null });
  assert.equal(canceled.outcome, 'unavailable');
  const groupKill = verificationAuditDiagnostics({
    ...run,
    auditObservation: {
      ...run.auditObservation,
      exitCode: null,
      signal: 'SIGKILL',
      cgroupCounters: '0 0 0\n',
      scopeResult: 'oom-kill',
    },
  });
  assert.equal(groupKill.kernelOomKillObserved, false);
  assert.match(
    publicationReplayStop({ ...replay, declarationAudit: { ...groupKill, completed: false } }),
    /service manager reported a memory-pressure kill/u
  );
  assert.equal(groupKill.exitCode, null);
  assert.equal(groupKill.signal, 'SIGKILL');
  assert.equal(groupKill.outcome, 'oom');

  const hostOom = verificationAuditDiagnostics({
    ...run,
    auditObservation: { ...run.auditObservation, cgroupCounters: '0 0 0\n0 1 0\n' },
  });
  assert.deepEqual(hostOom.limits, []);
  assert.equal(hostOom.kernelOomKillObserved, true);
  assert.match(
    publicationReplayStop({ ...replay, declarationAudit: { ...hostOom, completed: false } }),
    /under memory pressure.*less busy/u
  );
  assert.equal(
    publicationReplayStop({
      ...replay,
      declarationAudit: { ...hostOom, completed: true },
      cause: 'kernel replay failed',
    }),
    'kernel replay failed'
  );
  const disk = verificationAuditDiagnostics({
    ...run,
    outcome: 'exited',
    exitCode: 1,
    stderr: 'No space left on device',
    auditObservation: { ...run.auditObservation, exitCode: 1, cgroupCounters: '' },
  });
  assert.match(
    publicationReplayStop({ ...replay, declarationAudit: { ...disk, completed: false } }),
    /available scratch space/u
  );
  const crash = verificationAuditDiagnostics({
    ...run,
    auditObservation: { ...run.auditObservation, exitCode: 134, cgroupCounters: '' },
  });
  assert.match(
    publicationReplayStop({ ...replay, declarationAudit: { ...crash, completed: false } }),
    /ended with SIGABRT/u
  );
  assert.doesNotThrow(() =>
    canonicalTransportJson(verificationAuditDiagnostics({ ...run, stderr: '𝔽' + 'x'.repeat(8191) }))
  );
});

const toolchainRoot = process.env.COLDHARVEST_TEST_LEAN_ROOT;
const coreHeader = 'module\nimport Mathlib.Data.Nat.Basic\n\n';
const restatementHeader = 'module\nimport Main\n\n';
const theorem = 'public theorem main : (List.range 20).length = 20 := by ';
const restatement = restatementHeader + 'theorem restatement : (List.range 20).length = 20 := main\n';

test('CH-125565: only surviving project inductives obstruct the generated restatement or witness', {
  skip: !toolchainRoot,
  timeout: 5 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => false,
  });
  assert.ok(toolchain);
  const folder = await fixture(t);
  const options = { ...folder, toolchain, signal: t.signal };
  const main = path.join(folder.leanPath, 'Main.lean');
  const verification = path.join(folder.leanPath, 'Verification.lean');
  const law =
    [
      'module',
      '@[expose] public section',
      'structure Law (n : Nat) : Prop where',
      '  zero : n = 0',
      '  refl : n = n',
      'def Hidden (n : Nat) : Prop := Law n',
    ].join('\n') + '\n';
  const claim = 'theorem main (n : Nat) (h : Hidden n) : ∃ m : Nat, Law m ∧ n = m := ⟨n, h, rfl⟩\n';
  const freeze = (groups?: number[][]) =>
    freezeVerificationType({ ...options, checkDraftRestatement: true, citedBinders: groups }, 'main', 'Main.lean');
  await fs.writeFile(main, law + claim);
  const legacy = await freezeVerificationType(options, 'main', 'Main.lean');
  const blocked = await freeze();
  assert.equal(legacy.restatementIssue, undefined);
  assert.deepEqual(blocked.frozen, legacy.frozen);
  assert.equal(blocked.typeRepresentation, legacy.typeRepresentation);
  assert.match(blocked.restatementIssue!, /restatement and joint witness.*Law.*transparent predicates/);
  assert.match((await freeze([[1, 2]])).restatementIssue!, /restatement and joint witness.*Law/);

  // The final audit must still refuse both copies. One names the structure and one
  // proves equivalent laws by transport. Neither is a trusted definitional match.
  const trustedWitness = 'theorem joint : ∃ n : Nat, ∃ _ : n = 0 ∧ n = n, True := ⟨0, ⟨rfl, rfl⟩, trivial⟩\n';
  const expanded = 'theorem expanded (n : Nat) (h : n = 0 ∧ n = n) : ∃ m : Nat, (m = 0 ∧ m = m) ∧ n = m := ';
  await fs.writeFile(
    verification,
    restatementHeader +
      'theorem copy (n : Nat) (h : Law n) : ∃ m : Nat, Law m ∧ n = m := main n h\n' +
      'theorem exactJoint : ∃ n : Nat, ∃ _ : Law n, True := ⟨0, ⟨rfl, rfl⟩, trivial⟩\n' +
      'theorem laws (n : Nat) : Law n = (n = 0 ∧ n = n) :=\n' +
      '  propext ⟨fun h => ⟨h.zero, h.refl⟩, fun h => ⟨h.1, h.2⟩⟩\n' +
      expanded +
      'by\n  obtain ⟨m, t, r⟩ := main n (Eq.mpr (laws n) h)\n  exact ⟨m, Eq.mp (laws m) t, r⟩\n' +
      trustedWitness
  );
  const rejected = await checkVerificationProject(options, legacy.frozen);
  assert.equal(rejected.checker.build?.exitCode, 0, rejected.cause ?? '');
  assert.equal(rejected.cause, restatementRefusal);
  assert.equal(rejected.checker.kernelReplay, null);
  assert.ok(rejected.checker.declarations.every(({ role }) => role === 'main' || role === 'helper'));
  await fs.unlink(verification);
  await fs.writeFile(main, law + 'theorem main (n : Nat) : Law n → True := by sorry\n');
  assert.match((await freeze()).restatementIssue!, /restatement and joint witness.*Law/);
  await fs.writeFile(main, law + 'theorem main (n : Nat) : ∃ m : Nat, Law m ∧ m = n := by sorry\n');
  assert.match((await freeze()).restatementIssue!, /restatement would require a project inductive Law/);
  await fs.writeFile(
    main,
    law + 'inductive Carrier where | point\n' + 'theorem main (x : Carrier) : x = x := by sorry\n'
  );
  assert.match((await freeze()).restatementIssue!, /restatement and joint witness.*Carrier/);

  // The closure still contains Law. Reduction throws away its argument, and
  // unfolding a transparent predicate really does produce the trusted types.
  await fs.writeFile(
    main,
    law +
      'def keepSecond (_ q : Prop) : Prop := q\n' +
      'def Good (n : Nat) : Prop := keepSecond (Law n) (n = 0 ∧ n = n)\n' +
      claim.replace('Hidden n', 'Good n').replace('Law m', 'Good m')
  );
  const control = await freeze();
  assert.match(control.typeRepresentation, /Law/);
  assert.equal(control.restatementIssue, undefined);
  await fs.writeFile(verification, restatementHeader + expanded + 'main n h\n' + trustedWitness);
  const verified = await checkVerificationProject(options, control.frozen);
  assert.equal(verified.status, 'passed', verified.cause ?? '');
  assert.equal(verified.checker.kernelReplay?.exitCode, 0);
});

test('#179 (CH-55329): a freeze reads the pinned library predicates its type uses, with their fields and premises', {
  timeout: 4 * 60_000,
  skip: toolchainRoot ? false : 'Set COLDHARVEST_TEST_LEAN_ROOT to a verified disposable installer root.',
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('The real fixture requires a previously verified install.'),
  });
  assert.ok(toolchain);
  const folder = await fixture(t);
  const options = { ...folder, toolchain, signal: t.signal };
  await fs.writeFile(
    path.join(folder.leanPath, 'Main.lean'),
    'module\npublic import Mathlib.Algebra.Group.Monoid\n\npublic theorem main (M : Type) [Monoid M] [HasUniqueRoots M] :\n    IsMulTorsionFree M := by sorry\n'
  );
  const observed = await freezeVerificationType(options, 'main', 'Main.lean');
  const read = new Map(observed.libraryDefinitions.map(({ name, source }) => [name, source]));
  // Prop-valued predicates only: `Monoid` is a structure of data.
  assert.deepEqual([...read.keys()].sort(), ['HasUniqueRoots', 'IsMulTorsionFree']);
  const sent = new Map(
    withLibraryDefinitions(
      { definitions: [] as { name: string; source: string }[], complete: true },
      observed.libraryDefinitions
    ).definitions.map(({ name, source }) => [name, source])
  );
  // The field assumes the two elements commute; unique roots holds for every pair.
  assert.ok(
    sent
      .get('IsMulTorsionFree')!
      .endsWith(
        'class IsMulTorsionFree (M : Type*) [Monoid M] where\n  eq_of_pow_eq_pow_of_commute ⦃n : ℕ⦄ (hn : n ≠ 0) ⦃a b : M⦄ (hab : Commute a b)\n    (hn : a ^ n = b ^ n) : a = b'
      ),
    sent.get('IsMulTorsionFree')
  );
  assert.ok(
    sent
      .get('HasUniqueRoots')!
      .endsWith(
        'class HasUniqueRoots (M : Type*) [Monoid M] where\n  pow_left_injective ⦃n : ℕ⦄ (hn : n ≠ 0) : Injective fun a : M ↦ a ^ n'
      ),
    sent.get('HasUniqueRoots')
  );
  for (const source of sent.values()) assert.doesNotMatch(source, /--|\/-/u);
  // The same read every time: a resumed check sends what the first run sent.
  assert.deepEqual(
    (await freezeVerificationType(options, 'main', 'Main.lean')).libraryDefinitions,
    observed.libraryDefinitions
  );
});

test('the Lean audit shares repeated subexpressions in a large draft', {
  timeout: 2 * 60_000,
  skip: toolchainRoot ? false : 'Set COLDHARVEST_TEST_LEAN_ROOT to a verified disposable installer root.',
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('The real fixture requires a previously verified install.'),
  });
  assert.ok(toolchain);
  const folder = await fixture(t);
  const options = { ...folder, toolchain, signal: t.signal };
  const repeated = Array.from({ length: 160 }, () => '(List.range 20).length = 20').join(' ∧\n  ');
  const statement = coreHeader + 'public theorem main :\n  ' + repeated + ' := by sorry\n';
  await fs.writeFile(path.join(folder.leanPath, 'Main.lean'), statement);
  const { frozen, source, typeRepresentation } = await freezeVerificationType(options, 'main', 'Main.lean');
  const encoded = JSON.parse(typeRepresentation);
  assert.equal(encoded.format, 'expr-table-v1');
  assert.equal(frozen.typeRepresentationFormat, 'expr-table-v1');
  assert.equal(frozen.typeRenderingFormat, 'qualified-v1');
  assert.equal(source.toString(), statement);
  assert.ok(Buffer.byteLength(typeRepresentation) < 64 * 1024);
  assert.ok(encoded.nodes.length < 400, 'the repeated equality should have one shared expression node');
  assert.equal(auditVerificationSource(Buffer.from('notation "countedRange" => List.range 20')).forbidden, 'notation');
  assert.equal(auditVerificationSource(Buffer.from('attribute [pp_nodot] f')).forbidden, 'attribute');
  await fs.writeFile(
    path.join(folder.leanPath, 'Main.lean'),
    statement.replace('import Mathlib.Data.Nat.Basic', 'import Mathlib.Data.Nat.Basic\nimport Mathlib.Order.Sigma.Lex')
  );
  const additionalImport = await freezeVerificationType(options, 'main', 'Main.lean');
  assert.equal(additionalImport.frozen.typeSha256, frozen.typeSha256);
  assert.equal(additionalImport.frozen.typeRepresentationSha256, frozen.typeRepresentationSha256);
  assert.ok(!frozen.elaboratedType.includes('⋯'));
  // At the old 5,000-step default the 2,048-conjunct type fit only because Lean omitted subterms.
  let oversized = '(List.range 20).length = 20';
  for (let depth = 0; depth < 11; depth++) oversized = '(' + oversized + ' ∧ ' + oversized + ')';
  await fs.writeFile(
    path.join(folder.leanPath, 'Main.lean'),
    'module\npublic theorem main : ' + oversized + ' := by sorry\n'
  );
  await assert.rejects(freezeVerificationType(options, 'main', 'Main.lean'), /complete Lean type cannot be displayed/);
});

async function proofFixture(
  t: TestContext,
  toolchain: VerificationToolchain,
  statement = coreHeader + theorem + 'sorry\n'
) {
  const folder = await fixture(t);
  const options = { ...folder, toolchain, signal: t.signal };
  const writeMain = (source: string) => fs.writeFile(path.join(folder.leanPath, 'Main.lean'), source);
  const writeRestatement = (source: string) => fs.writeFile(path.join(folder.leanPath, 'Verification.lean'), source);
  await writeMain(statement);
  const { frozen, source } = await freezeVerificationType(options, 'main', 'Main.lean');
  assert.equal(source.toString(), statement);
  return {
    ...folder,
    frozen,
    writeMain,
    writeRestatement,
    check: (signatureTimeoutMs?: number) =>
      checkVerificationProject({ ...options, ...(signatureTimeoutMs !== undefined && { signatureTimeoutMs }) }, frozen),
  };
}

test('Lean binds the selected restatement signature including section variables', {
  skip: !toolchainRoot,
  timeout: 3 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the pinned fixture.'),
  });
  assert.ok(toolchain);
  const proposition = '(let m := n + 1; m = n + 1 ∧ ([] : List Nat) = [] ∧ ([] : List Bool) = [])';
  const type = '(n : Nat) (hn : 1 ≤ n) : ' + proposition;
  const main = coreHeader + 'public theorem main ' + type;
  const proof = await proofFixture(t, toolchain, main + ' := by sorry\n');
  await proof.writeMain(main + ' := by\n  have _ := hn\n  exact ⟨rfl, rfl, rfl⟩\n');
  const source =
    restatementHeader +
    'namespace «match».«Shape.Inner»\nsection\nvariable (n : Nat) (hn : 1 ≤ n)\n' +
    'include hn in\ntheorem «restated.form» : ' +
    proposition +
    ' := main n hn\n' +
    'end\nend «match».«Shape.Inner»\n' +
    'namespace Shape.«Inner.restated»\npublic theorem form : True := trivial\nend Shape.«Inner.restated»\n' +
    'theorem witness : ∃ n : Nat, ∃ _h : 1 ≤ n, True := ⟨1, by decide, trivial⟩\n';
  await proof.writeRestatement(source);
  const result = await proof.check();
  assert.equal(result.status, 'passed', result.cause ?? undefined);
  const evidence = result.files.find(({ relativePath }) => relativePath === 'evidence/build.log');
  assert.ok(evidence);
  const receipt = readVerificationRestatement(evidence.bytes);
  assert.ok(receipt);
  const declaration = result.checker.declarations.find(({ role }) => role === 'restatement');
  assert.equal(receipt.declaration, declaration?.declaration);
  assert.equal(await verificationTypeDigest(receipt.elaboratedType), declaration?.typeSha256);
  assert.match(receipt.signature, /^theorem «match»\.«Shape.Inner»\.«restated.form»/u);
  assert.match(receipt.signature, /n : Nat/u);
  assert.match(receipt.signature, /hn : [^\n]*\ble\b[^\n]*\bNat\b/u);
  assert.match(receipt.signature, /(?:let|have) m(?:\s*:\s*Nat)?\s*:=/u);
  assert.match(receipt.signature, /List\.nil(?:\.\{0\})? Nat/u);
  assert.match(receipt.signature, /List\.nil(?:\.\{0\})? Bool/u);
  assert.doesNotMatch(receipt.signature, /\bwitness\b|\btrivial\b/u);
});

test('Lean reconstructs dependent anonymous instance-binder signatures', {
  skip: !toolchainRoot,
  timeout: 5 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the pinned fixture.'),
  });
  assert.ok(toolchain);
  const type = '(α : Type) [Add α] (a b : α) : a + b = a + b';
  const main = coreHeader + 'public theorem main ' + type;
  const proof = await proofFixture(t, toolchain, main + ' := by sorry\n');
  await proof.writeMain(main + ' := rfl\n');
  await proof.writeRestatement(
    restatementHeader +
      'public theorem restated ' +
      type +
      ' := main α a b\n' +
      'theorem witness : ∃ (α : Type) (_ : Add α) (_ _ : α), True := ⟨Nat, inferInstance, 0, 0, trivial⟩\n'
  );
  const result = await proof.check();
  assert.equal(result.status, 'passed', result.cause ?? undefined);
  const evidence = result.files.find(({ relativePath }) => relativePath === 'evidence/build.log');
  assert.ok(evidence);
  const receipt = readVerificationRestatement(evidence.bytes);
  assert.ok(receipt, evidence.bytes.toString().slice(-600));
  assert.match(receipt.signature, /coldharvestInstance/);
  assert.equal(
    await verificationTypeDigest(receipt.elaboratedType),
    result.checker.declarations.find((item) => item.role === 'restatement')?.typeSha256
  );
});

test('Lean quotes names that collide with scoped core tokens without activating their parsers', {
  skip: !toolchainRoot,
  timeout: 5 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the pinned fixture.'),
  });
  assert.ok(toolchain);
  const type = '(n : Nat) : n + 0 = n';
  const main = coreHeader + 'public theorem main ' + type;
  const proof = await proofFixture(t, toolchain, main + ' := by sorry\n');
  await proof.writeMain(main + ' := rfl\n');
  // `end_local_scope` is a scoped core token in this import closure. A reader
  // that opens its namespace would parse the unquoted name as syntax.
  await proof.writeRestatement(
    restatementHeader +
      'public theorem end_local_scope ' +
      type +
      ' := main n\n' +
      'theorem witness : ∃ (_n : Nat), True := ⟨0, trivial⟩\n'
  );
  const result = await proof.check();
  assert.equal(result.status, 'passed', result.cause ?? undefined);
  const evidence = result.files.find(({ relativePath }) => relativePath === 'evidence/build.log');
  assert.ok(evidence);
  const receipt = readVerificationRestatement(evidence.bytes);
  assert.ok(receipt, evidence.bytes.toString().slice(-600));
  assert.match(receipt.signature, /^theorem «end_local_scope» /u);
  assert.equal(
    await verificationTypeDigest(receipt.elaboratedType),
    result.checker.declarations.find((item) => item.role === 'restatement')?.typeSha256
  );
});

test('Lean reconstructs universe-polymorphic signatures and quotes pinned Mathlib tokens', {
  skip: !toolchainRoot,
  timeout: 8 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the pinned fixture.'),
  });
  assert.ok(toolchain);
  const header = 'module\nimport Mathlib.Data.Nat.Basic\nimport Mathlib.Tactic.IrreducibleDef\n';
  const main = header + 'public theorem main.{u} (α : Type u) (a : α) : a = a';
  const proof = await proofFixture(t, toolchain, main + ' := by sorry\n');
  await proof.writeMain(main + ' := rfl\n');
  await proof.writeRestatement(
    restatementHeader +
      'import Mathlib.Tactic.IrreducibleDef\n' +
      'public theorem «irreducible_def».{u} (α : Type u) (a : α) : a = a := main α a\n' +
      'theorem witness.{u} : ∃ (α : Type u) (_a : α), True := ⟨ULift.{u} Unit, ⟨()⟩, trivial⟩\n'
  );
  const result = await proof.check();
  assert.equal(
    result.status,
    'passed',
    [result.cause, result.checker.build?.stdout, result.checker.build?.stderr].join('\n')
  );
  const evidence = result.files.find(({ relativePath }) => relativePath === 'evidence/build.log')!;
  const receipt = readVerificationRestatement(evidence.bytes);
  assert.ok(receipt, evidence.bytes.toString().slice(-600));
  assert.match(receipt.signature, /^theorem «irreducible_def»\.\{/u);
  assert.match(receipt.signature, /Type u/u);
  assert.equal(
    await verificationTypeDigest(receipt.elaboratedType),
    result.checker.declarations.find((item) => item.role === 'restatement')?.typeSha256
  );

  const timed = await proof.check(1);
  assert.equal(timed.status, 'passed', timed.cause ?? undefined);
  const timeoutLog = timed.files.find(({ relativePath }) => relativePath === 'evidence/build.log')!;
  assert.equal(readVerificationRestatement(timeoutLog.bytes), null);
  assert.match(timeoutLog.bytes.toString(), /Optional restatement signature receipt:/);
});

test('the isolated full-Mathlib signature job stays within its independent resource boundary', {
  skip: !toolchainRoot,
  timeout: 8 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the pinned fixture.'),
  });
  assert.ok(toolchain);
  const folder = await fixture(t);
  await fs.mkdir(path.join(folder.leanPath, '.lake', 'packages'), { recursive: true, mode: 0o700 });
  for (const [name, bytes] of Object.entries(verificationProjectFiles([{ module: 'Verification' }], toolchain.pin)))
    await fs.writeFile(path.join(folder.leanPath, name), bytes, { mode: 0o600 });
  await fs.writeFile(
    path.join(folder.leanPath, 'Verification.lean'),
    'module\nimport Mathlib\ntheorem restated : True := True.intro\n'
  );
  const driver = fileURLToPath(new URL('../src/launch/verification-audit.lean', import.meta.url));
  const built = await runVerificationSandbox(
    folder.leanPath,
    driver,
    toolchain,
    { kind: 'build', draft: false },
    t.signal
  );
  assert.equal(built.exitCode, 0, built.stdout + '\n' + built.stderr);
  const signature = await runVerificationSandbox(
    folder.leanPath,
    driver,
    toolchain,
    { kind: 'signature', declaration: 'restated' },
    t.signal
  );
  // The full module closure may exceed the optional printing budget on a
  // resource-constrained host. The mandatory proof never depends on this job.
  if (signature.outcome === 'timeout' || signature.outcome === 'oom') {
    assert.equal(signature.exitCode, null);
  } else {
    assert.equal(signature.exitCode, 0, JSON.stringify(signature));
    const receipt = JSON.parse(verificationAuditOutput(signature));
    assert.equal(receipt.declaration, 'restated');
    assert.match(receipt.signature, /^theorem restated : True$/u);
  }
});

test('historical printer inspections share one build and report a qualified recursion limit', {
  skip: !toolchainRoot,
  timeout: 3 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the pinned fixture.'),
  });
  assert.ok(toolchain);
  const folder = await fixture(t);
  const names = Array.from({ length: 560 }, (_, i) => 'v' + i).join(' ');
  await fs.writeFile(
    path.join(folder.leanPath, 'Main.lean'),
    'module\npublic theorem main (' + names + ' : Nat) : True := by sorry\n'
  );
  const progress: string[] = [];
  await withVerificationDraft(
    {
      ...folder,
      toolchain,
      signal: t.signal,
      onProgress: async (phase) => {
        progress.push(phase);
      },
    },
    'main',
    'Main.lean',
    undefined,
    async (read) => {
      assert.ok((await read('compact')).frozen.typeRepresentationSha256);
      for (const historicalLayout of [false, true]) {
        await assert.rejects(
          read('qualified', historicalLayout),
          (error) =>
            error instanceof VerificationDisplayLimitError &&
            !!error.commands.at(-1)?.stderr.includes('printer recursion')
        );
      }
    }
  );
  assert.deepEqual(progress, ['build']);
});

test('the approval display refuses merged binder groups and compares displays without the expression table', {
  skip: !toolchainRoot,
  timeout: 4 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the pinned fixture.'),
  });
  assert.ok(toolchain);
  const folder = await fixture(t);
  const options = { ...folder, toolchain, signal: t.signal };
  const main = path.join(folder.leanPath, 'Main.lean');
  const statement = (binders: string) =>
    'module\npublic theorem main ' + binders + ' : f 0 = @g 0 → True := by sorry\n';
  // Lean would print both of these as one group carrying only the last binder's type.
  for (const binders of ['(f : Nat → Nat) (g : {n : Nat} → Nat)', '(g : {n : Nat} → Nat) (f : Nat → Nat)']) {
    await fs.writeFile(main, statement(binders));
    await withVerificationDraft(options, 'main', 'Main.lean', undefined, async (read, display) => {
      for (const reading of [() => read('qualified'), () => display(), () => display(true)])
        await assert.rejects(
          reading(),
          (error) =>
            error instanceof VerificationDisplayLimitError &&
            !!error.commands.at(-1)?.stderr.includes('grouped binder types')
        );
    });
  }
  // The same visibility under different binder names is one faithful group.
  await fs.writeFile(
    main,
    'module\npublic theorem main (f : (x : Nat) → Nat) (g : (y : Nat) → Nat) : f 0 = g 0 → True := by sorry\n'
  );
  assert.match((await freezeVerificationType(options, 'main', 'Main.lean')).frozen.elaboratedType, /\(f g : /);
  // An escape-heavy literal doubles in the expression table: about 280 KiB legacy and 560 KiB compact.
  await fs.writeFile(
    main,
    'module\npublic def label : String := "' +
      '\\"'.repeat(140_000) +
      '"\npublic theorem main : label = label := by sorry\n'
  );
  await withVerificationDraft(options, 'main', 'Main.lean', undefined, async (read, display) => {
    assert.ok((await read('legacy')).typeRepresentation.length < 512 * 1024);
    await assert.rejects(
      read('qualified'),
      (error) =>
        error instanceof VerificationDisplayLimitError && /representation exceeds its size limit/.test(error.message)
    );
    assert.match(await display(), /label/);
    assert.equal(await display(true), await display());
  });
});

test('a large implicit argument must be visible for approval but a large helper can still replay', {
  skip: !toolchainRoot,
  timeout: 3 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the pinned fixture.'),
  });
  assert.ok(toolchain);
  const folder = await fixture(t);
  const options = { ...folder, toolchain, signal: t.signal };
  const main = path.join(folder.leanPath, 'Main.lean');
  const wrap = 'public def Wrap {_s : String} : Prop := True\n';
  const application = '@Wrap "' + 'a'.repeat(70000) + '"';
  await fs.writeFile(main, 'module\n' + wrap + 'public theorem main : ' + application + ' := by sorry\n');
  await assert.rejects(freezeVerificationType(options, 'main', 'Main.lean'), VerificationDisplayLimitError);
  await fs.writeFile(main, 'module\npublic theorem main : UnknownLocalProp := by sorry\n');
  await assert.rejects(
    freezeVerificationType(options, 'main', 'Main.lean'),
    (error) => error instanceof VerificationDraftError && !(error instanceof VerificationDisplayLimitError)
  );
  // A parameterless structure with a default field can delaborate to empty braces.
  const hiddenDefault = 'x'.repeat(70000);
  await fs.writeFile(
    main,
    'module\npublic structure Label where\n  value : String := "' +
      hiddenDefault +
      '"\n' +
      'public def HasLabel (_label : Label) : Prop := True\n' +
      'public theorem main : HasLabel (Label.mk "' +
      hiddenDefault +
      '") := by sorry\n'
  );
  await assert.rejects(freezeVerificationType(options, 'main', 'Main.lean'), /complete Lean type cannot be displayed/);
  await fs.writeFile(main, 'module\npublic theorem main : True := by sorry\n');
  const { frozen } = await freezeVerificationType(options, 'main', 'Main.lean');
  await fs.writeFile(main, 'module\npublic theorem main : True := True.intro\n');
  await fs.writeFile(
    path.join(folder.leanPath, 'Verification.lean'),
    'module\nimport Main\n' +
      wrap +
      'theorem largeHelper : ' +
      application +
      ' := True.intro\ntheorem restatement : True := main\n'
  );
  const checked = await checkVerificationProject(options, frozen);
  assert.equal(checked.status, 'passed', checked.cause ?? '');
  assert.equal(checked.checker.kernelReplay?.exitCode, 0);
  // V2: the kernel replays every project module over the pinned Mathlib build, not the whole import closure.
  assert.deepEqual(checked.checker.kernelReplay?.args, ['/lean/bin/leanchecker', 'Main', 'Verification']);
  const audit = checked.files.find((entry) => entry.relativePath === 'evidence/build.log');
  assert.ok(audit?.bytes.includes(Buffer.from('a'.repeat(70000))), 'Keep the explicit helper argument in the audit.');
});

test('replay preserves the preview printer on an approval whose explicit type exceeded 64 KiB', {
  timeout: 3 * 60_000,
  skip: !toolchainRoot,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the pinned fixture.'),
  });
  assert.ok(toolchain);
  const folder = await fixture(t);
  const options = { ...folder, toolchain, signal: t.signal };
  let type = '(List.range 20).length = 20';
  for (let depth = 0; depth < 9; depth++) type = '(' + type + ' ∧ ' + type + ')';
  const main = path.join(folder.leanPath, 'Main.lean');
  const declaration = 'module\npublic theorem main : ' + type + ' := by ';
  await fs.writeFile(main, declaration + 'sorry\n');
  const { frozen } = await freezeVerificationType(options, 'main', 'Main.lean', undefined, 'compact');
  assert.equal(frozen.typeRenderingFormat, undefined);
  // Digests from the preview audit. Its explicit print was 80,000 bytes and its fallback 31,739.
  assert.equal(frozen.typeSha256, '618e5054ffdd1441f646b8b227b19ddfcad4a8e2425face7129787518fb0671b');
  assert.equal(frozen.typeRepresentationSha256, '33e0e5674f51027c9c817a4501d485a438bbb33a4d44ea4b74614d0606ed25c9');
  await fs.writeFile(main, declaration + 'simp\n');
  await fs.writeFile(
    path.join(folder.leanPath, 'Verification.lean'),
    'module\nimport Main\ntheorem restatement : ' + type + ' := main\n'
  );
  const checked = await checkVerificationProject(options, frozen);
  assert.equal(checked.status, 'passed', checked.cause ?? '');
  assert.equal(checked.checker.kernelReplay?.exitCode, 0);
});

test('replay binds both hashes on an approval saved with the legacy type representation', {
  skip: !toolchainRoot,
  timeout: 180000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture.'),
  });
  assert.ok(toolchain);
  const folder = await fixture(t);
  const options = { ...folder, toolchain, signal: t.signal };
  const main = path.join(folder.leanPath, 'Main.lean');
  await fs.writeFile(main, 'module\npublic theorem main : True := by sorry\n');
  const legacy = await freezeVerificationType(options, 'main', 'Main.lean', undefined, 'legacy');
  const compact = await freezeVerificationType(options, 'main', 'Main.lean');
  assert.equal(legacy.frozen.typeRepresentationFormat, undefined);
  assert.equal(legacy.frozen.typeSha256, compact.frozen.typeSha256);
  assert.notEqual(legacy.frozen.typeRepresentationSha256, compact.frozen.typeRepresentationSha256);
  await fs.writeFile(main, 'module\npublic theorem main : True := by trivial\n');
  await fs.writeFile(
    path.join(folder.leanPath, 'Verification.lean'),
    restatementHeader + 'theorem restatement : True := main\n'
  );
  const replayed = await checkVerificationProject(options, legacy.frozen);
  assert.equal(replayed.status, 'passed', replayed.cause ?? '');
  assert.equal(replayed.checker.kernelReplay?.exitCode, 0);
  const changed = await checkVerificationProject(options, {
    ...legacy.frozen,
    typeRepresentationSha256: compact.frozen.typeRepresentationSha256,
  });
  assert.equal(changed.status, 'failed');
});

test('real pinned Lean builds and replays the exact staged proof under the local boundary', {
  timeout: 10 * 60_000,
  skip: toolchainRoot ? false : 'Set COLDHARVEST_TEST_LEAN_ROOT to a verified disposable installer root.',
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('The real fixture requires a previously verified install.'),
  });
  assert.ok(toolchain);

  await t.test(
    'native_decide preserves the actual axiom, compiler inputs and successful replay',
    async (caseContext) => {
      const conditional = 'public theorem main (n : Nat) (h : n > 0) : n = n ∧ (List.range 20).length = 20 := ';
      const proof = await proofFixture(caseContext, toolchain, coreHeader + conditional + 'by sorry\n');
      await proof.writeMain(coreHeader + conditional + 'by\n  have _ := h\n  exact ⟨rfl, by native_decide⟩\n');
      await proof.writeRestatement(
        restatementHeader +
          'theorem restatement : id (∀ (n : Nat), n > 0 → n = n ∧ (List.range 20).length = 20) := main\n' +
          'theorem nonvacuity : ∃ n : Nat, ∃ _h : n > 0, True := ⟨1, by decide, trivial⟩\n' +
          // Kernel confirmation of a heavy computation must not exhaust a later one's budget.
          'theorem aHeavy : (List.range 200000).foldl (· + ·) 0 = 19999900000 := by native_decide\n' +
          'theorem zSmall : (List.range 30).length = 30 := by native_decide\n'
      );
      // Only the client supplies the Lake configuration.
      await fs.writeFile(path.join(proof.leanPath, 'lakefile.toml'), 'this is a synthetic model-written extra file');
      const result = await proof.check();
      assert.equal(result.status, 'passed', result.cause + ' ' + JSON.stringify(result.checker));
      assert.equal(result.checker.nativeDecideAxioms.length, 3, JSON.stringify(result.checker.nativeDecideAxioms));
      assert.match(result.compiledSha256 ?? '', /^[0-9a-f]{64}$/);
      assert.ok(result.checker.nativeDecideAxioms.includes('_private.Main.0.main._native.native_decide.ax_1_1'));
      assert.ok(result.checker.nativeDecideAxioms.some((name) => /aHeavy\._native\.native_decide\.ax_1_1$/.test(name)));
      assert.ok(result.checker.usesNativeDecide);
      assert.equal(result.checker.kernelReplay?.exitCode, 0);
      assert.equal(result.checker.mainTypeSha256, proof.frozen.typeSha256);
      assert.equal(result.checker.warnings, 0);
      assert.equal(result.checker.nonvacuity, 'witnessed');
      const audit =
        result.files.find(({ relativePath }) => relativePath === 'evidence/build.log')?.bytes.toString() ?? '';
      assert.match(audit, /"modules":\["Main","Verification"\]/);
      assert.match(audit, /"typeRepresentation":null/);
      assert.ok(result.files.find(({ relativePath }) => relativePath === 'evidence/checker.lean'));
      const compiled = result.files.find(({ relativePath }) => relativePath === 'lakefile.toml')!;
      assert.match(compiled.bytes.toString(), /globs = \["Main","Verification"\]/);
      assert.equal(
        await fs.readFile(path.join(proof.leanPath, 'lakefile.toml'), 'utf8'),
        'this is a synthetic model-written extra file'
      );
    }
  );

  await t.test(
    'changed type, warning, admission and unsupported native axiom fail with observed evidence',
    async (caseContext) => {
      const proof = await proofFixture(caseContext, toolchain);
      await proof.writeRestatement(restatement);
      for (const [source, cause] of [
        [theorem + 'sorry\n', /Forbidden Lean source mechanism: sorry/],
        [theorem + 'decide\ndef unused (unusedArgument : Nat) : Nat := 0\n', /warnings/],
        [theorem + 'decide +native\n', /verified allowlist/],
      ] as const) {
        await proof.writeMain(coreHeader + source);
        const result = await proof.check();
        assert.equal(result.status, 'failed', JSON.stringify(result.checker));
        assert.match(result.cause!, cause);
      }
      await proof.writeMain(coreHeader + 'public theorem main : True := trivial\n');
      await proof.writeRestatement(restatementHeader + 'theorem restatement : True := main\n');
      assert.match((await proof.check()).cause!, /type or its definitions changed/);
    }
  );

  await t.test('a vacuous theorem and unrelated witness cannot pass', async (caseContext) => {
    for (const [statement, proved] of [
      [coreHeader + 'public theorem main (h : False) : True := by sorry\n', 'False.elim h'],
      [
        coreHeader +
          '@[expose] public def Goal : Prop := ∀ (_h : False), True\npublic theorem main : Goal := by sorry\n',
        'fun h => h.elim',
      ],
      [coreHeader + 'public theorem main : (let P := False; P → True) := by sorry\n', 'fun h => h.elim'],
      [coreHeader + 'public theorem main : id (False → True) := by sorry\n', 'fun h => h.elim'],
      [coreHeader + 'public theorem main : Function.const Nat (False → True) 0 := by sorry\n', 'fun h => h.elim'],
    ] as const) {
      const proof = await proofFixture(caseContext, toolchain, statement);
      await proof.writeMain(statement.replace('by sorry', proved));
      await proof.writeRestatement(
        restatementHeader +
          'theorem restatement : ∀ (_h : False), True := main\n' +
          'theorem unrelatedWitness : True := trivial\n'
      );
      const result = await proof.check();
      assert.equal(result.status, 'failed', statement + JSON.stringify(result.checker));
      assert.match(result.cause!, /no checked joint witness/);
      assert.match(result.cause!, /using only Lean\/Mathlib definitions/);
    }
  });

  await t.test(
    'CH-55532: a restatement of a project structural recursion binds; a genuinely different type is still refused',
    async (caseContext) => {
      // The project function has Nat.repeat's shape. Applied to a variable it unfolds only without smart unfolding,
      // as in the kernel; the 0.1.0–0.1.4 audit refused every restatement of such a type.
      const statement =
        coreHeader +
        '@[expose] public def rep (f : Nat → Nat) : Nat → Nat → Nat\n  | 0, a => a\n  | n + 1, a => f (rep f n a)\n' +
        'public theorem main (n : Nat) (_h : 3 ≤ n) : rep (· + 1) n 0 = rep (· + 1) n 0 := by sorry\n';
      const proof = await proofFixture(caseContext, toolchain, statement);
      await proof.writeMain(statement.replace('by sorry', 'rfl'));
      const witness = 'theorem jointWitness : ∃ n : Nat, ∃ _h : 3 ≤ n, True := ⟨3, Nat.le_refl 3, trivial⟩\n';
      const restate = (step: number) =>
        restatementHeader +
        `theorem restatement : ∀ (n : Nat), 3 ≤ n → Nat.repeat (· + ${step}) n 0 = Nat.repeat (· + ${step}) n 0 :=\n` +
        '  fun _ _ => rfl\n' +
        witness;
      await proof.writeRestatement(restate(1));
      const result = await proof.check();
      assert.equal(result.status, 'passed', result.cause + ' ' + JSON.stringify(result.checker));
      assert.match(
        result.checker.declarations.find(({ role }) => role === 'restatement')?.declaration ?? '',
        /\brestatement$/
      );
      assert.equal(result.checker.nonvacuity, 'witnessed');
      // Provable and trusted, but another function: not definitionally the approved theorem.
      await proof.writeRestatement(restate(2));
      const refused = await proof.check();
      assert.equal(refused.status, 'failed', JSON.stringify(refused.checker));
      assert.equal(refused.cause, restatementRefusal);
    }
  );

  await t.test(
    'universe names, hygienic binders and filled proofs inside definitions keep the approved type',
    async (caseContext) => {
      const statement =
        coreHeader +
        '@[expose] public def one : {k : Nat // k > 0} := ⟨1, by sorry⟩\n' +
        'public theorem main.{u} {α : Type u} (x : α) : ∀ n : Nat, n > 0 → x = x ∧ one.val = 1 := by sorry\n';
      const proof = await proofFixture(caseContext, toolchain, statement);
      await proof.writeMain(
        coreHeader +
          'theorem helper : True := trivial\n' +
          'open Nat in\ntheorem helperArrow (p q : Prop) : p → q → p := fun h _ => h\n' +
          '@[expose] public def one : {k : Nat // k > 0} := ⟨1, by decide⟩\n' +
          'public theorem main.{u} {α : Type u} (x : α) : ∀ n : Nat, n > 0 → x = x ∧ one.val = 1 :=\n' +
          '  fun _ _ => ⟨rfl, rfl⟩\n'
      );
      await proof.writeRestatement(
        restatementHeader +
          'theorem restatement.{v} {β : Type v} (y : β) : ∀ n : Nat, n > 0 → y = y ∧ (1 : Nat) = 1 := main y\n' +
          'theorem nonvacuity : ∃ α : Type, ∃ _x : α, ∃ n : Nat, ∃ _h : n > 0, True :=\n' +
          '  ⟨Nat, 0, 1, by decide, trivial⟩\n'
      );
      const result = await proof.check();
      assert.equal(result.status, 'passed', JSON.stringify(result));
      assert.equal(result.checker.nonvacuity, 'witnessed');
    }
  );

  await t.test(
    'axioms reached through mutually recursive project types are recorded per declaration',
    async (caseContext) => {
      const types =
        coreHeader +
        '@[expose] public noncomputable def usesChoice : Prop := Classical.choice ⟨True⟩\n' +
        'mutual\n' +
        'public inductive I : Type where\n  | a : I\n  | b : (usesChoice = usesChoice) → I\n  | c : J → I\n' +
        'public inductive J : Type where\n  | mk : I → J\n' +
        'end\n';
      const proof = await proofFixture(caseContext, toolchain, types + 'public theorem main : I = I := by sorry\n');
      await proof.writeMain(types + 'public theorem main : I = I := rfl\n');
      await proof.writeRestatement(restatementHeader + 'theorem laterHelper (_x : J) : True := trivial\n');
      const result = await proof.check();
      const helper = result.checker.declarations.find(({ declaration }) => declaration.endsWith('laterHelper'));
      assert.ok(helper?.axioms.includes('Classical.choice'), JSON.stringify(result.checker.declarations));
      assert.equal(result.status, 'failed');
    }
  );

  await t.test(
    'a statement in pinned Batteries notions passes and duplicate evidence names fail',
    async (caseContext) => {
      const listHeader = 'module\npublic import Mathlib.Data.List.Basic\n\n';
      const listRestatement = 'module\nimport Main\nimport Mathlib.Data.List.Basic\n\n';
      const statement = listHeader + 'public theorem main : List.Disjoint [1] [2] := by sorry\n';
      const proof = await proofFixture(caseContext, toolchain, statement);
      await proof.writeMain(statement.replace('by sorry', 'by simp [List.Disjoint]'));
      await proof.writeRestatement(listRestatement + 'theorem restatement : List.Disjoint [1] [2] := main\n');
      const result = await proof.check();
      assert.equal(result.status, 'passed', result.cause + ' ' + JSON.stringify(result.checker));
      assert.equal(result.checker.nonvacuity, 'unconditional');

      const hidden = listHeader + 'theorem main : List.Disjoint [1] [2] := by sorry\n';
      const duplicate = await proofFixture(caseContext, toolchain, hidden);
      await duplicate.writeMain(hidden.replace('by sorry', 'by simp [List.Disjoint]'));
      await duplicate.writeRestatement(listRestatement + 'public theorem main : True := trivial\n');
      const collision = await duplicate.check();
      assert.equal(collision.status, 'failed', JSON.stringify(collision.checker));
      assert.match(collision.cause!, /same name as the approved theorem/);
    }
  );

  await t.test('a statement whose definitions depend on sorry cannot be frozen', async (caseContext) => {
    const folder = await fixture(caseContext);
    await fs.writeFile(
      path.join(folder.leanPath, 'Main.lean'),
      coreHeader + '@[expose] public def bound : Nat := sorry\npublic theorem main : bound = bound := by sorry\n'
    );
    await assert.rejects(
      freezeVerificationType({ ...folder, toolchain, signal: caseContext.signal }, 'main', 'Main.lean'),
      (error) => error instanceof VerificationDraftError && /could not be read/.test(error.message)
    );
  });

  await t.test('a negated conclusion does not create a witness obligation', async (caseContext) => {
    const statement = coreHeader + 'public theorem main : ¬ ((0 : Nat) = 1) := by sorry\n';
    const proof = await proofFixture(caseContext, toolchain, statement);
    await proof.writeMain(statement.replace('by sorry', 'by decide'));
    await proof.writeRestatement(restatementHeader + 'theorem restatement : (0 : Nat) ≠ 1 := main\n');
    const result = await proof.check();
    assert.equal(result.status, 'passed', JSON.stringify(result.checker));
    assert.equal(result.checker.nonvacuity, 'unconditional');
  });

  await t.test('malformed project trees and interrupted draft checks report their own causes', async (caseContext) => {
    const proof = await proofFixture(caseContext, toolchain);
    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(
      freezeVerificationType({ ...proof, toolchain, signal: cancelled.signal }, 'main', 'Main.lean'),
      (error) =>
        error instanceof VerificationDraftError &&
        error.commands[0]?.outcome === 'interrupted' &&
        /statement build interrupted/.test(error.message)
    );
    await fs.writeFile(path.join(proof.leanPath, 'lakefile.lean'), '-- model-written file\n');
    const result = await proof.check();
    assert.equal(result.status, 'failed');
    assert.equal(result.checker.sourceAudit, 'forbidden');
    assert.match(result.cause!, /invalid path/);
  });

  await t.test('unchanged printed type still detects changed project definitions', async (caseContext) => {
    const statement = coreHeader + '@[expose] public def Goal : Prop := True\npublic theorem main : Goal := by sorry\n';
    const proof = await proofFixture(caseContext, toolchain, statement);
    await proof.writeMain(
      statement.replace(':= True', ':= (1 : Nat) = 1').replace('by sorry', 'by change (1 : Nat) = 1; rfl')
    );
    await proof.writeRestatement(restatementHeader + 'theorem restatement : (1 : Nat) = 1 := main\n');
    const result = await proof.check();
    assert.equal(result.checker.mainTypeSha256, proof.frozen.typeSha256, JSON.stringify(result.checker));
    assert.equal(result.status, 'failed');
    assert.match(result.cause!, /type or its definitions changed/);
  });

  await t.test('changed constructors of a project inductive change the approved statement', async (caseContext) => {
    const reach = coreHeader + 'public inductive Reach : Nat → Prop where\n  | zero : Reach 0\n';
    const proof = await proofFixture(caseContext, toolchain, reach + 'public theorem main : Reach 0 := by sorry\n');
    await proof.writeMain(reach + '  | all : ∀ n, Reach n\npublic theorem main : Reach 0 := Reach.zero\n');
    await proof.writeRestatement(restatementHeader + 'theorem helper : True := trivial\n');
    const result = await proof.check();
    assert.equal(result.status, 'failed', JSON.stringify(result.checker));
    assert.match(result.cause!, /type or its definitions changed/);
  });

  await t.test('a file outside the project mount is absent from the checker', async (caseContext) => {
    const proof = await proofFixture(caseContext, toolchain);
    await fs.writeFile(path.join(proof.root, 'Outside.lean'), 'def outside := True\n');
    await proof.writeMain(coreHeader + theorem + 'decide\n');
    await proof.writeRestatement(restatement.replace('import Main', 'import Main\nimport Outside'));
    const result = await proof.check();
    assert.equal(result.status, 'failed');
    assert.notEqual(result.checker.build?.exitCode, 0);
  });

  await t.test('actual source change during checking invalidates the snapshot', async (caseContext) => {
    const proof = await proofFixture(caseContext, toolchain);
    await proof.writeMain(coreHeader + theorem + 'decide\n');
    await proof.writeRestatement(restatement);
    const pending: Promise<VerificationLocalResult> = proof.check();
    let staged = false;
    for (let attempt = 0; attempt < 200 && !staged; attempt++) {
      staged = (await fs.readdir(proof.scratchRoot)).some((name) => name.startsWith('lean-check-'));
      if (!staged) await delay(10);
    }
    if (staged) await proof.writeMain(coreHeader + theorem + 'decide\n-- edited during check\n');
    const result = await pending;
    assert.ok(staged);
    assert.equal(result.status, 'failed');
    assert.match(result.cause!, /snapshot changed/);
  });

  await t.test(
    'V2: a replay of more modules than the receipt can list reaches leanchecker with all of them',
    async (caseContext) => {
      const { leanPath } = await fixture(caseContext);
      await fs.mkdir(path.join(leanPath, '.lake', 'packages'), { recursive: true });
      const modules = Array.from({ length: 48 }, (_, index) => 'Absent' + index);
      const run = await runVerificationSandbox(
        leanPath,
        null,
        toolchain,
        { kind: 'replay', modules },
        caseContext.signal
      );
      assert.equal(run.args.length, 48);
      // The modules were never built: leanchecker, given all of them, reports the first one it cannot find.
      assert.equal(run.outcome, 'exited', JSON.stringify(run));
      assert.notEqual(run.exitCode, 0);
      assert.match(run.stdout + run.stderr, /Absent0/);
    }
  );

  await t.test('the actual replay runner classifies a memory-limited process', async (caseContext) => {
    const { leanPath } = await fixture(caseContext);
    await fs.mkdir(path.join(leanPath, '.lake', 'packages'), { recursive: true });
    const driver = fileURLToPath(new URL('../src/launch/verification-audit.lean', import.meta.url));
    const run = await runVerificationSandbox(
      leanPath,
      driver,
      toolchain,
      { kind: 'replay', modules: ['Verification'] },
      caseContext.signal,
      64 * 1024 ** 2
    );
    assert.equal(run.outcome, 'oom', JSON.stringify(run));
    assert.equal(run.exitCode, null);
  });
});

test('a cited binder supplies only its reviewed existential premise', {
  timeout: 4 * 60_000,
  skip: !toolchainRoot,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => false,
  });
  assert.ok(toolchain);
  const folder = await fixture(t);
  const options = { ...folder, toolchain, signal: t.signal, citedBinders: [[1, 2]] };
  const theorem = 'public theorem main (n : Nat) (_h : 1 ≤ n) (_m : Nat) : n = n := ';
  const main = path.join(folder.leanPath, 'Main.lean');
  const verification = path.join(folder.leanPath, 'Verification.lean');
  await fs.writeFile(main, coreHeader + theorem + 'by sorry\n');
  const freeze = (groups: number[][]) =>
    freezeVerificationType({ ...options, citedBinders: groups }, 'main', 'Main.lean');
  await assert.rejects(freeze([[4]]), VerificationDraftError);
  await assert.rejects(freeze([[2]]), VerificationDraftError);
  const { frozen } = await freeze(options.citedBinders);
  await fs.writeFile(main, coreHeader + theorem + 'rfl\n');
  const project = restatementHeader + 'theorem restatement (n : Nat) (h : 1 ≤ n) (m : Nat) : n = n := main n h m\n';
  await fs.writeFile(verification, project + 'theorem unrelated : True := trivial\n');
  const missing = await checkVerificationProject(options, frozen);
  assert.equal(missing.status, 'failed');
  assert.match(missing.cause!, /using only Lean\/Mathlib definitions/);
  assert.match(missing.cause!, /citation premises in order/);
  const helper =
    'namespace Kourovka1478\ndef GroupClass := Nat\ndef IsLocal (n : Nat) : Prop := 1 ≤ n\nend Kourovka1478\n';
  const witnessProof = 'by\n  rintro ⟨n,h,_⟩\n  exact ⟨n,h,0,trivial⟩\n';
  const projectType = '(∃ n : Kourovka1478.GroupClass, ∃ _h : Kourovka1478.IsLocal n, True)';
  await fs.writeFile(
    verification,
    project +
      helper +
      'theorem jointWitness : ' +
      projectType +
      ' → ∃ n : Kourovka1478.GroupClass, ∃ _h : Kourovka1478.IsLocal n, ∃ _m : Nat, True := ' +
      witnessProof
  );
  const rejected = await checkVerificationProject(options, frozen);
  assert.equal(rejected.status, 'failed');
  for (const hint of [
    'jointWitness',
    'Kourovka1478.GroupClass',
    'Kourovka1478.IsLocal',
    'using only Lean/Mathlib definitions',
  ])
    assert.ok(rejected.cause?.includes(hint), rejected.cause ?? undefined);
  await fs.writeFile(
    verification,
    project +
      'theorem witness : (∃ n : Nat, ∃ _h : 1 ≤ n, True) → ∃ n : Nat, ∃ _h : 1 ≤ n, ∃ _m : Nat, True := by\n  rintro ⟨n,h,_⟩\n  exact ⟨n,h,0,trivial⟩\n'
  );
  const checked = await checkVerificationProject(options, frozen);
  assert.equal(checked.status, 'passed', checked.cause ?? undefined);
  assert.equal(checked.checker.nonvacuity, 'conditional_witness');
});

test('CH-55532: the publication export audit has its own 30-minute limit; verify’s audit keeps 10 minutes', () => {
  const inspect: LeanAction = {
    kind: 'inspect',
    draft: false,
    format: 'qualified',
    module: 'Verification',
    declaration: 'Verification.main',
    modules: ['Verification'],
  };
  assert.equal(publicationAuditTimeoutMs, 30 * 60_000);
  assert.equal(leanActionTimeoutMs(inspect, true), publicationAuditTimeoutMs);
  assert.equal(leanActionTimeoutMs(inspect, false), 10 * 60_000);
  assert.equal(leanActionTimeoutMs({ ...inspect, draft: true } as LeanAction, true), 10 * 60_000);
  assert.equal(leanActionTimeoutMs({ kind: 'export', declarations: [] }, true), 10 * 60_000);
  assert.equal(leanActionTimeoutMs({ kind: 'replay', modules: [], timeoutMs: 5 }, true), 5);
});

test('#179 W8o: a proof build has 30 minutes, as does the publication reader build; a drafted statement keeps 5', () => {
  assert.equal(verificationBuildTimeoutMs, 5 * 60_000);
  assert.equal(verificationProofBuildTimeoutMs, 30 * 60_000);
  assert.equal(leanActionTimeoutMs({ kind: 'build', draft: false }, false), verificationProofBuildTimeoutMs);
  assert.equal(leanActionTimeoutMs({ kind: 'build', draft: true }, false), verificationBuildTimeoutMs);
  // A supplied proof's first pass builds the whole proof (Kourovka 21.128: 50 modules in one file), so it has a proof's
  // time and memory scope; a drafted statement keeps its own time and per-process limits.
  const supplied: LeanAction = { kind: 'build', draft: true, supplied: true };
  assert.equal(leanActionTimeoutMs(supplied, false), verificationProofBuildTimeoutMs);
  assert.deepEqual(
    [{ kind: 'build', draft: false } as LeanAction, supplied, { kind: 'build', draft: true } as LeanAction].map(
      proofBuildLimits
    ),
    [true, true, false]
  );
  assert.equal(leanActionTimeoutMs({ kind: 'readerBuild' }, true), verificationProofBuildTimeoutMs);
  assert.equal(leanActionTimeoutMs({ kind: 'publication' }, true), 60 * 60_000);
});

test('#179 W8o: publication reads a round’s latest recheck: after the checker’s limits, then type match, then module form', async () => {
  const saved = new Map<string, string>();
  const bound = async (directory: string) => saved.get(directory) ?? null;
  const round = '/journal/proof-3';
  assert.deepEqual(await latestRecheck(round, bound), { recheck: round, rechecked: null });
  for (const [name, verdict] of [
    [moduleFormRecheck, 'module form'],
    [typeMatchRecheck, 'type match'],
    // A recheck that stopped on this machine's limits was checked again after it, and that verdict is the round's.
    [checkerLimitsRecheck, 'after the limits'],
  ] as const) {
    saved.set(path.join(round, name), verdict);
    assert.deepEqual(await latestRecheck(round, bound), { recheck: path.join(round, name), rechecked: verdict });
  }
});

test('#179 W8o: the service holding the independent build’s mount outlives the build’s own 30 minutes', () => {
  const { args } = publicationReplayScope(['--unshare-all'], {
    mount: '/run/user/1000/coldharvest-build-x',
    unit: 'coldharvest-build-x.service',
    project: '/work',
    packages: '/packages',
    timeoutMs: leanActionTimeoutMs({ kind: 'readerBuild' }, true),
  });
  assert.ok(args.includes('--property=RuntimeMaxSec=1830'), args.join(' '));
  // Room for Lean's thread per pending kernel check: attempt 4's reader build lost two modules at 64 tasks.
  assert.ok(args.includes('--property=TasksMax=1024'), args.join(' '));
});

test('#179 W8o: a build held by a memory scope has no per-process address or data limit; elsewhere both stay', () => {
  const gib = 1024 ** 3;
  assert.deepEqual(verificationProcessLimits(true, 32 * gib), ['--core=0', '--fsize=' + 2 * gib]);
  assert.deepEqual(verificationProcessLimits(false, 32 * gib), [
    '--as=' + 32 * gib,
    '--data=' + 16 * gib,
    '--core=0',
    '--fsize=' + 2 * gib,
  ]);
});

// Shape only: what Lake printed for a module whose Lean could not start a thread (CH-55352's proof attempt 4).
const threadAbort = [
  '✔ [9098/9128] Built Proof.Small (11s)',
  '✖ [9099/9128] Building Proof.Big (2.0s)',
  'info: stderr:',
  'libc++abi: terminating due to uncaught exception of type lean::exception: failed to create thread: Resource temporarily unavailable',
  'error: Lean exited with code 134',
].join('\n');
const leanBuild = (stdout: string, outcome: VerificationCommandRun['outcome'] = 'exited'): VerificationCommandRun => ({
  args: ['/lean/bin/lake', '--no-ansi', '--no-cache', '--wfail', 'build'],
  stdout,
  stderr: '',
  outcome,
  exitCode: outcome === 'exited' ? 1 : null,
  outputLimited: false,
});

test('#179 W8o: a build the checker stopped (no thread, or out of memory) says so as a limit of this machine', () => {
  const thread =
    'Lean could not start a worker thread during the build: a limit of this machine’s checker, not a proof problem.';
  const memory = 'The Lean build ran out of memory on this machine: a local resource limit, not a proof problem.';
  assert.equal(buildLimitCause(leanBuild(threadAbort)), thread);
  // The thread failure is the cause even when the build then ran out of time, as attempt 4's did.
  assert.equal(buildLimitCause(leanBuild(threadAbort, 'timeout')), thread);
  assert.equal(buildLimitCause({ ...leanBuild(''), stderr: threadAbort }), thread);
  assert.equal(buildLimitCause(leanBuild('', 'oom')), memory);
  // Inside the build's scope the kernel stops one Lean process, and Lake reports its status.
  assert.equal(
    buildLimitCause(leanBuild('✖ [3/9] Building Proof.Big (40s)\nerror: Lean exited with code 137')),
    memory
  );
  // Lean's own allocation failure under a per-process limit, as Lake prints it.
  assert.equal(
    buildLimitCause(
      leanBuild('✖ [3/9] Building Proof.Big (40s)\nINTERNAL PANIC: out of memory\nerror: Lean exited with code 1')
    ),
    memory
  );
  assert.equal(
    buildLimitCause(leanBuild('uncaught exception: std::bad_alloc\nerror: Lean exited with code 134')),
    memory
  );
  for (const ordinary of [
    leanBuild('error: Proof.lean:3:2: unsolved goals'),
    leanBuild('error: Lean exited with code 1'),
    leanBuild('', 'timeout'),
    // A build that finished cleanly, whatever a message quotes.
    { ...leanBuild('info: Proof.lean:1:0: "failed to create thread: Resource temporarily unavailable"'), exitCode: 0 },
    { ...leanBuild('info: Proof.lean:1:0: "Lean exited with code 137"'), exitCode: 0 },
  ])
    assert.equal(buildLimitCause(ordinary), null, ordinary.stdout || ordinary.outcome);
  assert.equal(buildLimitCause(null), null);
});

test('#179 W8o: a saved verdict stopped by this machine’s checker limits may be checked again; a proof’s own failure may not', () => {
  const verdict = (build: VerificationCommandRun | null, elapsedMs: number | null, extra: object = {}) =>
    ({
      status: 'incomplete',
      cause: 'Lean build timeout.',
      checker: { build, elapsedMs },
      ...extra,
    }) as never as VerificationLocalResult;
  // Attempt 4: out of the earlier 5 minutes, with two modules lost to the thread limit.
  assert.equal(stoppedOnCheckerLimits(verdict(leanBuild(threadAbort, 'timeout'), 300_276)), true);
  // Out of the earlier time alone.
  assert.equal(stoppedOnCheckerLimits(verdict(leanBuild('', 'timeout'), 300_276)), true);
  // Out of today's 30 minutes: the build is the proof's own, and the model may make it faster.
  assert.equal(stoppedOnCheckerLimits(verdict(leanBuild('', 'timeout'), 1_800_412)), false);
  assert.equal(stoppedOnCheckerLimits(verdict(leanBuild('', 'timeout'), null)), false);
  assert.equal(stoppedOnCheckerLimits(verdict(leanBuild(threadAbort), 41_000, { status: 'failed' })), true);
  assert.equal(
    stoppedOnCheckerLimits(verdict(leanBuild('error: unsolved goals'), 41_000, { status: 'failed' })),
    false
  );
  assert.equal(stoppedOnCheckerLimits(verdict(leanBuild(threadAbort), 41_000, { status: 'passed' })), false);
  assert.equal(stoppedOnCheckerLimits(verdict(leanBuild(threadAbort), 41_000, { retryable: true })), false);
  assert.equal(stoppedOnCheckerLimits(verdict(null, null)), false);
  // Out of memory, as the kernel or the build's scope reports it.
  assert.equal(stoppedOnCheckerLimits(verdict(leanBuild('', 'oom'), 41_000)), true);
  assert.equal(
    stoppedOnCheckerLimits(
      verdict(leanBuild('✖ [3/9] Building Proof.Big (40s)\nerror: Lean exited with code 137'), 41_000)
    ),
    true
  );
});
