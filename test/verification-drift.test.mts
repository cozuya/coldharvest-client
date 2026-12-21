// V3 (CH-119): a proof whose main file drifted from the approved statement is refused with each differing
// declaration named, every round starts from the approved main file, and the submit tool refuses a drifted one.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { auxiliaryProofDifference, definitionDrift, driftCause, driftHead } from '../src/launch/verification-drift.ts';
import { publicationReplayScript } from '../src/launch/publish/reproduction.ts';
import { executionMayHaveStarted } from '../src/providers/storage.ts';
import { acceptedFirstProofInventories } from '../src/launch/publish/evidence.ts';
import { approvedMainFindings, moduleSourcePosition, proofMainSource } from '../src/launch/verification-main-file.ts';
import { generatedStatementProposal } from '../src/launch/verification-inputs.ts';
import { canonicalTransportJson } from '@coldharvest/contracts/go-v2';
import {
  bindsApprovedTable,
  refusedOnlyForModuleForm,
  refusedByEarlierTypeMatch,
  restatementRefusal,
  restatementSmartUnfoldingAuditDriver,
  verificationDriftCause,
  withNamedDrift,
} from '../src/launch/verification-checker.ts';
import {
  approvedTypeRepresentation,
  convertedApprovalInventory,
  deriveModuleStatement,
  laterRoundBegun,
  nextRoundPrepared,
  afterModuleStatement,
  leanDecided,
  ModuleStatementFailure,
  moduleStatementStop,
  retainModuleStatementDiagnostics,
  referenceTablesFor,
  roundSeed,
  roundUnsent,
  readModuleStatement,
  withApprovedMain,
} from '../src/launch/verification-proof.ts';
import {
  approvedMainFile,
  sourceEvidenceInstruction,
  submittedSourceFindings,
} from '../src/launch/verification-submit-audit.ts';
import { verificationModuleName, verificationSha256 } from '../src/launch/verification-snapshot.ts';
import { VerificationProofSetupError } from '../src/launch/verification-scratch.ts';
import { VerificationDraftError, uncheckedRestatement } from '../src/launch/verification-checker.ts';
import { stagingPrefix } from '../src/persistence/atomic-file.ts';

const table = (nodes: unknown[][], definitions: unknown[][], theorem = 3) =>
  JSON.stringify({ format: 'expr-table-v1', theorem: [[], theorem], definitions, nodes });
// CH.N's value cites the proof lemma Lean made from a proof inside it.
const approvedTable = table(
  [
    ['const', '`Nat', []],
    ['const', '`CH.N._proof_1', []],
    ['app', 0, 1],
    ['const', '`True', []],
  ],
  [
    ['`CH.N', [], 0, 2],
    ['`CH.N._proof_1', [], 3, null],
  ]
);
// The same definitions, numbered differently, with the proof lemma under another name.
const renamedProof = table(
  [
    ['const', '`True', []],
    ['const', '`Nat', []],
    ['const', '`CH.N._proof_8', []],
    ['app', 1, 2],
  ],
  [
    ['`CH.N', [], 1, 3],
    ['`CH.N._proof_8', [], 0, null],
  ],
  0
);
const changedValue = table(
  [
    ['const', '`Nat', []],
    ['const', '`CH.N._proof_1', []],
    ['app', 0, 0],
    ['const', '`True', []],
  ],
  [
    ['`CH.N', [], 0, 2],
    ['`CH.N._proof_1', [], 3, null],
  ]
);

test('V3: tables compare declaration by declaration, whatever their node numbering', () => {
  const renumbered = table(
    [
      ['const', '`True', []],
      ['const', '`Nat', []],
      ['const', '`CH.N._proof_1', []],
      ['app', 1, 2],
    ],
    [
      ['`CH.N', [], 1, 3],
      ['`CH.N._proof_1', [], 0, null],
    ],
    0
  );
  assert.deepEqual(definitionDrift(approvedTable, renumbered, 'CH.main'), []);
  const proofs = definitionDrift(approvedTable, renamedProof, 'CH.main')!;
  assert.deepEqual(
    proofs.map(({ declaration, change }) => [declaration, change]),
    [
      ['CH.N', 'value'],
      ['CH.N._proof_1', 'missing'],
      ['CH.N._proof_8', 'added'],
    ]
  );
  const value = definitionDrift(approvedTable, changedValue, 'CH.main')!;
  assert.deepEqual(
    value.map(({ declaration, change }) => [declaration, change]),
    [['CH.N', 'value']]
  );
  assert.match(value[0]!.expected!, /^[0-9a-f]{64}$/u);
  assert.notEqual(value[0]!.expected, value[0]!.actual);
  const parsed = JSON.parse(approvedTable);
  const theorem = table(parsed.nodes, parsed.definitions, 0);
  assert.deepEqual(
    definitionDrift(approvedTable, theorem, 'CH.main')!.map(({ declaration, change }) => [declaration, change]),
    [['CH.main', 'type']]
  );
  // A child that does not precede its parent, or another format, is unreadable.
  assert.equal(definitionDrift(approvedTable, table([['app', 0, 0]], [], 0), 'CH.main'), null);
  assert.equal(definitionDrift(approvedTable, '{"format":"expr-table-v2"}', 'CH.main'), null);
});

test('V3: the cause names each differing declaration with its digests, within the receipt limit', () => {
  const lemmas = driftCause(definitionDrift(approvedTable, renamedProof, 'CH.main')!);
  assert.ok(lemmas.startsWith(driftHead + ' Differs: CH.N (value expected '));
  assert.match(lemmas, /CH\.N\._proof_1 \(approved, missing here; type [0-9a-f]{12}\)/u);
  assert.match(lemmas, /CH\.N\._proof_8 \(not approved; type [0-9a-f]{12}\)/u);
  const value = driftCause(definitionDrift(approvedTable, changedValue, 'CH.main')!);
  assert.match(value, /CH\.N \(value expected [0-9a-f]{12}, actual [0-9a-f]{12}\)\. Restore/u);
  const many = Array.from({ length: 200 }, (_, index) => ({
    declaration: 'CH.Definition' + index,
    change: 'value' as const,
    expected: 'a'.repeat(64),
    actual: 'b'.repeat(64),
  }));
  const bounded = driftCause(many);
  assert.ok(bounded.length <= 2000, String(bounded.length));
  assert.match(bounded, /; … \d+ more\. Restore/u);
  assert.equal(driftCause([]), driftHead);
  // The approved table is a reference only when it hashes to the frozen digest; the module-form table is preferred.
  const frozen = { declaration: 'CH.main', typeRepresentationSha256: verificationSha256(approvedTable) };
  assert.equal(verificationDriftCause({ approved: approvedTable }, frozen, changedValue), value);
  const wrongDigest = { ...frozen, typeRepresentationSha256: 'f'.repeat(64) };
  assert.equal(verificationDriftCause({ approved: approvedTable }, wrongDigest, changedValue), null);
  assert.equal(verificationDriftCause({}, frozen, changedValue), null);
  assert.equal(verificationDriftCause({ approved: approvedTable }, frozen, approvedTable), null);
  assert.equal(
    verificationDriftCause({ approved: approvedTable, moduleForm: renamedProof }, frozen, changedValue),
    driftCause(definitionDrift(renamedProof, changedValue, 'CH.main')!)
  );
});

