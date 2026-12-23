import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  lastTopLevelTheorem,
  readSuppliedProof,
  suppliedDisplayStop,
  SuppliedProofStop,
  suppliedPreflight,
  leanErrors,
} from '../src/launch/verification-supplied.ts';
import type { VerificationCommandRun } from '../src/launch/verification-runner.ts';
import { verificationSha256 } from '../src/launch/verification-snapshot.ts';
import { ensureVerificationToolchain } from '../src/launch/verification-toolchain.ts';

const toolchainRoot = process.env.COLDHARVEST_TEST_LEAN_ROOT;

async function folder(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'ch-supplied-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

async function stopped(promise: Promise<unknown>): Promise<readonly string[]> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SuppliedProofStop) return error.lines;
    throw error;
  }
  return assert.fail('The supplied proof was not stopped.');
}

test('#192 W8b: the main declaration is the last top-level theorem, named within its namespaces', () => {
  const source = [
    'module',
    '',
    'public import Mathlib',
    '',
    '/-! A doc comment mentioning theorem fake : True. -/',
    '@[expose] public section',
    '',
    'theorem helper : True := trivial -- theorem notThis : True',
    'namespace Formation',
    'section basic',
    'variable {G : Type}',
    'theorem of_surjective : True := trivial',
    'end basic',
    'instance res_normal : Inhabited Nat := ⟨0⟩',
    '@[simp] theorem shift_apply : True := trivial',
    'theorem kourovka.{u} (F : Type u) : True :=',
    '  trivial',
    '  -- theorem indented : True',
    'end Formation',
    'namespace Cover.Inner',
    'private lemma no_cover : True := trivial',
    'end Cover.Inner',
    'namespace Formation',
    'theorem kourovka_14_78 : True := trivial',
    'end Formation',
    '',
  ].join('\n');
  assert.equal(lastTopLevelTheorem(source), 'Formation.kourovka_14_78');
  // A private theorem is found by another name than the one written: never the main theorem.
  assert.equal(
    lastTopLevelTheorem(source.split('namespace Formation\ntheorem kourovka_14_78')[0]!),
    'Formation.kourovka'
  );
  // Indented commands, a name on the next line, and a `mutual` block (its `end` closes no namespace).
  assert.equal(
    lastTopLevelTheorem(
      [
        'module',
        'namespace A',
        '  mutual',
        '  theorem even_odd : True := trivial',
        '  theorem odd_even : True := trivial',
        '  end',
        '  @[simp]',
        '  public theorem',
        '    lastOne (n : Nat) : n = n := rfl',
        'end A',
        '',
      ].join('\n')
    ),
    'A.lastOne'
  );
  assert.equal(lastTopLevelTheorem('module\nnamespace A\ntheorem _root_.top : True := trivial\nend A\n'), 'top');
  assert.equal(
    lastTopLevelTheorem('module\nnamespace A\ntheorem «weird name» : True := trivial\nend A\n'),
    'A.weird name'
  );
  assert.equal(lastTopLevelTheorem('module\ndef notATheorem : Nat := 0\n'), null);
  // A theorem after `open … in` or `set_option … in` on its line.
  assert.equal(
    lastTopLevelTheorem('module\nnamespace A\nopen Nat in theorem viaOpen : True := trivial\nend A\n'),
    'A.viaOpen'
  );
  assert.equal(
    lastTopLevelTheorem('module\nset_option maxHeartbeats 400000 in\n@[simp] theorem viaOption : True := trivial\n'),
    'viaOption'
  );
  assert.equal(
    lastTopLevelTheorem('module\nopen A in set_option x 1 in open B C in private theorem hidden : True := trivial\n'),
    null
  );
  assert.equal(lastTopLevelTheorem('module\nopen A in open B in theorem nested : True := trivial\n'), 'nested');
  // #179: a quoted name is read whole: an ` in ` inside it starts no command.
  assert.equal(
    lastTopLevelTheorem('module\ntheorem real : True := trivial\nopen «foo in theorem another test»\n'),
    'real'
  );
  assert.equal(lastTopLevelTheorem('module\nopen «a in b» in theorem quoted : True := trivial\n'), 'quoted');
  // Quoted text in a comment is not a quoted name: the command after it is still found.
  assert.equal(
    lastTopLevelTheorem(
      'module\ntheorem earlier : True := trivial\n/- «foo bar» -/ theorem actual : True := trivial\n'
    ),
    'actual'
  );
  // Many unclosed « on a line are scanned once.
  const scanned = performance.now();
  assert.equal(lastTopLevelTheorem('module\n-- ' + '«'.repeat(120_000) + '\ntheorem last : True := trivial\n'), 'last');
  assert.ok(performance.now() - scanned < 1000);
  // A comment keeps its words out of the scan, and a quoted name with characters outside the BMP keeps its offsets.
  assert.equal(
    lastTopLevelTheorem(
      'module\n-- open A in theorem commented : True\nopen «𝔽 in x» in theorem astral : True := trivial\n'
    ),
    'astral'
  );
  // Many prefixes before a command that is not a theorem are read in linear time.
  const started = performance.now();
  assert.equal(lastTopLevelTheorem('module\n' + 'open A in '.repeat(60) + 'def notATheorem : Nat := 0\n'), null);
  assert.ok(performance.now() - started < 1000);
  // A comment between the keyword and the name is skipped, for a namespace too.
  assert.equal(
    lastTopLevelTheorem(
      'module\nnamespace /- outer -/ N\npublic theorem /- main result -/ claim : True := trivial\nend N\n'
    ),
    'N.claim'
  );
});

