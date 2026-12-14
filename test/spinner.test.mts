import test from 'node:test';
import assert from 'node:assert/strict';
import { requestSpinner } from '../src/spinner.ts';
import { textCells } from '../src/text.ts';

const ESC = String.fromCharCode(0x1b);
const message = 'Connecting to the local backend…';

function terminal(columns: number) {
  const writes: string[] = [];
  return { stream: { write: (chunk: string) => writes.push(chunk), isTTY: true, columns }, writes };
}

const visible = (chunk: string) => chunk.replace(new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, 'g'), '').replace(/\r/g, '');
const isFrame = (chunk: string) => /^[◒◐◓◑•oO0] /.test(visible(chunk));
// The frame text drawn by one write, without styling.
function frameCells(chunk: string) {
  return textCells(visible(chunk));
}

test('frames leave room for an echoed ^C and a spare column', () => {
  for (const columns of [80, 60, 38, 30, 20]) {
    const { stream, writes } = terminal(columns);
    const spinner = requestSpinner(stream);
    spinner.start(message);
    spinner.stop('done', 'success');
    const frames = writes.filter(isFrame);
    assert(frames.length > 0);
    for (const chunk of frames) assert(frameCells(chunk) + 2 < columns, `${columns}: ${JSON.stringify(chunk)}`);
  }
});

test('a frame reflowed by a narrower terminal is cleared completely before the next one', () => {
  const { stream, writes } = terminal(80);
  const spinner = requestSpinner(stream);
  spinner.start(message); // 35-cell frame on one 80-column row
  stream.columns = 20; // a reflowing terminal now shows it on two rows
  writes.length = 0;
  spinner.stop('Backend replied: pong', 'success');
  assert.equal(writes[0], `${ESC}[1A\r${ESC}[J`, 'moves up over the reflowed row, then erases');
});

test('cancelling clears the row an echoed ^C may have wrapped onto', () => {
  const { stream, writes } = terminal(38);
  const spinner = requestSpinner(stream);
  spinner.start(message);
  const frame = writes.find(isFrame);
  assert(frame, 'a frame was drawn');
  const drawn = frameCells(frame);
  writes.length = 0;
  spinner.stop('Connection check cancelled.', 'cancel');
  const up = Math.ceil((drawn + 2) / 38) - 1;
  assert.equal(writes[0], `${up > 0 ? `${ESC}[${up}A` : ''}\r${ESC}[J`);
  assert.match(writes.at(-1) ?? '', /Connection check cancelled\./);
  assert((writes.at(-1) ?? '').endsWith(`${ESC}[?25h`), 'the cursor is shown again');
});