test('V3: a checked table binds only the frozen table or the derived module-form table, exactly', () => {
  const frozen = { typeRepresentationSha256: verificationSha256(approvedTable) };
  assert.equal(bindsApprovedTable(frozen, undefined, approvedTable), true);
  // Renamed proof lemmas alone do not bind; the module-form table derived for them does.
  assert.equal(bindsApprovedTable(frozen, undefined, renamedProof), false);
  assert.equal(bindsApprovedTable(frozen, renamedProof, renamedProof), true);
  assert.equal(bindsApprovedTable(frozen, renamedProof, changedValue), false);
  // Constructors named like proof lemmas: returning the other constructor is a different table.
  const constructors = (returned: string) =>
    table(
      [
        ['sort', 'Level.zero'],
        ['const', '`CH.T', []],
        ['const', '`CH.T.D._proof_1', []],
        ['const', '`CH.T.D._proof_2', []],
        ['const', returned, []],
      ],
      [
        ['`CH.T.D', [], 1, 4],
        ['`CH.T', [], 0, null],
        ['`CH.T.D._proof_1', [], 1, null],
        ['`CH.T.D._proof_2', [], 1, null],
      ],
      0
    );
  const first = constructors('`CH.T.D._proof_1');
  const second = constructors('`CH.T.D._proof_2');
  assert.equal(bindsApprovedTable({ typeRepresentationSha256: verificationSha256(first) }, first, second), false);
  assert.deepEqual(
    definitionDrift(first, second, 'CH.main')!.map(({ declaration, change }) => [declaration, change]),
    [['CH.T.D', 'value']]
  );
  // Two names that print alike: the table is not named (and never bound, as its digest differs).
  const alike = (value: number) =>
    table(
      [
        ['const', '`Nat', []],
        ['lit', '1'],
        ['lit', '2'],
      ],
      [
        ['`?x.y', [], 0, 1],
        ['`?x.y', [], 0, value],
      ],
      0
    );
  assert.equal(definitionDrift(alike(2), alike(1), 'CH.main'), null);
  assert.equal(
    bindsApprovedTable({ typeRepresentationSha256: verificationSha256(alike(2)) }, undefined, alike(1)),
    false
  );
  // Universe parameters are compared as a list.
  const levels = (names: string[]) =>
    table(JSON.parse(approvedTable).nodes, [
      ['`CH.N', names, 0, 2],
      ['`CH.N._proof_1', [], 3, null],
    ]);
  assert.equal(definitionDrift(levels(['`?a', '`?a,`?a']), levels(['`?a,`?a', '`?a']), 'CH.main')!.length, 1);
});

test('V3: the package reader compares the main table exactly with the approved or the recorded module-form digest', (t) => {
  const python = spawnSync('python3', ['-I', '-c', 'import sys; sys.exit(sys.version_info < (3, 9))']);
  if (python.status !== 0) return t.skip('python3 3.9+ is unavailable');
  const script = publicationReplayScript;
  const marker = "<<'PYTHON_REPLAY'\n";
  const body = script.slice(script.indexOf(marker) + marker.length, script.lastIndexOf('\nPYTHON_REPLAY'));
  const parsed = spawnSync('python3', ['-I', '-c', 'import ast, sys; ast.parse(sys.stdin.read())'], { input: body });
  assert.equal(parsed.status, 0, String(parsed.stderr));
  assert.match(body, /converted\.get\("typeRepresentationSha256"\)/u);
  assert.match(body, /converted\.get\("approvedSourceSha256"\) != receipt\["originalStatementSource"\]\["sha256"\]/u);
  assert.doesNotMatch(body, /proof_lemma/u);
});

// CH-119's shape: a legacy header and a linter-refused `<;>` inside a definition's proof field.
const statement = [
  'import Mathlib',
  '',
  'noncomputable section',
  '',
  'namespace CH',
  '',
  'def N : Subgroup (Fin 2 → ℤ) where',
  '  carrier := Set.univ',
  "  one_mem' := trivial",
  "  mul_mem' := by",
  '    intro a b _ _',
  '    simp <;> trivial',
  "  inv_mem' := fun _ => trivial",
  '',
  '/-- The main theorem. -/',
  'theorem main : N = ⊤ := by',
  '  sorry',
  '',
  'end CH',
  '',
].join('\n');
const approved = proofMainSource(statement);
const proof = approved
  .replace('public import Mathlib\n', 'public import Mathlib\npublic import CH.Proof\n')
  .replace('/-- The main theorem. -/', 'theorem helper : True := trivial\n\n/-- The main theorem. -/')
  .replace('    simp <;> trivial', '    simp; trivial')
  .replace('  sorry\n', '  exact CH.Proof.main\n');

test('V3: the client converts a legacy header to the module form the final build requires, the same way every time', () => {
  assert.equal(
    approved,
    'module\npublic import Mathlib\n\n@[expose] public section\n' + statement.slice('import Mathlib\n'.length)
  );
  assert.equal(proofMainSource(approved), approved);
  // A legacy file importing only Lean itself builds without the warning, and is used as it is.
  const core = statement.replace('import Mathlib', 'import Lean.Data.Json');
  assert.equal(proofMainSource(core), core);
});

test('CH-186214: generated proposals keep the submitted output, path, declaration and scope intact', () => {
  const scope = { checked: 'The synthetic claim.', omissions: [], hypotheses: [] };
  const draft = { kind: 'verify_statement' as const, relativePath: 'CH/Main.lean', declaration: 'CH.main', scope };
  for (const source of [
    statement,
    approved,
    statement.replaceAll('\n', '\r\n'),
    statement.replace('import Mathlib', 'import Lean'),
  ]) {
    const submitted = Object.freeze({ ...draft, source });
    const proposal = generatedStatementProposal(submitted);
    assert.deepEqual(proposal, {
      relativePath: draft.relativePath,
      declaration: draft.declaration,
      scope,
      bytes: Buffer.from(proofMainSource(source)),
    });
    assert.equal(submitted.source, source);
    assert.deepEqual(generatedStatementProposal({ ...submitted, source: proposal.bytes.toString() }), proposal);
  }
});

test('V3: the main file keeps the approved text; imports, helpers, tactic proofs in definitions and the proof are its own', () => {
  const check = (text: string) => approvedMainFindings(approved, text, 'CH.main', 'CH/Main.lean') ?? ['unchecked'];
  assert.deepEqual(check(approved), []);
  assert.deepEqual(check(proof), []);
  // A changed definition is named; its tactic proof is not part of the comparison, its other lines are.
  assert.deepEqual(check(proof.replace('carrier := Set.univ', 'carrier := ∅')), [
    'CH/Main.lean: these approved declarations differ from their approved text: def N. Restore each one verbatim; only a warning fix inside a tactic proof (by block) may differ.',
  ]);
  assert.match(check(proof.replace("inv_mem' := fun _ => trivial", "inv_mem' := by simp")).join('\n'), /def N/u);
  // The approved statement's own legacy header is not the approved main file's.
  assert.deepEqual(check(statement), [
    'CH/Main.lean: its header must begin with the approved lines exactly (module / public import Mathlib); you may only add import lines after them.',
    'CH/Main.lean: these approved declarations differ from their approved text: @[expose] public section. Restore each one verbatim; only a warning fix inside a tactic proof (by block) may differ.',
  ]);
  assert.match(check(proof.replace('N = ⊤', 'N ≤ ⊤')).join('\n'), /main theorem’s statement/u);
  assert.match(check(proof.replace('end CH\n', 'end CH\n\ntheorem extra : True := trivial\n')).join('\n'), /ending/u);
  // A helper between approved definitions is not allowed: it is not after every definition.
  assert.match(
    check(proof.replace('def N', 'theorem early : True := trivial\n\ndef N')).join('\n'),
    /approved text after the header must come first/u
  );
  // An approved file without one sorry and a recognizable main theorem is not checked before the build.
  assert.equal(approvedMainFindings(approved.replace('sorry', 'trivial'), proof, 'CH.main', 'CH/Main.lean'), null);
  assert.equal(approvedMainFindings(approved, proof, 'CH.other', 'CH/Main.lean'), null);
});

const source = (relativePath: string, text: string) => {
  const bytes = Buffer.from(text);
  return { relativePath, module: verificationModuleName(relativePath), bytes, sha256: verificationSha256(bytes) };
};

test('V3: each proof round starts from the approved main file whenever the last one drifted', () => {
  const main = { relativePath: 'CH/Main.lean', declaration: 'CH.main', source: approved };
  const other = source('CH/Proof.lean', 'module\n');
  const kept = withApprovedMain([other, source('CH/Main.lean', proof)], main);
  assert.equal(kept.restored, null);
  assert.equal(kept.sources.find(({ relativePath }) => relativePath === 'CH/Main.lean')!.bytes.toString(), proof);
  const drifted = source('CH/Main.lean', proof.replace('carrier := Set.univ', 'carrier := ∅'));
  const restored = withApprovedMain([drifted, other], main);
  assert.deepEqual(
    restored.sources.map(({ relativePath, bytes }) => [relativePath, bytes.toString()]),
    [
      ['CH/Main.lean', approved],
      ['CH/Proof.lean', 'module\n'],
    ]
  );
  assert.match(restored.restored!.join('\n'), /def N/u);
  // The same inputs give the same project, so a resumed round is prepared as it was.
  assert.deepEqual(withApprovedMain([drifted, other], main), restored);
  const missing = withApprovedMain([other], main);
  assert.deepEqual(missing.restored, ['CH/Main.lean: the approved main file is missing.']);
  assert.equal(missing.sources.length, 2);
});