test('#179 (CH-55329): supplied files get the source audit before anything is prepared, naming each file, line and attribute', async (t) => {
  const directory = await folder(t);
  const main = path.join(directory, 'Kourovka1035.lean');
  const verification = path.join(directory, 'Verification.lean');
  const body = [
    'module',
    '',
    'public import Mathlib.Data.Nat.Basic',
    '',
    '@[ext]',
    'structure Block where',
    '  x : Nat',
    '',
  ];
  await fs.writeFile(main, body.join('\n') + 'public theorem main (n : Nat) : n = n := rfl\n');
  await fs.writeFile(
    verification,
    'module\n\npublic import Kourovka1035\n\ntheorem restatement (n : Nat) : n = n := main n\n'
  );
  const lines = await stopped(readSuppliedProof({ main, verification }));
  assert.equal(
    lines[0],
    'The supplied proof uses Lean source the check refuses. Change it and run this again. Nothing was started or recorded, and nothing was spent.'
  );
  assert.equal(lines.length, 2);
  assert.match(
    lines[1]!,
    /^ {2}Kourovka1035\.lean:5: Forbidden Lean source mechanism: attribute\. Remove @\[ext\]: only the @\[simp\] and @\[expose\] attributes are supported\. Instead of @\[ext\], /u
  );
  // Both files, each with its first refusal; a legacy header is not converted while the audit refuses it.
  await fs.writeFile(main, 'import Mathlib.Data.Nat.Basic\n\n@[ext]\nstructure Block where\n  x : Nat\n');
  await fs.writeFile(verification, 'module\n\npublic import Kourovka1035\n\nattribute [instance] foo\n');
  const both = await stopped(readSuppliedProof({ main, verification }));
  assert.match(both[0]!, /^The supplied files use Lean source the check refuses\./u);
  assert.deepEqual(
    both.slice(1).map((line) => line.split(': Forbidden')[0]),
    ['  Kourovka1035.lean:3', '  Verification.lean:5']
  );
  assert.match(both[2]!, /Remove the command attribute \[instance\]: .* Declare a typeclass instance with instance/u);
  await assert.rejects(fs.stat(path.join(directory, 'module-form')), { code: 'ENOENT' });
  // A file whose literals cannot be read safely is refused too.
  await fs.writeFile(main, 'module\n\ndef s := "unclosed\n');
  await fs.writeFile(verification, 'module\n\npublic import Kourovka1035\n');
  assert.match(
    (await stopped(readSuppliedProof({ main, verification })))[1]!,
    /^ {2}Kourovka1035\.lean:3: Forbidden Lean source mechanism: unsupported string or comment syntax\./u
  );
});

