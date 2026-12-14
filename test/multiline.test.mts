// #41 B06: the `target` editor (ported from OTR's readScoutMultiline). Cases mirror OTR's own regressions in
// tests/smoke-cli-scout.mts at 4149fef: exact paste bytes, CRLF as one unit, surrogate-safe cursor, byte limits,
// Ctrl+U/Ctrl+C/Ctrl+D, an editable initial value and terminal cleanup. The PTY cases use a real terminal.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { targetTextBytes } from '@coldharvest/contracts/go-v1';
import { readMultiline } from '../src/ui/multiline.ts';
import { PromptCancelled } from '../src/ui/local.ts';

function terminal() {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    rawModes: [] as boolean[],
    setRawMode(this: any, raw: boolean) {
      this.isRaw = raw;
      this.rawModes.push(raw);
      return this;
    },
  });
  let written = '';
  const output = Object.assign(new PassThrough(), { isTTY: true });
  output.on('data', (chunk) => {
    written += chunk.toString();
  });
  return { input, output, written: () => written };
}
const edit = (
  keys: string[],
  options: { initialValue?: string; maxBytes?: number; validate?: (v: string) => string | undefined } = {}
) => {
  const t = terminal();
  const pending = readMultiline({
    input: t.input,
    output: t.output,
    message: 'SYNTHETIC target',
    maxBytes: options.maxBytes ?? targetTextBytes,
    ...options,
  });
  for (const key of keys) t.input.write(key);
  return { pending, t };
};
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;