test('V3: a round with a retained dispatch is prepared from the files that dispatch carried', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-v3-seed-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.chmod(root, 0o700);
  const main = { relativePath: 'CH/Main.lean', declaration: 'CH.main', source: approved };
  const other = source('CH/Proof.lean', 'module\n');
  const drifted = source('CH/Main.lean', proof.replace('carrier := Set.univ', 'carrier := ∅'));
  const restored = withApprovedMain([drifted, other], main);
  // No dispatch, or only its staging name (never published): restored.
  assert.deepEqual(await roundSeed(root, [drifted, other], main), restored);
  const staged = stagingPrefix('proof-dispatch.json') + '6a1d6c55-1b51-4b4f-9a43-2c1f1d1e0c11.tmp';
  await fs.writeFile(path.join(root, staged), '{}', { mode: 0o600 });
  assert.deepEqual(await roundSeed(root, [drifted, other], main), restored);
  await fs.rm(path.join(root, staged));
  const dispatch = (files: { relativePath: string; sha256: string }[]) =>
    fs.writeFile(
      path.join(root, 'proof-dispatch.json'),
      JSON.stringify({
        request: {
          user:
            'Current date: 2026-12-01\n\nTask input (JSON):\n' +
            JSON.stringify({
              phase: 'proof',
              projectFiles: files.map(({ relativePath, sha256 }) => ({ relativePath, sha256 })),
            }),
        },
      }),
      { mode: 0o600 }
    );
  // Sent with the restored main file (a V3 round): restored again, as sent.
  await dispatch(restored.sources);
  assert.deepEqual(await roundSeed(root, [drifted, other], main), restored);
  // Sent before V3 with the drifted file, or with an unreadable inventory: as it was, unrestored.
  await dispatch([drifted, other]);
  const unrestored = await roundSeed(root, [drifted, other], main);
  assert.equal(unrestored.restored, null);
  assert.equal(
    unrestored.sources.find(({ relativePath }) => relativePath === 'CH/Main.lean')!.bytes.toString(),
    drifted.bytes.toString()
  );
  await fs.writeFile(path.join(root, 'proof-dispatch.json'), '{}', { mode: 0o600 });
  assert.equal((await roundSeed(root, [drifted, other], main)).restored, null);
});

test('V3: the submit tool refuses a main file that departs from the approved text, naming the declaration', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-v3-submit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const execution = path.join(root, 'executions', 'e1');
  const scratch = path.join(root, 'scratch', 'e1');
  await fs.mkdir(execution, { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(scratch, 'CH'), { recursive: true });
  await fs.writeFile(path.join(scratch, 'CH', 'Proof.lean'), 'module\n\ntheorem main : True := trivial\n');
  // Without the approved main file (an older preparation), only the source audit runs.
  await fs.writeFile(path.join(scratch, 'CH', 'Main.lean'), proof.replace('carrier := Set.univ', 'carrier := ∅'));
  assert.deepEqual(await submittedSourceFindings(execution), []);
  await fs.writeFile(
    path.join(execution, approvedMainFile),
    JSON.stringify({ relativePath: 'CH/Main.lean', declaration: 'CH.main', source: approved }),
    { mode: 0o600 }
  );
  assert.deepEqual(await submittedSourceFindings(execution), [
    'CH/Main.lean: these approved declarations differ from their approved text: def N. Restore each one verbatim; only a warning fix inside a tactic proof (by block) may differ.',
  ]);
  await fs.writeFile(path.join(scratch, 'CH', 'Main.lean'), proof);
  assert.deepEqual(await submittedSourceFindings(execution), []);
  await fs.rm(path.join(scratch, 'CH', 'Main.lean'));
  assert.deepEqual(await submittedSourceFindings(execution), [
    'CH/Main.lean: the approved main file is missing. Restore it from approvedMain.',
  ]);
});

test('CH-55352: the submit audit names the evidence limits a project breaks, not only the source audit', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-size-submit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const execution = path.join(root, 'executions', 'e1');
  const scratch = path.join(root, 'scratch', 'e1');
  await fs.mkdir(execution, { recursive: true, mode: 0o700 });
  await fs.mkdir(scratch, { recursive: true });
  const module = (bytes: number) => {
    const head = 'module\n\n-- ';
    return head + 'x'.repeat(bytes - head.length - 1) + '\n';
  };
  // Without a profile limit, the contract's 4 MiB applies; a limit above it never raises it.
  await fs.writeFile(path.join(scratch, 'Data.lean'), module(4 * 1024 * 1024 + 1));
  const over =
    'Data.lean: 4,194,305 bytes is over the 4 MiB evidence limit for one Lean file, so the final check would never receive it. Split it into modules of at most 4 MiB each.';
  assert.deepEqual(await submittedSourceFindings(execution), [over]);
  assert.deepEqual(await submittedSourceFindings(execution, { maxFileBytes: 64 * 1024 * 1024 }), [over]);
  await fs.writeFile(path.join(scratch, 'Data.lean'), module(4 * 1024 * 1024));
  assert.deepEqual(await submittedSourceFindings(execution), []);
  // A profile's smaller limit is the one applied.
  assert.deepEqual(await submittedSourceFindings(execution, { maxFileBytes: 512 * 1024 }), [
    'Data.lean: 4,194,304 bytes is over the 512 KiB evidence limit for one Lean file, so the final check would never receive it. Split it into modules of at most 512 KiB each.',
  ]);
  // More bytes in all than the final check receives: named where the budget ran out.
  for (const name of ['B.lean', 'C.lean', 'D.lean', 'E.lean'])
    await fs.writeFile(path.join(scratch, name), module(4 * 1024 * 1024));
  assert.deepEqual(await submittedSourceFindings(execution), [
    'The Lean files together are over the 16 MiB the final check receives for a project (reached at E.lean). Make generated data smaller.',
  ]);
  for (const name of ['B.lean', 'C.lean', 'D.lean', 'E.lean', 'Data.lean']) await fs.rm(path.join(scratch, name));
  // More Lean files than the final check receives.
  for (let index = 0; index <= 256; index++)
    await fs.writeFile(
      path.join(scratch, 'M' + index + '.lean'),
      'module\n\ntheorem t' + index + ' : True := trivial\n'
    );
  assert.deepEqual(await submittedSourceFindings(execution), [
    'The project has more than 256 Lean files, and the final check receives at most 256. Merge small modules or remove unused ones.',
  ]);
  for (let index = 0; index <= 256; index++) await fs.rm(path.join(scratch, 'M' + index + '.lean'));
  // A profile's tighter capture limits apply, stated exactly. A file over the remaining budget is named for the
  // per-file limit too, and a later file is still compared with it, unread.
  const tight = { maxFileBytes: 1_000_000, retainedBytes: 1024 * 1024, maxFiles: 8, salvageFiles: 8 };
  await fs.writeFile(path.join(scratch, 'A.lean'), module(1_500_000));
  await fs.writeFile(path.join(scratch, 'B.lean'), module(700_000));
  await fs.writeFile(path.join(scratch, 'C.lean'), module(1_200_000));
  const perFile = (name: string, size: string) =>
    name +
    ': ' +
    size +
    ' bytes is over the 1,000,000 bytes evidence limit for one Lean file, so the final check would never receive it. Split it into modules of at most 1,000,000 bytes each.';
  assert.deepEqual(await submittedSourceFindings(execution, tight), [
    perFile('A.lean', '1,500,000'),
    'The Lean files together are over the 1 MiB the final check receives for a project (reached at A.lean). Make generated data smaller.',
    perFile('C.lean', '1,200,000'),
  ]);
  for (const name of ['A.lean', 'B.lean', 'C.lean']) await fs.rm(path.join(scratch, name));
  // The capture keeps salvageFiles files, or maxFiles from a profile without it.
  for (const name of ['P.lean', 'Q.lean', 'R.lean', 'S.lean']) await fs.writeFile(path.join(scratch, name), module(64));
  assert.deepEqual(await submittedSourceFindings(execution, { maxFiles: 2, salvageFiles: 3 }), [
    'The project has more than 3 Lean files, and the final check receives at most 3. Merge small modules or remove unused ones.',
  ]);
  assert.match(
    (await submittedSourceFindings(execution, { maxFiles: 3 }))[0]!,
    /^The project has more than 3 Lean files/u
  );
  // Malformed profile values leave the final check's bounds.
  assert.deepEqual(await submittedSourceFindings(execution, { maxFiles: 0, retainedBytes: '9', maxFileBytes: -1 }), []);
  // The proof instruction states the same limits.
  assert.equal(
    sourceEvidenceInstruction(tight),
    'The final check receives a Lean file only up to 1,000,000 bytes, and at most 8 Lean files and 1 MiB in all: split generated data, such as a large certificate, into modules within those limits.'
  );
  assert.equal(
    sourceEvidenceInstruction(undefined),
    'The final check receives a Lean file only up to 4 MiB, and at most 256 Lean files and 16 MiB in all: split generated data, such as a large certificate, into modules within those limits.'
  );
});