test('#179 (CH-55329): a failed supplied check shows the first diagnostic at a position with its continuation, warnings included', () => {
  const run = (stdout: string, stderr = '') => ({ stdout, stderr }) as unknown as VerificationCommandRun;
  // Lake under --wfail: the warning is what failed the build, and has no "error" in it.
  assert.deepEqual(
    leanErrors([
      run(
        [
          '⚠ [2/3] Built Main',
          "warning: ././Main.lean:7:8: declaration uses 'sorry'",
          'error: build failed',
          'Some required targets logged failures:',
          '- Main',
        ].join('\n')
      ),
    ]),
    ["  warning: ././Main.lean:7:8: declaration uses 'sorry'", '  error: build failed']
  );
  // An error's goal continues it, up to the next entry; trailing blank lines are dropped.
  assert.deepEqual(
    leanErrors([
      run(
        [
          '✖ [2/3] Building Main',
          'trace: .> LEAN_PATH=/x lean ././Main.lean',
          'error: ././Main.lean:5:2: unsolved goals',
          'n : Nat',
          '⊢ n + 0 = n',
          '',
          'error: ././Main.lean:9:0: unknown identifier ' + "'foo'",
          'error: Lean exited with code 1',
          'error: build failed',
        ].join('\n'),
        'error: build failed\n'
      ),
    ]),
    [
      '  error: ././Main.lean:5:2: unsolved goals',
      '    n : Nat',
      '    ⊢ n + 0 = n',
      "  error: ././Main.lean:9:0: unknown identifier 'foo'",
      '  error: Lean exited with code 1',
      '  error: build failed',
    ]
  );
  // A continuation line that says "error" is not repeated among the other error lines.
  assert.deepEqual(
    leanErrors([run('error: ./Main.lean:5:2: type mismatch\n  x : error type\nerror: Lean exited with code 1')]),
    ['  error: ./Main.lean:5:2: type mismatch', '      x : error type', '  error: Lean exited with code 1']
  );
  // Without --wfail a warning can come first: the error that failed the build leads, with its continuation.
  assert.deepEqual(
    leanErrors([
      run(
        [
          'warning: ././Main.lean:5:8: Nat.foo has been deprecated',
          'error: ././Main.lean:30:2: type mismatch',
          '  h',
          'has type',
          '  a = b : Prop',
          'error: Lean exited with code 1',
        ].join('\n')
      ),
    ]),
    [
      '  error: ././Main.lean:30:2: type mismatch',
      '      h',
      '    has type',
      '      a = b : Prop',
      '  error: Lean exited with code 1',
    ]
  );
  // Lean's own form, a long continuation bounded, and no positioned message at all.
  const long = leanErrors([
    run(['Main.lean:3:2: error: type mismatch', ...Array.from({ length: 40 }, (_, i) => '  line ' + i)].join('\n')),
  ]);
  assert.equal(long[0], '  Main.lean:3:2: error: type mismatch');
  assert.equal(long.length, 25);
  assert.deepEqual(leanErrors([run('error: unknown package Foo\nerror: build failed')]), [
    '  error: unknown package Foo',
    '  error: build failed',
  ]);
});

test('#192 W8c: a supplied type a terminal cannot show verbatim stops before the check starts', () => {
  assert.equal(suppliedDisplayStop('Demo.shown', '∀ (n : ℕ), n = n'), null);
  assert.deepEqual(suppliedDisplayStop('Demo.hidden', 'x = \u202Ey')?.lines, [
    'The type of Demo.hidden contains characters a terminal cannot show verbatim, so it cannot be shown for review. Restate it without them (or name another theorem with --declaration). Nothing was started or recorded, and nothing was spent.',
  ]);
});

