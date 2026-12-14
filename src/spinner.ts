// The request spinner, drawn with Clack's own symbols and colours. Clack 1.8.1's spinner switches
// stdin to raw mode and exits the process with status 0 on Ctrl+C (via @clack/core block()), which
// would skip aborting the request and the required exit status 130. This spinner leaves input alone,
// so Ctrl+C arrives as SIGINT and the caller aborts the request and finishes the screen itself.
import { styleText } from 'node:util';
import { S_BAR, S_STEP_CANCEL, S_STEP_ERROR, S_STEP_SUBMIT, unicode } from '@clack/prompts';
import type { OutputStream } from './context.ts';
import { textCells, wrapExact, wrapText } from './text.ts';

const ESC = String.fromCharCode(0x1b);
const HIDE_CURSOR = `${ESC}[?25l`;
const SHOW_CURSOR = `${ESC}[?25h`;
// Back to the start of the row, then erase it and everything below.
const CLEAR_BELOW = `\r${ESC}[J`;
const FRAMES = unicode ? ['◒', '◐', '◓', '◑'] : ['•', 'o', 'O', '0'];

export type SpinnerEnd = 'success' | 'cancel' | 'error';

export interface RequestSpinner {
  start(message: string): void;
  stop(message: string, end: SpinnerEnd): void;
}

export function requestSpinner(output: OutputStream): RequestSpinner {
  let timer: NodeJS.Timeout | undefined;
  let frame = 0;
  let message = '';
  let active = false;
  // Never leave the cursor hidden, whatever ends the process.
  const restore = () => {
    if (active) output.write(SHOW_CURSOR);
  };
  const columns = () => Math.max(1, output.columns ?? 80);
  // Each frame is fitted to the current width, with room left for the `^C` a terminal echoes after it.
  const fitted = () => {
    const room = columns() - 6; // frame, two spaces, a possible echoed ^C, and a spare last column
    if (room < 12) return ''; // too narrow for words: the frame alone still shows activity
    return textCells(message) <= room ? message : `${wrapExact(message, room - 1)[0] ?? ''}…`;
  };
  // Cells of the frame now on screen. A terminal that reflows on resize, or an echoed `^C`, can spread
  // it over several rows; clearing moves up over all of them (as Clack's spinner does) first.
  let drawn = 0;
  const clear = (echoed = 0) => {
    const up = Math.ceil((drawn + echoed) / columns()) - 1;
    output.write(`${up > 0 ? `${ESC}[${up}A` : ''}${CLEAR_BELOW}`);
    drawn = 0;
  };
  const draw = () => {
    const text = fitted();
    clear();
    output.write(`${styleText('magenta', FRAMES[frame] ?? '')}  ${text}`);
    drawn = 3 + textCells(text);
    frame = (frame + 1) % FRAMES.length;
  };
  return {
    start(text) {
      message = text;
      active = true;
      process.once('exit', restore);
      output.write(`${styleText('gray', S_BAR)}\n${HIDE_CURSOR}`);
      draw();
      timer = setInterval(draw, 80);
    },
    stop(text, end) {
      if (!active) return;
      clearInterval(timer);
      process.removeListener('exit', restore);
      active = false;
      const symbol =
        end === 'success'
          ? styleText('green', S_STEP_SUBMIT)
          : end === 'cancel'
            ? styleText('red', S_STEP_CANCEL)
            : styleText('red', S_STEP_ERROR);
      // The durable line wraps inside Clack's guide on a narrow terminal instead of overflowing.
      const [first = '', ...rest] = wrapText(text, (output.columns ?? 80) - 3);
      const continued = rest.map((line) => `${styleText('gray', S_BAR)}  ${line}\n`).join('');
      clear(end === 'cancel' ? 2 : 0); // Ctrl+C usually leaves an echoed `^C` after the frame
      output.write(`${symbol}  ${first}\n${continued}${SHOW_CURSOR}`);
    },
  };
}