const reviewInput = (typeRepresentation: string) =>
  JSON.stringify({
    user:
      'Current date: 2026-12-07\n\nTask input (JSON):\n' +
      JSON.stringify({ phase: 'review', typeRepresentation, typeRepresentationFormat: 'expr-table-v1' }),
  });

test('V3: the approved table is read from the review that approved it, here or in the check it was reused from', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-v3-table-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const original = path.join(root, 'verify-original');
  const reused = path.join(root, 'verify-reused');
  const unrelated = path.join(root, 'verify-other');
  for (const directory of [original, reused, unrelated]) await fs.mkdir(directory, { mode: 0o700 });
  const write = (directory: string, name: string, text: string) =>
    fs.writeFile(path.join(directory, name), text, { mode: 0o600 });
  const review = { executionId: '049317e5-ee55-46fd-9993-11458c526744' };
  const frozen = { typeRepresentationSha256: verificationSha256(approvedTable) };
  // A file for another execution, or a table with another digest, is not the approved table.
  await write(unrelated, 'phase-' + review.executionId + '-a.json', reviewInput(changedValue));
  await write(unrelated, 'phase-00000000-0000-4000-8000-000000000000-a.json', reviewInput(approvedTable));
  const approval = { frozen, review, reusedApprovalFrom: '1a59e104-0c3e-4ed9-9ae5-d72f2a4b5487' } as never;
  assert.equal(await approvedTypeRepresentation(reused, approval), undefined);
  await write(original, 'phase-' + review.executionId + '-b.json', reviewInput(approvedTable));
  assert.equal(await approvedTypeRepresentation(reused, approval), approvedTable);
  // A check that did not reuse its approval reads only its own review.
  assert.equal(await approvedTypeRepresentation(reused, { frozen, review } as never), undefined);
  assert.equal(await approvedTypeRepresentation(original, { frozen, review } as never), approvedTable);
});

test('V3: a round refused before V3 is named from its own retained audit log', () => {
  const log = (typeRepresentation: string) =>
    Buffer.from(
      'build\n\nDeclaration types and transitive axioms:\ncommand\nstdout:\n' +
        JSON.stringify({
          declarations: [
            { declaration: 'CH.main', elaboratedType: 'True', typeRepresentation, axioms: [], role: 'main' },
          ],
          nativeSites: [],
          modules: ['CH.Main'],
          hasRestatement: true,
          witnessRequired: false,
          witnessed: false,
        }) +
        '\nstderr:\n\n'
    );
  const frozen = {
    declaration: 'CH.main',
    typeRepresentationSha256: verificationSha256(approvedTable),
    typeSha256: 'c'.repeat(64),
  };
  const checked = {
    status: 'failed' as const,
    cause: driftHead,
    checker: { mainTypeSha256: frozen.typeSha256 } as never,
    toolchain: {} as never,
    files: [{ relativePath: 'evidence/build.log', bytes: log(renamedProof), sha256: '' }],
  };
  const approved = { approved: approvedTable };
  const named = withNamedDrift(checked, approved, frozen);
  assert.equal(named.cause, driftCause(definitionDrift(approvedTable, renamedProof, 'CH.main')!));
  // Against the module-form table, the same round has nothing to name.
  assert.equal(withNamedDrift(checked, { ...approved, moduleForm: renamedProof }, frozen).cause, driftHead);
  // Any other cause, a missing table or a log without the audit is left as it was.
  assert.equal(
    withNamedDrift({ ...checked, cause: 'Lean build failed.' }, approved, frozen).cause,
    'Lean build failed.'
  );
  assert.equal(withNamedDrift(checked, {}, frozen).cause, driftHead);
  assert.equal(withNamedDrift({ ...checked, files: [] }, approved, frozen).cause, driftHead);
  // A round refused before V3 whose table is exactly the module-form table is checked again; any other refusal is
  // final: another table, no module-form table, another main type or cause, another elision, the frozen table.
  assert.equal(refusedOnlyForModuleForm(checked, renamedProof, frozen), true);
  assert.equal(refusedOnlyForModuleForm(named, renamedProof, frozen), true);
  const changed = { ...checked, files: [{ relativePath: 'evidence/build.log', bytes: log(changedValue), sha256: '' }] };
  assert.equal(refusedOnlyForModuleForm(changed, renamedProof, frozen), false);
  assert.equal(refusedOnlyForModuleForm(checked, undefined, frozen), false);
  assert.equal(
    refusedOnlyForModuleForm(
      { ...checked, checker: { mainTypeSha256: 'd'.repeat(64) } as never },
      renamedProof,
      frozen
    ),
    false
  );
  assert.equal(refusedOnlyForModuleForm({ ...checked, cause: 'Lean build failed.' }, renamedProof, frozen), false);
  assert.equal(
    refusedOnlyForModuleForm(checked, renamedProof, { ...frozen, instanceElision: { format: 'x' } as never }),
    false
  );
  const same = { ...checked, files: [{ relativePath: 'evidence/build.log', bytes: log(approvedTable), sha256: '' }] };
  assert.equal(refusedOnlyForModuleForm(same, approvedTable, frozen), false);
});

test('V3: a saved module-form outcome is used only for the approval, conversion, toolchain and table it was derived for', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-v3-module-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.chmod(root, 0o700);
  await fs.writeFile(path.join(root, 'statement.lean'), statement, { mode: 0o600 });
  const bytes = Buffer.from(statement);
  const review = { executionId: '049317e5-ee55-46fd-9993-11458c526744' };
  const approval = {
    frozen: { typeSha256: 'c'.repeat(64), typeRepresentationSha256: verificationSha256(approvedTable) },
    statement: { source: { sha256: verificationSha256(bytes), byteLength: bytes.byteLength } },
    toolchain: { lean: 'v4', mathlib: 'abc' },
    review,
  };
  const key = {
    converter: 'module-v1',
    approvedSourceSha256: verificationSha256(bytes),
    convertedSourceSha256: verificationSha256(Buffer.from(approved)),
    toolchain: approval.toolchain,
  };
  const record = {
    ...key,
    outcome: 'derived',
    approvedTypeRepresentationSha256: approval.frozen.typeRepresentationSha256,
    auxiliaryProofs: auxiliaryProofDifference(approvedTable, renamedProof),
    typeSha256: approval.frozen.typeSha256,
    typeRepresentationSha256: verificationSha256(renamedProof),
    typeRepresentation: renamedProof,
  };
  const save = (value: object) =>
    fs.writeFile(path.join(root, 'module-statement.json'), JSON.stringify(value), { mode: 0o600 });
  await save(record);
  // Without the approved table its difference cannot be confirmed.
  assert.equal(await readModuleStatement(root, approval as never), null);
  await fs.writeFile(path.join(root, 'phase-' + review.executionId + '-a.json'), reviewInput(approvedTable), {
    mode: 0o600,
  });
  assert.deepEqual(await readModuleStatement(root, approval as never), record);
  for (const changed of [
    { converter: 'module-v0' },
    { convertedSourceSha256: 'e'.repeat(64) },
    { toolchain: { lean: 'v5', mathlib: 'abc' } },
    { typeSha256: 'd'.repeat(64) },
    { approvedTypeRepresentationSha256: 'd'.repeat(64) },
    { auxiliaryProofs: { proofRows: [], citingDefinitions: [] } },
    { typeRepresentation: changedValue },
    { typeRepresentation: changedValue, typeRepresentationSha256: verificationSha256(changedValue) },
    { typeRepresentation: approvedTable, typeRepresentationSha256: verificationSha256(approvedTable) },
  ]) {
    await save({ ...record, ...changed });
    assert.equal(await readModuleStatement(root, approval as never), null, JSON.stringify(changed));
  }
  // The equal and failed outcomes carry no table.
  await save({ ...key, outcome: 'equal', typeRepresentationSha256: approval.frozen.typeRepresentationSha256 });
  assert.equal(await readModuleStatement(root, approval as never), null);
  await save({ ...key, outcome: 'failed', cause: 'The proposed Lean statement did not elaborate.' });
  assert.equal(await readModuleStatement(root, approval as never), null);
  assert.equal(
    moduleStatementStop('The proposed Lean statement did not elaborate.'),
    'The approved statement could not be checked in the module form every proof starts from: The proposed Lean statement did not elaborate. No further proof round was sent.'
  );
});