test('#192 W8b: supplied files are read as given; a legacy header gets a module-form copy and nothing else', async (t) => {
  const directory = await folder(t);
  const main = path.join(directory, 'Main.lean');
  const verification = path.join(directory, 'Verification.lean');
  const moduleMain = 'module\n\npublic import Mathlib.Data.Nat.Basic\n\npublic theorem main (n : Nat) : n = n := rfl\n';
  await fs.writeFile(main, moduleMain);
  await fs.writeFile(verification, 'module\n\npublic import Main\n\ntheorem restatement (n : Nat) : n = n := main n\n');
  const read = await readSuppliedProof({ main, verification });
  assert.deepEqual(
    [read.main.relativePath, read.verification.relativePath, read.declaration, read.sourceSha256],
    ['Main.lean', 'Verification.lean', 'main', verificationSha256(Buffer.from(moduleMain))]
  );
  assert.equal((await readSuppliedProof({ main, verification, declaration: 'Other.thm' })).declaration, 'Other.thm');

  // A legacy main file: the converted copy is written beside it, the module-form Verification.lean is named as it is.
  const legacy = 'import Mathlib.Data.Nat.Basic\n\ntheorem main (n : Nat) : n = n := rfl\n';
  await fs.writeFile(main, legacy);
  const lines = await stopped(readSuppliedProof({ main, verification }));
  assert.match(lines[0]!, /must start with `module` and `public import` lines\. Main\.lean has the legacy header/);
  assert.match(lines[0]!, /Nothing was started or recorded, and nothing was spent\./);
  const copy = path.join(directory, 'module-form', 'Main.lean');
  assert.deepEqual(lines.slice(1), [
    'Review the converted copy, then supply it:',
    `  --proof ${copy} --proof ${verification}`,
  ]);
  assert.equal((await fs.stat(copy)).mode & 0o777, 0o600, 'a converted copy is private until it is supplied');
  const converted = await fs.readFile(copy, 'utf8');
  assert.match(converted, /^module\npublic import Mathlib\.Data\.Nat\.Basic\n/);
  assert.match(converted, /@\[expose\] public section\n+theorem main/);
  assert.equal(await fs.readFile(main, 'utf8'), legacy, 'the input itself is never changed');
  // Again: the same copy stands; a different file in its place is never overwritten.
  assert.deepEqual(await stopped(readSuppliedProof({ main, verification })), lines);
  await fs.writeFile(copy, 'something else\n');
  assert.match((await stopped(readSuppliedProof({ main, verification })))[0]!, /already holds something else/);
  assert.equal(await fs.readFile(copy, 'utf8'), 'something else\n');

  // A legacy file with no imports at all is converted too.
  const bare = path.join(directory, 'bare');
  await fs.mkdir(bare);
  await fs.writeFile(path.join(bare, 'Main.lean'), 'theorem main : True := trivial\n');
  await fs.copyFile(verification, path.join(bare, 'Verification.lean'));
  await stopped(
    readSuppliedProof({ main: path.join(bare, 'Main.lean'), verification: path.join(bare, 'Verification.lean') })
  );
  assert.equal(
    await fs.readFile(path.join(bare, 'module-form', 'Main.lean'), 'utf8'),
    'module\n\n@[expose] public section\n\ntheorem main : True := trivial\n'
  );
  // A copy made readable by others is not reused, and a module-form link is never written through.
  await fs.chmod(path.join(bare, 'module-form', 'Main.lean'), 0o644);
  assert.match(
    (
      await stopped(
        readSuppliedProof({ main: path.join(bare, 'Main.lean'), verification: path.join(bare, 'Verification.lean') })
      )
    )[0]!,
    /already holds something else \(or is not a private file of yours\)/
  );
  const elsewhere = path.join(directory, 'elsewhere');
  await fs.mkdir(elsewhere);
  await fs.rm(path.join(bare, 'module-form'), { recursive: true });
  await fs.symlink(elsewhere, path.join(bare, 'module-form'));
  assert.match(
    (
      await stopped(
        readSuppliedProof({ main: path.join(bare, 'Main.lean'), verification: path.join(bare, 'Verification.lean') })
      )
    )[0]!,
    /module-form is not a folder of yours/
  );
  assert.deepEqual(await fs.readdir(elsewhere), []);
  // A folder that cannot be written stops with what to do.
  await fs.rm(path.join(bare, 'module-form'));
  await fs.chmod(bare, 0o500);
  try {
    if (process.getuid?.() !== 0)
      assert.match(
        (
          await stopped(
            readSuppliedProof({
              main: path.join(bare, 'Main.lean'),
              verification: path.join(bare, 'Verification.lean'),
            })
          )
        )[0]!,
        /could not be written to .*module-form \(EACCES\)\. Copy the files to a folder you can write to/
      );
  } finally {
    await fs.chmod(bare, 0o700);
  }

  // The privacy check runs before anything is written: a refused file leaves no converted copy.
  await fs.rm(path.join(directory, 'module-form'), { recursive: true });
  await assert.rejects(
    readSuppliedProof({ main, verification }, (text) => {
      if (text.includes('theorem main')) throw new Error('private material');
    }),
    /private material/
  );
  await assert.rejects(fs.stat(path.join(directory, 'module-form')), { code: 'ENOENT' });
  // The copy's command keeps a --declaration given, each word quoted as the shell needs.
  const spaced = path.join(directory, 'my dir');
  await fs.mkdir(spaced);
  await fs.copyFile(main, path.join(spaced, 'Main.lean'));
  await fs.copyFile(verification, path.join(spaced, 'Verification.lean'));
  assert.equal(
    (
      await stopped(
        readSuppliedProof({
          main: path.join(spaced, 'Main.lean'),
          verification: path.join(spaced, 'Verification.lean'),
          declaration: "main'",
        })
      )
    ).at(-1),
    `  --proof '${spaced}/module-form/Main.lean' --proof '${spaced}/Verification.lean' --declaration 'main'\\'''`
  );

  // A main file whose name is not a Lean module, one with no theorem, and one that cannot be read.
  const dashed = path.join(directory, 'my-main.lean');
  await fs.writeFile(dashed, moduleMain);
  assert.match(
    (await stopped(readSuppliedProof({ main: dashed, verification })))[0]!,
    /must be a Lean module name .*my-main\.lean is not/
  );
  await fs.writeFile(main, 'module\n\npublic def onlyADef : Nat := 0\n');
  assert.match((await stopped(readSuppliedProof({ main, verification })))[0]!, /has no top-level theorem to check/);
  assert.match(
    (await stopped(readSuppliedProof({ main: path.join(directory, 'Missing.lean'), verification })))[0]!,
    /Missing\.lean could not be read \(ENOENT\)/
  );
});

