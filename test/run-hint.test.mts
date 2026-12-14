// go-v2.46: a human hint on `ch run` is text, one text file, or both, within the contract's limits.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  RunHintError,
  runHintFromAnswer,
  runHintFromOptions,
  runHintLabel,
  runHintText,
  screenRunHint,
} from '../src/launch/run-hint.ts';

test('a hint answer is skipped, sent as text, or read from the named text file', async (t) => {
  const cwd = await fs.mkdtemp(path.join(tmpdir(), 'ch-hint-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  await fs.writeFile(path.join(cwd, 'notes.md'), '# Idea\nUse the Cauchy–Schwarz inequality.\n');
  assert.equal(await runHintFromAnswer('   ', cwd), null);
  assert.deepEqual(await runHintFromAnswer('  Try induction on n.  ', cwd), {
    text: 'Try induction on n.',
    file: null,
  });
  // A path to an existing file sends its contents, relative to where the command was run.
  assert.deepEqual(await runHintFromAnswer('notes.md', cwd), {
    text: '',
    file: { name: 'notes.md', content: '# Idea\nUse the Cauchy–Schwarz inequality.\n' },
  });
  // A quoted or escaped path (a terminal's drag-and-drop) names the file.
  await fs.mkdir(path.join(cwd, 'My Notes'));
  await fs.writeFile(path.join(cwd, 'My Notes', 'idea.md'), 'An idea.\n');
  for (const answer of ["'My Notes/idea.md'", '"My Notes/idea.md"', 'My\\ Notes/idea.md'])
    assert.deepEqual(await runHintFromAnswer(answer, cwd), {
      text: '',
      file: { name: 'idea.md', content: 'An idea.\n' },
    });
  // A path that names nothing is asked about again, never published in place of its file.
  for (const answer of ['missing.md', './notes', '~/notes/ideaa.md', "'My Notes/ideaa.md'"])
    await assert.rejects(runHintFromAnswer(answer, cwd), /No file was found at/);
  await assert.rejects(runHintFromAnswer('/home/someone/My Notes/idea.md', cwd), /No file was found at/);
  await assert.rejects(runHintFromAnswer('~/My Notes/proof', cwd), /No file was found at/);
  // A web address, and prose that mentions a file, are hints.
  for (const answer of [
    'https://github.com/leanprover-community/mathlib4/blob/master/Mathlib/NumberTheory/Padics/PadicVal.lean',
    'Use the lemma in Mathlib/Data/Nat/Prime.lean',
  ])
    assert.deepEqual(await runHintFromAnswer(answer, cwd), { text: answer, file: null });
  // Backslashes and quotes in prose are the hint exactly as typed (LaTeX, a quoted suggestion).
  for (const answer of [
    'Bound \\sum_k a_k by \\frac{1}{n}',
    'Try \\epsilon = 1/n',
    '"Try strong induction first"',
    "'n' must be even, so try 'n=2k'",
  ])
    assert.deepEqual(await runHintFromAnswer(answer, cwd), { text: answer, file: null });
  // Words that do not read as a path are the hint itself.
  assert.deepEqual(await runHintFromAnswer('see notes.md', cwd), { text: 'see notes.md', file: null });
  // A link is published under its target's own name.
  await fs.symlink(path.join(cwd, 'notes.md'), path.join(cwd, 'link.txt'));
  assert.equal((await runHintFromAnswer('link.txt', cwd))?.file?.name, 'notes.md');
  // A long typed line cannot name a file (a component over 255 bytes): it is the hint, up to 4,000 bytes.
  const long = 'Try induction on n, then split the even and odd cases. '.repeat(12).trim();
  assert.deepEqual(await runHintFromAnswer(long, cwd), { text: long, file: null });
  assert.deepEqual(await runHintFromAnswer('a/' + 'b'.repeat(300), cwd), { text: 'a/' + 'b'.repeat(300), file: null });
  await assert.rejects(runHintFromAnswer('.', cwd), /is a folder/);
});

test('a hint file must be one non-empty UTF-8 text file of at most 100 KB with a publishable name', async (t) => {
  const cwd = await fs.mkdtemp(path.join(tmpdir(), 'ch-hint-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const write = (name: string, bytes: string | Buffer) => fs.writeFile(path.join(cwd, name), bytes);
  await write('paper.pdf', '%PDF-1.7\n...');
  await write('binary.lean', Buffer.from([0x6c, 0x00, 0x65]));
  await write('latin1.tex', Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  await write('empty.txt', '\n  \n');
  await write('escape.md', 'colour \u001b[31mred\u001b[0m\n');
  await write('formfeed.tex', 'page one\fpage two\r\n\tindented\n');
  await write('large.txt', 'x'.repeat(102_401));
  await write('limit.txt', 'x'.repeat(102_400));
  for (const [name, error] of [
    ['paper.pdf', /not a text file/],
    ['binary.lean', /not a text file/],
    ['latin1.tex', /not a text file/],
    ['empty.txt', /is empty/],
    ['escape.md', /not a text file/],
    ['large.txt', /larger than 100 KB/],
  ] as const)
    await assert.rejects(runHintFromOptions({ text: null, file: name }, cwd), (e) => {
      assert.ok(e instanceof RunHintError);
      assert.match(e.message, error);
      return true;
    });
  await assert.rejects(runHintFromOptions({ text: null, file: 'absent.md' }, cwd), /No file was found at absent.md/);
  // Tab, LF, FF and CR are the control characters the contract allows.
  assert.equal(
    (await runHintFromOptions({ text: null, file: 'formfeed.tex' }, cwd)).file?.content,
    'page one\fpage two\r\n\tindented\n'
  );
  const limit = await runHintFromOptions({ text: 'See the file.', file: 'limit.txt' }, cwd);
  assert.equal(limit.file?.content.length, 102_400);
  assert.equal(runHintLabel(limit), 'text and file limit.txt');
  assert.equal(runHintLabel({ text: 'x', file: null }), 'text');
});

test('hint text is trimmed and at most 4,000 UTF-8 bytes', () => {
  assert.equal(runHintText('  a  '), 'a');
  assert.equal(runHintText('é'.repeat(2000)).length, 2000);
  assert.throws(() => runHintText('é'.repeat(2001)), /4,002 bytes; a hint can be at most 4,000 bytes/);
  assert.throws(() => runHintText('a\u0007b'), /control character/);
  assert.equal(runHintText('line one\n\tline two'), 'line one\n\tline two');
});

test('a hint is screened as publication is: no saved key or receipt, nothing that reads as a credential', async () => {
  const key = 'sk-synthetic-provider-key-0123456789abcdef';
  const receipt = 'synthetic-session-receipt-fedcba9876543210';
  const refused = /seems to contain a credential .* published with the run/;
  await screenRunHint({ text: 'Try induction on n; the key step is n = 2k.', file: null }, [key, receipt]);
  await screenRunHint(
    { text: '', file: { name: 'idea.lean', content: 'theorem t (n : Nat) : n + 0 = n := by simp\n' } },
    [key, receipt]
  );
  await assert.rejects(screenRunHint({ text: `My key is ${key}`, file: null }, [key, receipt]), refused);
  await assert.rejects(
    screenRunHint({ text: '', file: { name: 'notes.md', content: `session ${receipt}\n` } }, [key, receipt]),
    refused
  );
  await assert.rejects(screenRunHint({ text: 'OPENAI_API_KEY="sk-live-a1b2c3d4e5f6g7h8"', file: null }, []), refused);
  // A file is checked as publication checks one: a configuration file's bare values, and a credential file's name.
  await assert.rejects(
    screenRunHint({ text: '', file: { name: '.env', content: 'DB_PASSWORD=correcthorsebattery\n' } }, []),
    refused
  );
  await screenRunHint({ text: '', file: { name: 'notes.md', content: 'The password-free proof uses n = 2k.\n' } }, []);
  await assert.rejects(screenRunHint({ text: '', file: { name: 'id_ed25519', content: 'An idea.\n' } }, []), refused);
  // Structure, as publication reads it: a Docker login's inline auth, pasted or in a JSON file.
  const docker = '{"auths":{"a.io":{},"b.io":{"auth":"dXNlcjpwYXNz"}}}';
  await assert.rejects(screenRunHint({ text: docker, file: null }, []), refused);
  await assert.rejects(screenRunHint({ text: '', file: { name: 'notes.json', content: docker } }, []), refused);
  await assert.rejects(screenRunHint({ text: 'See:\n```json\n' + docker + '\n```', file: null }, []), refused);
  // A JSON record after a prose preamble, as a log or notes file holds one.
  await assert.rejects(
    screenRunHint({ text: '', file: { name: 'notes.txt', content: 'Registry setup below.\n' + docker + '\n' } }, []),
    refused
  );
});

test('a file under a credential folder is refused by where it is, though only its name is sent', async (t) => {
  const cwd = await fs.mkdtemp(path.join(tmpdir(), 'ch-hint-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  await fs.mkdir(path.join(cwd, '.kube'));
  await fs.writeFile(path.join(cwd, '.kube', 'config'), 'current-context: synthetic\n');
  await fs.symlink(path.join(cwd, '.kube', 'config'), path.join(cwd, 'cluster.txt'));
  await assert.rejects(runHintFromOptions({ text: null, file: '.kube/config' }, cwd), /seems to contain a credential/);
  await assert.rejects(runHintFromOptions({ text: null, file: 'cluster.txt' }, cwd), /seems to contain a credential/);
  await assert.rejects(runHintFromAnswer('cluster.txt', cwd), /seems to contain a credential/);
});

test('a path that cannot be checked is asked about again, never sent as text', {
  skip: process.getuid?.() === 0,
}, async (t) => {
  const cwd = await fs.mkdtemp(path.join(tmpdir(), 'ch-hint-'));
  t.after(async () => {
    await fs.chmod(path.join(cwd, 'locked'), 0o700).catch(() => {});
    await fs.rm(cwd, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(cwd, 'locked'));
  await fs.writeFile(path.join(cwd, 'locked', 'idea.md'), 'An idea.\n');
  await fs.chmod(path.join(cwd, 'locked'), 0o000);
  await assert.rejects(runHintFromAnswer('locked/idea.md', cwd), /could not be checked/);
  await assert.rejects(runHintFromOptions({ text: null, file: 'locked/idea.md' }, cwd), /could not be read/);
});

test('#156: a hint file reached through a link is screened under the link name too; a hard-linked file is refused', async (t) => {
  const cwd = await fs.mkdtemp(path.join(tmpdir(), 'ch-hint-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  // A configuration file's bare values are credentials, whatever its target is called.
  await fs.writeFile(path.join(cwd, 'settings'), 'DB_PASSWORD=correcthorsebattery\n');
  await fs.symlink('settings', path.join(cwd, 'app.conf'));
  const linked = await runHintFromOptions({ text: null, file: 'app.conf' }, cwd);
  assert.equal(linked.file?.name, 'settings');
  await assert.rejects(screenRunHint(linked, []), /seems to contain a credential/);
  // Read under its own name, the same text is not a configuration file's.
  await screenRunHint(await runHintFromOptions({ text: null, file: 'settings' }, cwd), []);
  // A second name could sit in a credential folder no path check sees.
  await fs.writeFile(path.join(cwd, 'notes.md'), 'An idea.\n');
  await fs.link(path.join(cwd, 'notes.md'), path.join(cwd, 'again.md'));
  await assert.rejects(runHintFromOptions({ text: null, file: 'notes.md' }, cwd), /more than one name \(a hard link\)/);
});