test('V3: a saved failed derivation stops the check before any proof round; a saved equal one needs no table', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-v3-derive-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.chmod(root, 0o700);
  await fs.writeFile(path.join(root, 'statement.lean'), statement, { mode: 0o600 });
  const bytes = Buffer.from(statement);
  const approval = {
    frozen: { typeSha256: 'c'.repeat(64), typeRepresentationSha256: verificationSha256(approvedTable) },
    statement: { source: { sha256: verificationSha256(bytes), byteLength: bytes.byteLength } },
    toolchain: { lean: 'v4', mathlib: 'abc' },
    review: { executionId: '049317e5-ee55-46fd-9993-11458c526744' },
  } as never;
  const key = {
    converter: 'module-v1',
    approvedSourceSha256: verificationSha256(bytes),
    convertedSourceSha256: verificationSha256(Buffer.from(approved)),
    toolchain: { lean: 'v4', mathlib: 'abc' },
  };
  const save = (value: object) =>
    fs.writeFile(path.join(root, 'module-statement.json'), JSON.stringify(value), { mode: 0o600 });
  // No toolchain is touched: both outcomes are read from disk.
  const derive = () => deriveModuleStatement(root, approval, null as never, new AbortController().signal);
  await save({ ...key, outcome: 'failed', cause: 'The proposed Lean statement did not elaborate.' });
  await assert.rejects(derive, (error: unknown) => {
    assert.ok(error instanceof ModuleStatementFailure && error.permanent);
    assert.equal(error.message, moduleStatementStop('The proposed Lean statement did not elaborate.'));
    return true;
  });
  await save({
    ...key,
    outcome: 'equal',
    typeRepresentationSha256: verificationSha256(approvedTable),
    warnings: 'statement-warnings-v1',
  });
  assert.equal(await derive(), null);
  // Names in a drift cause are shown as plain text.
  const odd = table(JSON.parse(approvedTable).nodes, [
    ['`CH.«N\u001b[2J»', [], 0, 2],
    ['`CH.N._proof_1', [], 3, null],
  ]);
  assert.doesNotMatch(JSON.stringify(definitionDrift(approvedTable, odd, 'CH.main')), /\\u001b/u);
});

test('CH-186214: a prepared statement requires an exact recheck tied to the same approval and project', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-exact-recheck-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = (file: string, text: string) => fs.writeFile(path.join(root, file), text, { mode: 0o600 });
  await write('statement.lean', approved);
  const sha256 = verificationSha256(approved);
  const approval = {
    draftPreparation: { converter: 'module-v1', submittedSourceSha256: verificationSha256(statement) },
    statement: { source: { sha256, byteLength: Buffer.byteLength(approved) } },
    sources: [{ relativePath: 'CH/Main.lean', sha256 }],
    frozen: { typeSha256: 'c'.repeat(64), typeRepresentationSha256: verificationSha256(approvedTable) },
  };
  const bound = {
    ...approval,
    toolchain: { lean: 'v4' },
    review: { executionId: '049317e5-ee55-46fd-9993-11458c526744' },
  };
  const key = {
    converter: 'module-v1',
    approvedSourceSha256: sha256,
    convertedSourceSha256: sha256,
    toolchain: bound.toolchain,
    approvalSha256: verificationSha256(canonicalTransportJson(approval)),
  };
  const save = (fields: object) => write('module-statement.json', JSON.stringify({ ...key, ...fields }));
  const derive = (overrides: object = {}) =>
    deriveModuleStatement(root, { ...bound, ...overrides } as never, null as never, t.signal);
  await write('phase-' + bound.review.executionId + '-a.json', reviewInput(approvedTable));
  await save({
    outcome: 'derived',
    approvedTypeRepresentationSha256: approval.frozen.typeRepresentationSha256,
    auxiliaryProofs: auxiliaryProofDifference(approvedTable, renamedProof),
    typeSha256: approval.frozen.typeSha256,
    typeRepresentationSha256: verificationSha256(renamedProof),
    typeRepresentation: renamedProof,
  });
  // Even a previously allowed auxiliary-proof-only change cannot stand in for exact re-elaboration.
  assert.equal(await readModuleStatement(root, bound as never), null);
  const equal = {
    outcome: 'equal',
    typeRepresentationSha256: approval.frozen.typeRepresentationSha256,
    warnings: 'statement-warnings-v1',
  };
  await save(equal);
  assert.equal(await derive(), null);
  // CH-125753: an equality saved before the build's warnings were checked is rechecked before the next round. Work
  // already returned is still judged against it as it is.
  const { warnings: _unchecked, ...before } = equal;
  await save(before);
  await assert.rejects(derive(), /retained approved project differs/);
  assert.equal(await deriveModuleStatement(root, bound as never, null as never, t.signal, false), null);
  for (const mismatch of [
    { draftPreparation: { ...approval.draftPreparation, submittedSourceSha256: '0'.repeat(64) } },
    { frozen: { ...approval.frozen, typeSha256: '0'.repeat(64) } },
    { statement: { ...approval.statement, scope: { hypotheses: [] } } },
    { sources: [] },
    { toolchain: { lean: 'v5' } },
  ]) {
    await save(equal);
    // A cache miss needs the approved project, deliberately absent here.
    await assert.rejects(derive(mismatch), /retained approved project differs/);
  }
});

test('CH-55532: a derivation that may pass next time says so and keeps why its commands stopped', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-v3-diagnostics-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.chmod(root, 0o700);
  const build = {
    args: ['/Users/someone/lake'],
    stdout: 'built',
    stderr: '',
    outcome: 'exited',
    exitCode: 0,
    outputLimited: false,
  };
  const inspect = {
    args: ['/Users/someone/lean', '--run', '/Users/someone/driver.lean'],
    stdout: '{"private":"/Users/someone/secret"}',
    stderr:
      '/Users/someone/secret/Main.lean:1:0: warning\nColdHarvest macOS solve job failed during footprint sampling.\n',
    outcome: 'unavailable',
    exitCode: null,
    outputLimited: false,
    // The receipt keeps no exit code for an unavailable command; the record keeps the observed one.
    auditObservation: { exitCode: 125, signal: null },
  };
  const error = new VerificationDraftError(
    'Lean statement inspection unavailable: the macOS job failed during footprint sampling.',
    [build, inspect] as never,
    true
  );
  const saved = await retainModuleStatementDiagnostics(root, error);
  assert.ok(
    saved &&
      path.dirname(saved) === root &&
      /^module-statement-diagnostics-[0-9a-f-]{36}\.json$/u.test(path.basename(saved))
  );
  assert.equal((await fs.stat(saved)).mode & 0o777, 0o600);
  const text = await fs.readFile(saved, 'utf8');
  assert.deepEqual(JSON.parse(text), {
    cause: 'Lean statement inspection unavailable: the macOS job failed during footprint sampling.',
    commands: [
      { outcome: 'exited', exitCode: 0, signal: null, outputLimited: false, diskLimit: null, reason: null },
      {
        outcome: 'unavailable',
        exitCode: 125,
        signal: null,
        outputLimited: false,
        diskLimit: null,
        reason: 'the macOS job failed during footprint sampling',
      },
    ],
  });
  // No argument, output or other stderr is kept.
  assert.doesNotMatch(text, /someone|private|warning|driver/u);
  assert.equal(await retainModuleStatementDiagnostics(root, new VerificationDraftError('no command')), null);
  // The stop says a retry continues; a failure Lean decided keeps its final wording.
  const transient = new ModuleStatementFailure(error.message, false, saved);
  assert.equal(transient.diagnostics, saved);
  assert.equal(
    transient.message,
    'The approved statement could not be checked in the module form every proof starts from: ' +
      'Lean statement inspection unavailable: the macOS job failed during footprint sampling. No further proof round ' +
      'was sent. Run verify again to retry this step; the approved statement and the work already paid for are kept.'
  );
  // Lean's verdict, and a retained file that differs, cannot pass on a retry: neither says to retry.
  assert.match(new ModuleStatementFailure('did not elaborate', true).message, /No further proof round was sent\.$/u);
  assert.match(
    new ModuleStatementFailure('the retained approved statement differs', false, null, false).message,
    /differs\. No further proof round was sent\.$/u
  );
  assert.equal(new ModuleStatementFailure('did not elaborate', true).diagnostics, null);
});