test('#192 W8b: the local check passes a complete supplied proof and stops one Lean refuses, saying what to fix', {
  skip: !toolchainRoot,
  timeout: 10 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the pinned fixture.'),
  });
  assert.ok(toolchain);
  const directory = await folder(t);
  const root = path.join(directory, 'private');
  await fs.mkdir(root);
  const main = path.join(directory, 'Main.lean');
  const verification = path.join(directory, 'Verification.lean');
  // Its instance is its own: a supplied file is audited as a final source, not as a drafted statement.
  await fs.writeFile(
    main,
    'module\n\npublic import Mathlib.Data.Nat.Basic\n\n@[expose] public section\n\nnamespace Demo\n' +
      'def Good (n : Nat) : Prop := 1 ≤ n\n' +
      'instance : Inhabited (Fin 1) := ⟨0⟩\n' +
      'theorem helper : True := trivial\n' +
      'theorem good_succ (n : Nat) (hn : Good n) : Good (n + 1) := Nat.le_succ_of_le hn\n' +
      'end Demo\n'
  );
  const restatement =
    'module\n\npublic import Main\n\n' +
    'theorem good_succ_unfolded (n : Nat) (hn : 1 ≤ n) : 1 ≤ n + 1 := Demo.good_succ n hn\n';
  await fs.writeFile(
    verification,
    restatement + 'theorem witness : ∃ n : Nat, ∃ _h : 1 ≤ n, True := ⟨1, by decide, trivial⟩\n'
  );
  const sources = await readSuppliedProof({ main, verification });
  assert.equal(sources.declaration, 'Demo.good_succ');
  const passed = await suppliedPreflight(sources, { root, toolchain, signal: t.signal });
  assert.equal(passed.checked.status, 'passed', passed.checked.cause ?? undefined);
  assert.equal(passed.frozen.declaration, 'Demo.good_succ');
  assert.equal(passed.frozen.relativePath, 'Main.lean');
  // Nothing is left behind but the stable (empty) recovery folder another check may share.
  assert.deepEqual(await fs.readdir(root), ['supplied-preflight']);
  assert.deepEqual(
    await fs.readdir(path.join(root, 'supplied-preflight')),
    [],
    'the local check leaves nothing behind'
  );

  // Without its witness, the check stops locally with what Verification.lean must hold.
  await fs.writeFile(verification, restatement);
  const lines = await stopped(
    suppliedPreflight(await readSuppliedProof({ main, verification }), { root, toolchain, signal: t.signal })
  );
  assert.match(lines[0]!, /^The supplied proof does not pass the Lean check: /);
  assert.match(lines[0]!, /prove a witness that they can all hold\. Nothing was started or recorded/);
  assert.match(lines[0]!, new RegExp(`pinned Lean ${toolchain.evidence.lean.replaceAll('.', '\\.')}`));

  assert.match(
    lines[1]!,
    /^When a hypothesis of Demo\.good_succ is a published theorem .* give --citations FILE\.json/
  );

  // A restatement over the main file's own definition is not one: the stop says the type must match once unfolded.
  await fs.writeFile(
    verification,
    'module\n\npublic import Main\n\n' +
      'theorem good_succ_again (n : Nat) (hn : Demo.Good n) : Demo.Good (n + 1) := Demo.good_succ n hn\n' +
      'theorem witness : ∃ n : Nat, ∃ _h : 1 ≤ n, True := ⟨1, by decide, trivial⟩\n'
  );
  const unrestated = await stopped(
    suppliedPreflight(await readSuppliedProof({ main, verification }), { root, toolchain, signal: t.signal })
  );
  assert.match(unrestated[0]!, /restatement is missing or has a different theorem type/);
  assert.match(
    unrestated[1]!,
    /^Lean must find the restatement's type definitionally equal to the type of Demo\.good_succ/
  );
});