test('the editor submits exact pasted bytes, keeps CRLF and tabs, and restores the terminal', async () => {
  for (const value of [
    'A\tB',
    'A🙂B𝕏',
    'First\n\n  indented\tline\n',
    'First line\rsecond\r\rNext\r\nFinal',
    'Long🙂\t'.repeat(1500),
  ]) {
    const { pending, t } = edit([paste(value), '\x04']);
    assert.equal(await pending, value);
    assert.deepEqual(t.input.rawModes, [true, false], 'raw mode is restored');
    assert.match(t.written(), /\x1b\[\?2004h/);
    assert.match(t.written(), /\x1b\[\?2004l/, 'bracketed paste is disabled again');
  }
  // Raw CRLF stays one pair across chunks; a lone Enter is one LF.
  for (const parts of [['A\r\n\tB'], ['A\r', '\n\tB'], ['\x1b[200~A\r', '\n\tB\x1b[201~']])
    assert.equal(await edit([...parts, '\x04']).pending, 'A\r\n\tB');
  for (const parts of [['A\rB'], ['A\r', 'B'], ['A\r']])
    assert.equal(await edit([...parts, '\x04']).pending, parts.join('') === 'A\r' ? 'A\n' : 'A\nB');
  assert.equal(await edit(['A\r', '\x7fB\x04']).pending, 'AB');
  for (const newline of ['\r\n', paste('\r\n')]) {
    assert.equal(await edit([`ab${newline}\x7f\x04`]).pending, 'ab', 'Backspace removes a CRLF as one unit');
    assert.equal(await edit([`ab${newline}\x1b[D!\x04`]).pending, 'ab!\r\n');
  }
});

test('cursor movement is surrogate-safe and the initial value is editable or clearable', async () => {
  assert.equal(await edit(['A🙂B\x1b[D\x7f𝕏\x04']).pending, 'A𝕏B');
  assert.equal(await edit(['ab\x1b[H\x1b[C\x1b[3~\x04']).pending, 'a');
  assert.equal(await edit([' more\x04'], { initialValue: 'Earlier text.' }).pending, 'Earlier text. more');
  assert.equal(await edit(['\x15Replaced.\x04'], { initialValue: 'Earlier text.' }).pending, 'Replaced.');
  // Split multibyte input and a split escape sequence still decode exactly.
  const { pending, t } = edit([]);
  for (const byte of Buffer.from('A🙂B')) t.input.write(Buffer.from([byte]));
  t.input.write('\x1b');
  t.input.write('[DX\x04');
  assert.equal(await pending, 'A🙂XB');
});

test('byte limits reject oversized input without truncating, until deletion acknowledges it', async () => {
  const { pending, t } = edit([paste('x'.repeat(40)), '\x04'], { maxBytes: 32, initialValue: 'kept' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(t.written(), /Rejected 44 B; limit 32 B; kept 4 B/);
  t.input.write('!\x04'); // Still blocked: the rejection has not been acknowledged.
  await new Promise((resolve) => setImmediate(resolve));
  t.input.write('\x15Short.\x04');
  assert.equal(await pending, 'Short.');
  // A near-limit multibyte character is refused; a later smaller one is not silently accepted in its place.
  const near = edit(['éa\x04'], { maxBytes: 4, initialValue: 'abc' });
  await new Promise((resolve) => setImmediate(resolve));
  // Backspace removes the later 'a' that did fit, acknowledging the loss; nothing else changed.
  near.t.input.write('\x7f\x04');
  assert.equal(await near.pending, 'abc');
});

test('Ctrl+D validates, Ctrl+C cancels, and terminal controls are shown as visible tokens', async () => {
  const validate = (value: string) => (value.trim() ? undefined : 'Enter nonblank text.');
  const blank = edit(['\x04'], { validate });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(blank.t.written(), /Enter nonblank text\./);
  blank.t.input.write('Corrected\x04');
  assert.equal(await blank.pending, 'Corrected');
  const cancelled = edit(['typed', '\x03']);
  await assert.rejects(cancelled.pending, (error) => error instanceof PromptCancelled);
  assert.deepEqual(cancelled.t.input.rawModes, [true, false]);
  const aborted = new AbortController();
  const t = terminal();
  const pending = readMultiline({
    input: t.input,
    output: t.output,
    message: 'x',
    maxBytes: 64,
    signal: aborted.signal,
  });
  aborted.abort();
  await assert.rejects(pending, (error) => error instanceof PromptCancelled);
  // Pasted controls are kept exactly in the value but rendered as tokens, never written raw.
  const hostile = edit([paste('A\x1b]0;title\x07B\u202eC'), '\x04']);
  assert.equal(await hostile.pending, 'A\x1b]0;title\x07B\u202eC');
  assert.doesNotMatch(hostile.t.written(), /\x1b\]0;|\x07|\u202e/);
  assert.match(hostile.t.written(), /\[U\+1B\]/);
  // A message with controls cannot drive the terminal either.
  const t2 = terminal();
  const p2 = readMultiline({ input: t2.input, output: t2.output, message: 'M\x1b[2J', maxBytes: 64 });
  t2.input.write('x\x04');
  await p2;
  assert.doesNotMatch(t2.written(), /\x1b\[2J/);
});

test('the editor refuses a non-terminal before reading anything', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  await assert.rejects(readMultiline({ input, output, message: 'x', maxBytes: 64 }), /interactive terminal/);
});

test('a real PTY submits exact bytes through the actual editor', { skip: process.platform === 'win32' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-target-pty-'));
  try {
    const entry = pathToFileURL(path.resolve('src/ui/multiline.ts')).href;
    const script = `import fs from 'node:fs';
import { readMultiline } from ${JSON.stringify(entry)};
try { const value = await readMultiline({ input: process.stdin, output: process.stdout, message: 'PTY target', initialValue: process.argv[2], maxBytes: 32768, validate: (v) => (v.trim() ? undefined : 'Enter nonempty text') });
fs.writeFileSync(process.argv[1], JSON.stringify({ value })); }
catch (error) { fs.writeFileSync(process.argv[1], JSON.stringify({ error: error.message })); }
`;
    const driver = String.raw`
import os,pty,subprocess,sys,json,select,time,signal
node,script,result,initial,parts=json.loads(sys.stdin.read())
master,slave=pty.openpty()
child=subprocess.Popen([node,'--input-type=module','-e',script,result,initial],stdin=slave,stdout=slave,stderr=slave,start_new_session=True)
os.close(slave)
output=b''
def wait_for(text):
 global output
 deadline=time.monotonic()+10
 while text not in output:
  if time.monotonic()>deadline:raise RuntimeError('terminal prompt timeout: '+repr(output[-1000:]))
  if select.select([master],[],[],0.1)[0]: output+=os.read(master,65536)
try:
 wait_for(b'Limit: 32 KiB.')
 for part in parts:
  if 'wait' in part:wait_for(part['wait'].encode())
  if 'delay' in part:time.sleep(part['delay'])
  data=bytes.fromhex(part['hex'])
  while data:
   count=os.write(master,data);data=data[count:]
  time.sleep(0.02)
 deadline=time.monotonic()+10
 while child.poll() is None:
  if time.monotonic()>deadline:raise RuntimeError('terminal child did not exit')
  if select.select([master],[],[],0.05)[0]:
   try:output+=os.read(master,65536)
   except OSError:pass
 if child.returncode!=0:raise RuntimeError('terminal child failed: '+repr(output[-2000:]))
finally:
 if child.poll() is None:os.killpg(child.pid,signal.SIGKILL);child.wait()
 os.close(master)
`;
    const real = (parts: { hex: string; wait?: string; delay?: number }[], initial = '') => {
      const result = path.join(tmp, 'result.json');
      fs.rmSync(result, { force: true });
      const run = spawnSync('python3', ['-I', '-c', driver], {
        input: JSON.stringify([process.execPath, script, result, initial, parts]),
        encoding: 'utf8',
        timeout: 30000,
      });
      assert.equal(run.status, 0, `${run.error ?? ''}\n${run.stdout}\n${run.stderr}`);
      return JSON.parse(fs.readFileSync(result, 'utf8')) as { value?: string; error?: string };
    };
    const keys = (text: string) => ({ hex: Buffer.from(text).toString('hex') });
    for (const value of ['A\tB', 'A🙂B𝕏', 'First\n\n  indented\tline\n', 'Long🙂\t'.repeat(1500)])
      assert.equal(real([keys(paste(value)), keys('\x04')]).value, value);
    assert.equal(real([keys('A🙂B\x1b[D\x7f𝕏\x04')]).value, 'A𝕏B');
    assert.equal(real([keys('\x15' + paste('A\r\n\tB') + '\x04')], 'Old description').value, 'A\r\n\tB');
    assert.equal(real([keys('ab\x1b'), { ...keys('[DX\x04'), delay: 0.2 }]).value, 'aXb');
    assert.equal(real([keys('\x04'), { ...keys('Corrected\x04'), wait: 'Enter nonempty text' }]).value, 'Corrected');
    assert.match(real([keys('\x03')]).error ?? '', /Prompt cancelled/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('unsupported SS3, Alt and split CSI keys are consumed whole, never typed into the text', async () => {
  assert.equal(await edit(['abc\x1bOP\x04']).pending, 'abc', 'F1 (SS3) adds nothing');
  assert.equal(await edit(['ab\x1bOH\x1bOF\x04']).pending, 'ab', 'application-mode Home/End add nothing');
  assert.equal(await edit(['ab\x1bx\x04']).pending, 'ab', 'Alt+x adds nothing');
  assert.equal(await edit(['ab\x1b[5~\x04']).pending, 'ab', 'PageUp adds nothing');
  const split = edit(['ab\x1b[5']);
  split.t.input.write('~c\x04');
  assert.equal(await split.pending, 'abc', 'a CSI split across reads is not typed');
  const ss3 = edit(['ab\x1bO']);
  ss3.t.input.write('Pc\x04');
  assert.equal(await ss3.pending, 'abc');
  // ESC followed by a control key never swallows that key.
  await assert.rejects(edit(['ab\x1b\x03']).pending, (error) => error instanceof PromptCancelled);
});

test('the one-row preview never exceeds the terminal width, including wide characters and control tokens', async () => {
  const { textCells } = await import('../src/text.ts');
  for (const columns of [20, 40, 80]) {
    const t = terminal();
    Object.assign(t.output, { columns });
    const pending = readMultiline({ input: t.input, output: t.output, message: 'x', maxBytes: targetTextBytes });
    for (const key of [
      ...'abcdefghij'.repeat(10),
      ...'漢字🙂'.repeat(10),
      '\x1b[D'.repeat(15),
      paste('\x07\u202e'.repeat(10)),
    ])
      t.input.write(key);
    t.input.write(paste('y'.repeat(200)) + '\x04');
    await pending;
    const rows = t.written().split('\r\x1b[2K').slice(1);
    assert(rows.length > 20);
    for (const row of rows) {
      const shown = row.split('\x1b[?2004l')[0]!.replace(/\n$/, '');
      assert(
        textCells(shown) <= columns - 1,
        `${columns} columns: ${JSON.stringify(shown)} is ${textCells(shown)} cells`
      );
    }
  }
});

test('read boundaries never change the text: split Alt, F1 and paste markers after an ESC', async () => {
  // Alt+c split after its ESC is consumed exactly as in one read (the Unsupported-key notice is shown).
  const one = edit(['ab\x1bc\x04']);
  assert.equal(await one.pending, 'ab');
  const lone = edit(['ab\x1b']);
  await new Promise((resolve) => setImmediate(resolve));
  lone.t.input.write('c');
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(lone.t.written(), /Unsupported key/);
  lone.t.input.write('\x04');
  assert.equal(await lone.pending, 'ab');
  // An SS3 key split after its ESC (F1 over a slow link) is still consumed whole.
  const splitF1 = edit(['ab\x1b']);
  await new Promise((resolve) => setImmediate(resolve));
  splitF1.t.input.write('OPc\x04');
  assert.equal(await splitF1.pending, 'abc');
  // A paste whose start marker is split after its ESC is still a paste; later keys behave as in one read.
  const pasted = edit(['ab', '\x1b']);
  await new Promise((resolve) => setImmediate(resolve));
  pasted.t.input.write('[200~X\x1b[201~');
  pasted.t.input.write('\x1bOP');
  pasted.t.input.write('\x1bf\x04');
  assert.equal(await pasted.pending, 'abX');
  // A split CSI after an ESC still navigates, as OTR's own PTY regression requires.
  const split = edit(['ab\x1b']);
  await new Promise((resolve) => setImmediate(resolve));
  split.t.input.write('[DX\x04');
  assert.equal(await split.pending, 'aXb');
});

// Issue 46 B02: after Ctrl+D the preview row is erased and the cursor ends on a fresh line, so the submitted-text
// echo written next is never overwritten by the editor's own cleanup.
test('a real PTY leaves the line after submit for the echo', { skip: process.platform === 'win32' }, async () => {
  const { runInPty, keys, paste: bracketed } = await import('./helpers/pty.mts');
  const entry = pathToFileURL(path.resolve('src/ui/multiline.ts')).href;
  const script = `import { readMultiline } from ${JSON.stringify(entry)};
const value = await readMultiline({ input: process.stdin, output: process.stdout, message: 'PTY target', maxBytes: 32768 });
process.stdout.write('AFTER:' + JSON.stringify(value) + '\\n');
process.exit(0);
`;
  const output = runInPty(script, [], 'Limit: 32 KiB.', [keys(bracketed('A\tB\u200bC')), keys('\x04')]);
  const cleanup = output.lastIndexOf('\x1b[?2004l');
  assert(cleanup >= 0);
  assert.match(output.slice(cleanup), /^\x1b\[\?2004l\r?\x1b\[2K\r?\n+AFTER:"A\\tB\u200bC"/);
});