test('V3: only a failure Lean decided is saved; any other is tried again, and a stale saved outcome is replaced', async (t) => {
  const exited = {
    outcome: 'exited',
    exitCode: 1,
    stdout: '',
    stderr: 'CH/Main.lean:12:4: error: unknown identifier',
  } as never;
  // A build tool or host failure that exits is not Lean's verdict on the statement.
  const diskFull = { outcome: 'exited', exitCode: 1, stdout: '', stderr: 'error: No space left on device' } as never;
  assert.equal(
    leanDecided(new VerificationDraftError('The proposed Lean statement did not elaborate.', [diskFull])),
    false
  );
  assert.equal(
    leanDecided(new VerificationDraftError('The proposed Lean statement did not elaborate.', [exited])),
    true
  );
  for (const outcome of ['timeout', 'oom', 'interrupted', 'unavailable'])
    assert.equal(
      leanDecided(new VerificationDraftError('stopped', [exited, { ...(exited as object), outcome } as never])),
      false,
      outcome
    );
  assert.equal(leanDecided(new VerificationDraftError('stopped', [exited], true)), false);
  assert.equal(leanDecided(new VerificationDraftError('no command')), false);
  assert.equal(leanDecided(new Error('sandbox')), false);
  // #179 (B2): a generated restatement check Lean stopped ends the check with Lean's reason, once: never retryable.
  const stopped = uncheckedRestatement('maximum recursion depth has been reached\nuse `set_option maxRecDepth`', [
    { ...(exited as object), stderr: '' } as never,
  ]);
  assert.equal(stopped.retryable, false);
  assert.equal(leanDecided(stopped), true);
  assert.equal(
    stopped.message,
    'Lean could not finish checking the generated restatement type (maximum recursion depth has been reached use `set_option maxRecDepth`). Draft the statement with simpler definitions.'
  );
  assert.equal(
    uncheckedRestatement(undefined, []).message,
    'Lean could not finish checking the generated restatement type. Draft the statement with simpler definitions.'
  );
  // A saved outcome under another converter is removed and derived again. Here the approved project is missing, a
  // failure that is not Lean's, so nothing is saved and the next run tries again.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-v3-rederive-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.chmod(root, 0o700);
  await fs.writeFile(path.join(root, 'statement.lean'), statement, { mode: 0o600 });
  const bytes = Buffer.from(statement);
  const approval = {
    frozen: { typeSha256: 'c'.repeat(64), typeRepresentationSha256: verificationSha256(approvedTable) },
    statement: {
      relativePath: 'CH/Main.lean',
      source: { sha256: verificationSha256(bytes), byteLength: bytes.byteLength },
    },
    toolchain: { lean: 'v4', mathlib: 'abc' },
    review: { executionId: '049317e5-ee55-46fd-9993-11458c526744' },
    sources: [],
  } as never;
  await fs.writeFile(
    path.join(root, 'module-statement.json'),
    JSON.stringify({
      converter: 'module-v0',
      approvedSourceSha256: verificationSha256(bytes),
      convertedSourceSha256: verificationSha256(Buffer.from(approved)),
      toolchain: { lean: 'v4', mathlib: 'abc' },
      outcome: 'failed',
      cause: 'old',
    }),
    { mode: 0o600 }
  );
  await assert.rejects(
    deriveModuleStatement(root, approval, null as never, new AbortController().signal),
    (error: unknown) =>
      error instanceof ModuleStatementFailure &&
      !error.permanent &&
      /retained approved project differs/u.test(error.message)
  );
  await assert.rejects(fs.access(path.join(root, 'module-statement.json')));
  // Lean's verdict ends the check, staged and publishable; any other failure pauses it to try again.
  assert.equal(afterModuleStatement(null), 'send');
  assert.equal(afterModuleStatement({} as never), 'send');
  assert.equal(afterModuleStatement(new ModuleStatementFailure('did not elaborate', true)), 'end');
  assert.equal(afterModuleStatement(new ModuleStatementFailure('timeout', false)), 'pause');
  assert.ok(new ModuleStatementFailure('x', true) instanceof VerificationProofSetupError);
  // A retained round's verdict waits for a derivation that may pass next time; it is never judged against the frozen
  // table alone meanwhile.
  const transient = new ModuleStatementFailure('timeout', false);
  assert.equal(referenceTablesFor(transient, approvedTable), transient);
  assert.deepEqual(referenceTablesFor(new ModuleStatementFailure('did not elaborate', true), approvedTable), {
    approved: approvedTable,
    moduleForm: undefined,
  });
  assert.deepEqual(referenceTablesFor({ typeRepresentation: renamedProof } as never, approvedTable), {
    approved: approvedTable,
    moduleForm: renamedProof,
  });
  assert.deepEqual(referenceTablesFor(null, approvedTable), { approved: approvedTable, moduleForm: undefined });
});

test('V3: a round waits for the module form only while it is unsent; retained rounds are reconciled first', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-v3-unsent-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.chmod(root, 0o700);
  assert.equal(await roundUnsent(root), true);
  await fs.writeFile(path.join(root, 'admission.json'), '{}', { mode: 0o600 });
  await fs.writeFile(
    path.join(root, stagingPrefix('proof-dispatch.json') + '6a1d6c55-1b51-4b4f-9a43-2c1f1d1e0c11.tmp'),
    '{}',
    {
      mode: 0o600,
    }
  );
  assert.equal(await roundUnsent(root), true);
  await fs.writeFile(path.join(root, 'proof-dispatch.json'), '{}', { mode: 0o600 });
  assert.equal(await roundUnsent(root), false);
});