test('a premise cited with --citations needs no proof that it holds; the claim itself is still refused', {
  skip: !toolchainRoot,
  timeout: 10 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the pinned fixture.'),
  });
  assert.ok(toolchain);
  const directory = await folder(t);
  const root = path.join(directory, 'private');
  await fs.mkdir(root);
  const at = (name: string) => path.join(directory, name);
  const proof = { main: at('Main.lean'), verification: at('Verification.lean'), citations: at('citations.json') };
  const cite = (premise: unknown) =>
    fs.writeFile(
      proof.citations,
      JSON.stringify({
        checked: 'Zero is a left identity, given that addition commutes.',
        premises: [
          {
            premise,
            paper: 'A. Author, On addition',
            theorem: 'Theorem 1',
            edition: 'Second edition',
            url: 'https://example.org/addition.txt',
            statement: 'Addition of natural numbers commutes.',
          },
        ],
      })
    );
  const check = async () => suppliedPreflight(await readSuppliedProof(proof), { root, toolchain, signal: t.signal });
  await fs.writeFile(
    proof.main,
    'module\n\npublic import Mathlib.Data.Nat.Basic\n\n@[expose] public section\n\n' +
      'def Commutes : Prop := ∀ a b : Nat, a + b = b + a\n' +
      'theorem zero_left (n : Nat) (hComm : Commutes) : 0 + n = n := (hComm 0 n).trans rfl\n'
  );
  const commutes = '∀ a b : Nat, a + b = b + a';
  const restatement =
    'module\n\npublic import Main\n\n' +
    `theorem restated (n : Nat) (hComm : ${commutes}) : 0 + n = n := zero_left n hComm\n`;
  await fs.writeFile(
    proof.verification,
    restatement +
      `theorem witness : (∃ _h : (${commutes}), True) → ∃ _n : Nat, ∃ _h : (${commutes}), True :=\n` +
      '  fun ⟨h, _⟩ => ⟨0, h, trivial⟩\n'
  );
  await cite('hComm');
  const passed = await check();
  assert.equal(passed.checked.status, 'passed', passed.checked.cause ?? undefined);
  // It is recorded as resting on the premise, never as an unconditional or witnessed proof.
  assert.equal(passed.checked.checker.nonvacuity, 'conditional_witness');
  assert.deepEqual(passed.scope?.hypotheses[0]?.binders, [2]);

  // The witness must assume exactly the cited premise.
  await fs.writeFile(proof.verification, restatement);
  const unwitnessed = await stopped(check());
  assert.match(unwitnessed[0]!, /^The supplied proof does not pass the Lean check: .*no checked joint witness/);
  assert.match(
    unwitnessed[1]!,
    /^With --citations, the witness assumes that each cited theorem holds: .*by position: 2\)/
  );

  // A name the theorem does not have, and a premise that is the conclusion, stop once the statement is read.
  await cite('hCommutes');
  assert.match(
    (await stopped(check()))[0]!,
    /^The citations cannot be used: the file names the premise hCommutes, which is not a parameter of zero_left \(its parameters: n, hComm\)/
  );
  await fs.writeFile(
    proof.main,
    'module\n\npublic import Mathlib.Data.Nat.Basic\n\n' +
      'public theorem zero_left (n : Nat) (hComm : 0 + n = n) : 0 + n = n := hComm\n'
  );
  await cite('hComm');
  assert.match((await stopped(check()))[0]!, /cites a premise that is the claim of zero_left itself/);
  assert.deepEqual(await fs.readdir(path.join(root, 'supplied-preflight')), []);
});
