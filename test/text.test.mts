import test from 'node:test';
import assert from 'node:assert/strict';
import { displayPath, displayToken, sanitizeTerminalText, textCells, wrapExact, wrapText } from '../src/text.ts';

const ESC = String.fromCharCode(0x1b);
const BIDI_OVERRIDE = String.fromCharCode(0x202e);

test('terminal controls and bidirectional overrides are removed', () => {
  assert.equal(sanitizeTerminalText(`${ESC}]0;title${String.fromCharCode(7)}ok`), ']0;titleok');
  assert.equal(sanitizeTerminalText(`a${BIDI_OVERRIDE}b`), 'ab');
  assert.equal(sanitizeTerminalText(`a${String.fromCharCode(0x9b)}31mb`), 'a31mb');
});

test('invisible formatting characters are removed', () => {
  const invisible = [0x00ad, 0x061c, 0x180e, 0x200b, 0x200c, 0x200d, 0x2060, 0x2064, 0xfeff];
  assert.equal(sanitizeTerminalText(`a${invisible.map((c) => String.fromCharCode(c)).join('')}b`), 'ab');
});

test('line and paragraph separators act as newlines', () => {
  const separators = `a${String.fromCharCode(0x2028)}b${String.fromCharCode(0x2029)}c`;
  assert.equal(sanitizeTerminalText(separators), 'a b c');
  assert.equal(sanitizeTerminalText(separators, { multiline: true }), 'a\nb\nc');
});

test('single-line text flattens newlines; multiline keeps them', () => {
  assert.equal(sanitizeTerminalText('a\r\nb\tc'), 'a b c');
  assert.equal(sanitizeTerminalText('a\r\nb', { multiline: true }), 'a\nb');
});

test('output is bounded by characters, not UTF-16 units', () => {
  assert.equal(sanitizeTerminalText('x'.repeat(10), { maxLength: 5 }), 'xxxx…');
  assert.equal([...sanitizeTerminalText('😀'.repeat(10), { maxLength: 5 })].length, 5);
});

test('tokens are quoted for display', () => {
  assert.equal(displayToken('a b'), '"a b"');
  assert.equal(displayToken(`${ESC}x`), '"x"');
});

test('exact wrapping keeps every character and fits the width in display cells', () => {
  const sun = `☀${String.fromCharCode(0xfe0f)}`;
  for (const text of [
    `/tmp/${'研究'.repeat(20)}`,
    `/tmp/${sun.repeat(30)}`,
    `/tmp/x  y/cafe${String.fromCharCode(0x301)}/end `,
    `/${'a'.repeat(9)}${'研'.repeat(10)}`,
  ]) {
    const lines = wrapExact(text, 20);
    assert.equal(lines.join(''), text, 'lossless');
    for (const line of lines) assert(textCells(line) <= 20, `${line} is ${textCells(line)} cells`);
  }
  assert.deepEqual(
    wrapExact('/aaaa/bbbbbbbbbbbb', 10),
    ['/aaaa/', 'bbbbbbbbbb', 'bb'],
    'breaks after a slash when it can'
  );
  assert.equal(textCells(`a${sun}研`), 5);
  assert.equal(textCells(`e${String.fromCharCode(0x301)}`), 1, 'a combining mark stays with its base');
});

test('prose wrapping breaks at spaces and fits the width', () => {
  assert.deepEqual(wrapText('one two three', 40), ['one two three']);
  assert.deepEqual(wrapText('It will be used once the research workflow exists.', 20), [
    'It will be used once',
    'the research',
    'workflow exists.',
  ]);
});

test('paths are shown exactly: plain as is, otherwise quoted with visible escapes', () => {
  assert.equal(displayPath('/home/me/results'), '/home/me/results');
  assert.equal(displayPath('/home/me/research results'), '"/home/me/research results"');
  assert.equal(displayPath('/tmp/foo '), '"/tmp/foo "', 'a trailing space stays visible');
  assert.equal(displayPath('/tmp/a\\b"c'), '"/tmp/a\\\\b\\"c"');
  const odd = `/x/a\nb${String.fromCharCode(0x202e)}c${String.fromCharCode(0x9b)}d${String.fromCharCode(0xa0)}e`;
  assert.equal(displayPath(odd), '"/x/a\\nb\\u202ec\\u009bd\\u00a0e"');
  const decomposed = `/x/cafe${String.fromCharCode(0x301)}`;
  assert.equal(displayPath(decomposed), decomposed, 'never normalized');
  assert.equal(displayPath(`/x/${'y'.repeat(5000)}`).length, 5003, 'no truncation');
});

test('flags and keycaps take two cells and wrap inside the width', () => {
  const flag = String.fromCodePoint(0x1f1fa, 0x1f1f8);
  const keycap = `1${String.fromCharCode(0xfe0f, 0x20e3)}`;
  assert.equal(textCells(flag), 2);
  assert.equal(textCells(keycap), 2);
  for (const text of [`/tmp/${flag.repeat(30)}`, `/tmp/${keycap.repeat(20)}`]) {
    const lines = wrapExact(text, 20);
    assert.equal(lines.join(''), text);
    for (const line of lines) assert(textCells(line) <= 20);
  }
});

test('exact wrapping does not leave invisible spaces at the end of a line', () => {
  const text = '/tmp/aaaaaaaa  bbbbbbbbbbbbbbbbbbbbbbbb/end';
  const lines = wrapExact(text, 10);
  assert.equal(lines.join(''), text);
  for (const line of lines.slice(0, -1)) assert.equal(line.endsWith(' '), false, JSON.stringify(lines));
});

test('default-ignorable and blank-looking characters are escaped in paths and removed from text', () => {
  const tag = String.fromCodePoint(0xe0041);
  const odd = `/x/a${tag}b${String.fromCharCode(0xfe00)}c${String.fromCharCode(0x34f)}d${String.fromCharCode(0x3164)}e${String.fromCharCode(0x2800)}f`;
  assert.equal(displayPath(odd), '"/x/a\\u{e0041}b\\ufe00c\\u034fd\\u3164e\\u2800f"');
  assert.equal(sanitizeTerminalText(`a${tag}b${String.fromCharCode(0xfff9)}c`), 'abc');
});

test('every East Asian wide character takes two cells', () => {
  for (const code of [0x4e00, 0x1b001, 0x17000, 0xa960, 0x1f202, 0x1f210, 0x3042, 0xff21]) {
    assert.equal(textCells(String.fromCodePoint(code)), 2, code.toString(16));
  }
  for (const code of [0x41, 0xe9, 0x2600, 0x1f1fa])
    assert.equal(textCells(String.fromCodePoint(code)), 1, code.toString(16));
});