test('V3 2(a): a derived table may differ from the approved one only in auxiliary proof rows and their owners’ citations', () => {
  assert.deepEqual(auxiliaryProofDifference(approvedTable, approvedTable), { proofRows: [], citingDefinitions: [] });
  assert.deepEqual(auxiliaryProofDifference(approvedTable, renamedProof), {
    proofRows: ['CH.N._proof_1', 'CH.N._proof_8'],
    citingDefinitions: ['CH.N'],
  });
  // A definition's value changed by the conversion is refused, as is a changed main theorem type.
  assert.equal(auxiliaryProofDifference(approvedTable, changedValue), null);
  const parsed = JSON.parse(renamedProof);
  assert.equal(auxiliaryProofDifference(approvedTable, table(parsed.nodes, parsed.definitions, 1)), null);
  // A definition citing another definition's auxiliary proof is not its own: refused.
  const foreign = table(
    [
      ['const', '`True', []],
      ['const', '`Nat', []],
      ['const', '`CH.M._proof_1', []],
      ['app', 1, 2],
      ['lit', '0'],
    ],
    [
      ['`CH.N', [], 1, 3],
      ['`CH.M', [], 1, 4],
      ['`CH.M._proof_1', [], 0, null],
    ],
    0
  );
  const withM = table(
    [
      ['const', '`Nat', []],
      ['const', '`CH.N._proof_1', []],
      ['app', 0, 1],
      ['const', '`True', []],
      ['lit', '0'],
    ],
    [
      ['`CH.N', [], 0, 2],
      ['`CH.N._proof_1', [], 3, null],
      ['`CH.M', [], 0, 4],
    ]
  );
  assert.equal(auxiliaryProofDifference(withM, foreign), null);
  // Rows named `D._proof_N` that are not proofs Lean made inside a definition are compared exactly: a row with a
  // value, a row whose owner has no value, a type former, or a constructor of an inductive type (a proper prefix of
  // its name is a row without a value).
  const shaped = (rows: unknown[][], nodes: unknown[][] = []) =>
    table(
      [
        ['const', '`Nat', []],
        ['const', '`CH.N._proof_1', []],
        ['app', 0, 1],
        ['const', '`True', []],
        ['sort', 'Level.zero'],
        ...nodes,
      ],
      rows
    );
  const base = [['`CH.N', [], 0, 2]];
  for (const rows of [
    [...base, ['`CH.N._proof_1', [], 3, 0]],
    [
      ['`CH.N', [], 0, null],
      ['`CH.N._proof_1', [], 3, null],
    ],
    [...base, ['`CH.N._proof_1', [], 4, null]],
  ]) {
    const before = shaped(rows);
    const after = shaped(rows.map((row) => (row[0] === '`CH.N._proof_1' ? ['`CH.N._proof_2', ...row.slice(1)] : row)));
    assert.equal(auxiliaryProofDifference(before, after), null, JSON.stringify(rows));
  }
  const constructors = (returned: string) =>
    table(
      [
        ['sort', 'Level.zero'],
        ['const', '`CH.T', []],
        ['const', '`CH.T.D._proof_1', []],
        ['const', '`CH.T.D._proof_2', []],
        ['const', returned, []],
      ],
      [
        ['`CH.T.D', [], 1, 4],
        ['`CH.T', [], 0, null],
        ['`CH.T.D._proof_1', [], 1, null],
        ['`CH.T.D._proof_2', [], 1, null],
      ],
      0
    );
  assert.equal(auxiliaryProofDifference(constructors('`CH.T.D._proof_1'), constructors('`CH.T.D._proof_2')), null);
  // Two rows under one printed name: unreadable, refused.
  const alike = (value: number) =>
    table(
      [
        ['const', '`Nat', []],
        ['lit', '1'],
        ['lit', '2'],
      ],
      [
        ['`?x.y', [], 0, 1],
        ['`?x.y', [], 0, value],
      ],
      0
    );
  assert.equal(auxiliaryProofDifference(alike(2), alike(2)), null);
});

test('V3: header conversion keeps comments and line endings; lemma statements and either proof layout are recognized', () => {
  assert.equal(
    proofMainSource('/- c -/\nimport Mathlib -- deps\nimport Batteries\n\ntheorem t : True := by\n  sorry\n'),
    '/- c -/\nmodule\npublic import Mathlib -- deps\npublic import Batteries\n\n@[expose] public section\n\ntheorem t : True := by\n  sorry\n'
  );
  assert.equal(
    proofMainSource('import Mathlib\r\n\r\ntheorem t : True := by\r\n  sorry\r\n'),
    'module\r\npublic import Mathlib\r\n\r\n@[expose] public section\r\n\r\ntheorem t : True := by\r\n  sorry\r\n'
  );
  const modern = 'module -- modern\npublic import Mathlib\n\ntheorem t : True := sorry\n';
  assert.equal(proofMainSource(modern), modern);
  const lemma = proofMainSource('import Mathlib\n\nnamespace X\n\nlemma t : 1 = 1 := by sorry\n\nend X\n');
  const check = (text: string) => approvedMainFindings(lemma, text, 'X.t', 'M.lean');
  assert.deepEqual(check(lemma.replace('by sorry', 'by\n  rfl')), []);
  assert.deepEqual(check(lemma.replace('by sorry\n\nend', 'by rfl\nend')), []);
  assert.match(check(lemma.replace('1 = 1', '2 = 2'))!.join('\n'), /main theorem’s statement/u);
  // #156 V3-4: a term-mode proof may replace `by sorry`; the statement before `:=` is still held verbatim.
  assert.deepEqual(check(lemma.replace('by sorry', 'rfl')), []);
  assert.deepEqual(check(lemma.replace('by sorry', '\n  rfl')), []);
  assert.match(check(lemma.replace('1 = 1 := by sorry', '2 = 2 := rfl'))!.join('\n'), /main theorem’s statement/u);
  // The proof's `by` is found in the code: a comment around it is no part of the statement.
  const noted = proofMainSource('import Mathlib\n\ntheorem t : True := by -- proof goes here\n  sorry\n');
  assert.deepEqual(
    approvedMainFindings(noted, noted.replace('by -- proof goes here\n  sorry', 'trivial'), 't', 'M.lean'),
    []
  );
  const quoted = proofMainSource('import Mathlib\n\n-- note := by\ntheorem t : True := sorry\n');
  assert.deepEqual(approvedMainFindings(quoted, quoted.replace('True := sorry', 'True := trivial'), 't', 'M.lean'), []);
  assert.equal(approvedMainFindings(quoted, quoted.replace('-- note := by', '-- note :='), 't', 'M.lean')!.length, 1);
  // A quotation of the theorem's header in a comment is not the theorem.
  const fake = proofMainSource(
    'import Mathlib\n\ndef d : Nat := 1 -- given by hand\ndef e : Nat := 2\n\ntheorem t : True := by\n  sorry\n'
  );
  const quoting = fake.replace('sorry', '/- theorem t : True := -/ trivial');
  assert.deepEqual(approvedMainFindings(fake, quoting, 't', 'M.lean'), []);
  const tactic = proofMainSource('import Mathlib\n\ntheorem t : True := by\r\n  sorry\n');
  assert.deepEqual(approvedMainFindings(tactic, tactic.replace('by\r\n  sorry', 'trivial'), 't', 'M.lean'), []);
  // A file that starts with its main theorem has a layout too.
  const bare = 'theorem t : True := sorry\n';
  assert.deepEqual(approvedMainFindings(bare, 'theorem t : True := trivial\n', 't', 'M.lean'), []);
  assert.equal(approvedMainFindings(bare, 'theorem t : False := trivial\n', 't', 'M.lean')!.length, 1);
});

test('V3: a main theorem with explicit universe parameters is recognized', () => {
  const poly =
    'module\n\npublic import Mathlib\n\n@[expose] public section\n\ntheorem t.{u} (α : Type u) : True := by\n  sorry\n';
  assert.deepEqual(approvedMainFindings(poly, poly.replace('sorry', 'trivial'), 'CH.t', 'CH/Main.lean'), []);
  assert.equal(approvedMainFindings(poly, poly.replace('True', 'False'), 'CH.t', 'CH/Main.lean')!.length, 1);
});

test('V3: a main file still holding the approved statement starts converted, whatever its layout', () => {
  const noSorry = 'import Mathlib\n\ntheorem t : True := trivial\n';
  const main = {
    relativePath: 'CH/Main.lean',
    declaration: 'CH.t',
    source: proofMainSource(noSorry),
    statement: Buffer.from(noSorry),
  };
  const seeded = withApprovedMain([source('CH/Main.lean', noSorry)], main);
  assert.equal(seeded.restored, null);
  assert.equal(seeded.sources[0]!.bytes.toString(), proofMainSource(noSorry));
  const started = withApprovedMain([source('CH/Main.lean', statement)], {
    ...main,
    source: approved,
    statement: Buffer.from(statement),
    declaration: 'CH.main',
  });
  assert.deepEqual([started.restored, started.sources[0]!.bytes.toString()], [null, approved]);
});

test('V3: a saved round is rechecked only when no later round may have dispatched', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-v3-rounds-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.equal(await laterRoundBegun(root, 2), false);
  await fs.chmod(root, 0o700);
  await fs.mkdir(path.join(root, 'proof-3', 'executions', 'e1'), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(root, 'proof-3', 'admission.json'), '{}');
  // #156 V3-13: a local compiler diagnostic is left only by a preparation that stopped before dispatch.
  await fs.writeFile(path.join(root, 'proof-3', 'local-compiler-6a1d6c55-1b51-4b4f-9a43-2c1f1d1e0c12.log'), 'x');
  await fs.writeFile(path.join(root, 'proof-3', 'executions', 'e1', 'prepared.json'), '{}');
  await fs.writeFile(path.join(root, 'proof-3', 'executions', 'e1', approvedMainFile), '{}');
  assert.equal(await executionMayHaveStarted(path.join(root, 'proof-3', 'executions', 'e1')), false);
  assert.equal(await laterRoundBegun(root, 2), false);
  // The request is saved before preparation: without a start marker or a started execution it was never sent.
  const executionId = '6a1d6c55-1b51-4b4f-9a43-2c1f1d1e0c11';
  await fs.writeFile(path.join(root, 'proof-3', 'proof-dispatch.json'), JSON.stringify({ executionId }), {
    mode: 0o600,
  });
  assert.equal(await laterRoundBegun(root, 2), false);
  await fs.writeFile(path.join(root, 'proof-3', 'executions', 'e1', 'stdout.ndjson'), '');
  assert.equal(await laterRoundBegun(root, 2), true);
  await fs.rm(path.join(root, 'proof-3', 'executions', 'e1', 'stdout.ndjson'));
  assert.equal(await laterRoundBegun(root, 2), false);
  // Only the check's phase envelope survived: the execution left evidence, so it may have been paid for.
  await fs.writeFile(path.join(root, 'phase-' + executionId + '-x.json'), '{}');
  assert.equal(await laterRoundBegun(root, 2), true);
  await fs.rm(path.join(root, 'phase-' + executionId + '-x.json'));
  await fs.writeFile(path.join(root, 'proof-3', 'proof-provider-start.json'), '{}');
  assert.equal(await laterRoundBegun(root, 2), true);
  // A dispatch that cannot be read may have been sent.
  await fs.rm(path.join(root, 'proof-3', 'proof-provider-start.json'));
  await fs.writeFile(path.join(root, 'proof-3', 'proof-dispatch.json'), '{', { mode: 0o600 });
  assert.equal(await laterRoundBegun(root, 2), true);
});

test('V3: publication accepts a first proof input that starts from the converted approved main file', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-v3-lineage-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.chmod(root, 0o700);
  await fs.writeFile(path.join(root, 'statement.lean'), statement, { mode: 0o600 });
  const bytes = Buffer.from(statement);
  const approval = {
    sources: [
      { relativePath: 'CH/Main.lean', sha256: verificationSha256(bytes) },
      { relativePath: 'CH/Other.lean', sha256: 'a'.repeat(64) },
    ],
    statement: {
      relativePath: 'CH/Main.lean',
      source: { sha256: verificationSha256(bytes), byteLength: bytes.byteLength },
    },
  };
  assert.deepEqual(await convertedApprovalInventory(root, approval as never), [
    { relativePath: 'CH/Main.lean', sha256: verificationSha256(Buffer.from(approved)) },
    { relativePath: 'CH/Other.lean', sha256: 'a'.repeat(64) },
  ]);
  // A repair's seed, kept or with its main file restored to the converted approved text, is accepted too.
  const converted = (await convertedApprovalInventory(root, approval as never))!;
  const seed = [
    { relativePath: 'CH/Helper.lean', sha256: 'c'.repeat(64) },
    { relativePath: 'CH/Main.lean', sha256: 'd'.repeat(64) },
  ];
  assert.deepEqual(acceptedFirstProofInventories(approval.sources, converted, seed, 'CH/Main.lean'), [
    approval.sources,
    converted,
    seed,
    [seed[0], converted[0]],
  ]);
  assert.deepEqual(acceptedFirstProofInventories(approval.sources, null, [], 'CH/Main.lean'), [approval.sources]);
  const other = {
    ...approval,
    statement: { ...approval.statement, source: { ...approval.statement.source, sha256: 'b'.repeat(64) } },
  };
  assert.equal(await convertedApprovalInventory(root, other as never), null);
});

test('CH-55532: only a 0.1.0–0.1.4 audit’s restatement or witness refusal of the frozen theorem is checked again', () => {
  const frozen = { typeSha256: 'a'.repeat(64) };
  const driver = (sha256: string) => ({ relativePath: 'evidence/checker.lean', bytes: Buffer.alloc(0), sha256 });
  const refused = {
    status: 'failed' as const,
    cause: restatementRefusal,
    checker: { mainTypeSha256: frozen.typeSha256 } as never,
    toolchain: {} as never,
    files: [driver(restatementSmartUnfoldingAuditDriver)],
  };
  assert.equal(refusedByEarlierTypeMatch(refused, frozen), true);
  // A joint witness was matched by the same comparison.
  const noWitness =
    'The Lean hypotheses have no checked joint witness. In Verification.lean, use one nested existential…';
  assert.equal(refusedByEarlierTypeMatch({ ...refused, cause: noWitness }, frozen), true);
  // A witness refused for its project definitions had already matched its type: the current audit refuses it too.
  const projectWitness =
    'witness has the expected joint-witness type after unfolding, but its type uses project definitions (CH.f). State…';
  assert.equal(refusedByEarlierTypeMatch({ ...refused, cause: projectWitness }, frozen), false);
  // The current audit's own refusal, an unrecorded audit, another cause, another main type or a pass is final.
  assert.equal(refusedByEarlierTypeMatch({ ...refused, files: [driver('b'.repeat(64))] }, frozen), false);
  assert.equal(refusedByEarlierTypeMatch({ ...refused, files: [] }, frozen), false);
  assert.equal(refusedByEarlierTypeMatch({ ...refused, cause: 'Lean build failed.' }, frozen), false);
  assert.equal(
    refusedByEarlierTypeMatch({ ...refused, checker: { mainTypeSha256: 'c'.repeat(64) } as never }, frozen),
    false
  );
  assert.equal(refusedByEarlierTypeMatch({ ...refused, status: 'passed' as never }, frozen), false);
  // The audit 0.1.4 shipped is that driver; the current one is not, and its earlier passes remain publishable.
  assert.notEqual(
    verificationSha256(readFileSync(new URL('../src/launch/verification-audit.lean', import.meta.url))),
    restatementSmartUnfoldingAuditDriver
  );
});

test('CH-55532: a saved round is rechecked only while the next round has no prepared request', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-type-match-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.equal(await nextRoundPrepared(root, 6), false);
  await fs.mkdir(path.join(root, 'proof-7'), { mode: 0o700 });
  assert.equal(await nextRoundPrepared(root, 6), false);
  await fs.writeFile(path.join(root, 'proof-7', 'admission.json'), '{}', { mode: 0o600 });
  assert.equal(await nextRoundPrepared(root, 6), false);
  await fs.writeFile(path.join(root, 'proof-7', 'proof-dispatch.json'), '{}', { mode: 0o600 });
  assert.equal(await nextRoundPrepared(root, 6), true);
});

test('#179 (B2 panel): a position in the converted draft is given in the file the drafter wrote', () => {
  const draft = 'import Mathlib\n\ntheorem t : (1 : ℕ) = x := by sorry\n';
  const converted = proofMainSource(draft);
  assert.equal(
    converted,
    'module\npublic import Mathlib\n\n@[expose] public section\n\ntheorem t : (1 : ℕ) = x := by sorry\n'
  );
  // Lean's error on `x`, line 6 of the converted file, is on line 3 of the draft, in the same column.
  const column = [...'theorem t : (1 : ℕ) = '].length;
  assert.deepEqual(moduleSourcePosition(draft, 6, column), { line: 3, column });
  // An import is 7 columns further right after `public `.
  assert.deepEqual(moduleSourcePosition(draft, 2, 7 + 7), { line: 1, column: 7 });
  // A column-less audit line maps its line; a position in added text is the draft position after it.
  assert.deepEqual(moduleSourcePosition(draft, 6, null), { line: 3, column: null });
  assert.deepEqual(moduleSourcePosition(draft, 4, 3), { line: 2, column: 0 });
  // A draft already in module form, or one the conversion leaves alone, is reported as it is.
  assert.deepEqual(moduleSourcePosition(converted, 6, 4), { line: 6, column: 4 });
  assert.deepEqual(moduleSourcePosition('theorem t : True := trivial\n', 1, 2), { line: 1, column: 2 });
  // Two imports and a CRLF header.
  const crlf = 'import Mathlib.Data.Nat.Basic\r\nimport Mathlib.Order.Basic\r\ntheorem u : True := trivial\r\n';
  assert.equal(proofMainSource(crlf).split('\r\n')[5], 'theorem u : True := trivial');
  assert.deepEqual(moduleSourcePosition(crlf, 6, 8), { line: 3, column: 8 });
  assert.deepEqual(moduleSourcePosition(crlf, 3, 14), { line: 2, column: 7 });
});
