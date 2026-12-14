// Multiline terminal editor for `ch target`.
//
// Adapted from cozuya/one-time-research-original@4149fef `scripts/cli/scout-input-ui.mts` (readScoutMultiline,
// SHA-256 593239693f2581b2…), the editor that OTR's SCOUT input uses. There is no runtime dependency on OTR: this
// copy owns its own styling and cancellation, and takes the byte limit and validation from the go-v1.7 contract.
//
// Clack's multiline editor consumes tabs and indexes supplementary characters inconsistently. This one input
// surface retains exact paste bytes and scalar-safe cursor positions. Ctrl+D submits the exact text; the
// one-line preview is for editing only and is never what is submitted.
import { StringDecoder } from 'node:string_decoder';
import type { Readable, Writable } from 'node:stream';
import { PromptCancelled } from './local.ts';
import { textCells } from '../text.ts';

export type MultilineInput = Readable & {
  readonly isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (raw: boolean) => unknown;
};
export type MultilineOutput = Writable & { readonly isTTY?: boolean; readonly columns?: number };
type Emphasis = 'heading' | 'secondary' | 'accent';

export interface MultilineOptions {
  input: MultilineInput;
  output: MultilineOutput;
  signal?: AbortSignal;
  message: string;
  initialValue?: string;
  maxBytes: number;
  submitHint?: string;
  /** Colour is decoration only; words carry every meaning. */
  color?: boolean;
  validate?: (value: string) => string | undefined;
}

const style = (color: boolean) => (text: string, emphasis: Emphasis) => {
  if (!color) return text;
  const code = emphasis === 'heading' ? '1;36' : emphasis === 'accent' ? '35' : '2';
  return `\u001b[${code}m${text}\u001b[0m`;
};

export function readMultiline({
  input,
  output,
  signal,
  message,
  initialValue = '',
  maxBytes,
  submitHint = 'Ctrl+D submits; Ctrl+U clears; Ctrl+C cancels.',
  color = false,
  validate,
}: MultilineOptions): Promise<string> {
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== 'function')
    return Promise.reject(new Error('Multiline input requires an interactive terminal.'));
  if (signal?.aborted) return Promise.reject(new PromptCancelled());
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    return Promise.reject(new Error('Multiline byte limit must be a positive safe integer.'));
  const setRawMode = input.setRawMode.bind(input);
  const paint = style(color);
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder('utf8');
    const begin = '\x1b[200~',
      end = '\x1b[201~';
    const limit = maxBytes;
    let value = initialValue,
      cursor = value.length,
      pending = '',
      paste = '',
      pasting = false,
      pendingCR = false,
      overflow = false,
      pasteBytes = 0;
    let settled = false,
      problem = '',
      outputFailure: Error | undefined;
    let rejectedInsertion = '';
    const sizeProblem = (attempted: number) =>
      `Rejected ${attempted} B; limit ${limit} B; kept ${Buffer.byteLength(value)} B. Delete or Ctrl+U.`;
    const wasRaw = input.isRaw === true,
      wasFlowing = input.readableFlowing === true;
    // Every control/format character is shown as a visible token: pasted text can never drive the terminal.
    const visible = (text: string) =>
      text.replace(/[\p{Cc}\p{Cf}]/gu, (c) =>
        c === '\n' ? '↵' : c === '\t' ? '⇥' : `[U+${c.codePointAt(0)!.toString(16).toUpperCase()}]`
      );
    // The one-row preview must never wrap: a wrapped row would survive the next `\r\x1b[2K` and leave stale text.
    // Bound it by display cells (wide characters and expanded control tokens included), read on every render.
    const fit = (parts: string[], cells: number, fromEnd: boolean) => {
      const kept: string[] = [];
      let used = 0;
      for (const part of fromEnd ? [...parts].reverse() : parts) {
        const width = textCells(part);
        if (used + width > cells) break;
        used += width;
        kept.push(part);
      }
      return { text: (fromEnd ? kept.reverse() : kept).join(''), used, cut: kept.length < parts.length };
    };
    const render = () => {
      // An unsized terminal (no or zero columns) is treated as the conventional 80 columns.
      const width = Math.max(12, (output.columns || 80) - 1);
      let line: string;
      if (problem) {
        const shown = fit(Array.from(visible(problem)), width - 1, false);
        line = shown.text + (shown.cut ? '…' : '');
      } else {
        const tokens = (text: string) => Array.from(text).map(visible);
        const before = tokens(value.slice(0, cursor) + (pendingCR ? '\n' : '')),
          after = tokens(value.slice(cursor));
        // Two cells for the cursor marker and one ellipsis on each side; most of the room goes to the left.
        const room = width - 3;
        const left = fit(before, Math.ceil((room * 2) / 3), true);
        const right = fit(after, room - left.used, false);
        line = `${left.cut ? '…' : ''}${left.text}▏${right.text}${right.cut ? '…' : ''}`;
      }
      output.write('\r\x1b[2K' + line);
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      input.removeListener('data', data);
      input.removeListener('error', failed);
      input.removeListener('end', cancelled);
      input.removeListener('close', cancelled);
      signal?.removeEventListener('abort', cancelled);
      try {
        setRawMode(wasRaw);
      } catch (failure) {
        error ??= failure as Error;
      }
      if (!wasFlowing) input.pause();
      const complete = (failure?: Error | null) =>
        setImmediate(() => {
          output.removeListener('error', failed);
          output.removeListener('close', cancelled);
          const finalError = error ?? failure ?? outputFailure;
          if (finalError) reject(finalError);
          else resolve(value);
        });
      // Keep the error listener until the final write has drained, including terminal hangup.
      if (output.destroyed) complete(new PromptCancelled());
      else
        try {
          output.write('\x1b[?2004l\r\x1b[2K\n', complete);
        } catch (failure) {
          complete(failure as Error);
        }
    };
    const failed = (error: Error) => {
      outputFailure = error;
      finish(error);
    };
    const cancelled = () => finish(new PromptCancelled());
    const insert = (text: string) => {
      if (Buffer.byteLength(value) + Buffer.byteLength(text) > limit) {
        problem = rejectedInsertion = sizeProblem(Buffer.byteLength(value) + Buffer.byteLength(text));
        return;
      }
      // A later smaller character can fit after a rejected multibyte character in
      // the same unbracketed input chunk. Only deletion/clear acknowledges that loss.
      value = value.slice(0, cursor) + text + value.slice(cursor);
      cursor += text.length;
    };
    const left = () => {
      // Preserving CRLF on paste also requires treating it as one editing unit:
      // navigation, Backspace and Delete must never strand half of the line ending.
      if (cursor)
        cursor -=
          value.slice(cursor - 2, cursor) === '\r\n' || (/[\uDC00-\uDFFF]/.test(value[cursor - 1]!) && cursor > 1)
            ? 2
            : 1;
    };
    const right = () => {
      if (cursor < value.length)
        cursor += value.startsWith('\r\n', cursor) || value.codePointAt(cursor)! > 0xffff ? 2 : 1;
    };
    const sequences: Record<string, () => void> = {
      '\x1b[D': left,
      '\x1b[C': right,
      '\x1b[H': () => {
        cursor = 0;
      },
      '\x1b[F': () => {
        cursor = value.length;
      },
      '\x1b[1~': () => {
        cursor = 0;
      },
      '\x1b[4~': () => {
        cursor = value.length;
      },
      '\x1b[3~': () => {
        const from = cursor;
        right();
        value = value.slice(0, from) + value.slice(cursor);
        if (cursor !== from) rejectedInsertion = '';
        cursor = from;
      },
      '\x1b[A': () => {
        problem = 'Use Left/Right or Home/End to move; Ctrl+U clears the input.';
      },
      '\x1b[B': () => {
        problem = 'Use Left/Right or Home/End to move; Ctrl+U clears the input.';
      },
    };
    const addPaste = (text: string) => {
      pasteBytes += Buffer.byteLength(text);
      if (overflow) return;
      if (pasteBytes > limit) {
        overflow = true;
        paste = '';
      } else paste += text;
    };
    const data = (chunk: Buffer | string) => {
      if (settled) return;
      pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      try {
        while (pending && !settled) {
          // Bracketed paste below preserves bytes directly. Unframed input can split CRLF
          // across data events, so retain CR until the next character decides the pair.
          // A lone CR is the Enter key and becomes LF before editing or submission; no
          // timer or chunk boundary may turn a CRLF pair into two lines.
          if (pendingCR) {
            pendingCR = false;
            if (pending.startsWith('\n')) {
              pending = pending.slice(1);
              insert('\r\n');
              continue;
            }
            insert('\n');
          }
          if (pasting) {
            const at = pending.indexOf(end);
            if (at < 0) {
              let cut = pending.length - Math.min(end.length - 1, pending.length);
              // Keep a possible end-marker suffix without splitting a code point. An
              // isolated surrogate would inflate the UTF-8 count before reassembly.
              if (cut > 0 && /[\uD800-\uDBFF]/.test(pending[cut - 1]!) && /[\uDC00-\uDFFF]/.test(pending[cut]!)) cut--;
              addPaste(pending.slice(0, cut));
              pending = pending.slice(cut);
              break;
            }
            addPaste(pending.slice(0, at));
            if (overflow) problem = rejectedInsertion = sizeProblem(Buffer.byteLength(value) + pasteBytes);
            else insert(paste);
            paste = '';
            pasting = false;
            overflow = false;
            pasteBytes = 0;
            pending = pending.slice(at + end.length);
            continue;
          }
          if (pending.startsWith(begin)) {
            pending = pending.slice(begin.length);
            pasting = true;
            problem = '';
            continue;
          }
          if (pending[0] === '\x1b') {
            const sequence = Object.keys(sequences).find((key) => pending.startsWith(key));
            if (sequence) {
              problem = ''; // Restore editing context; rejectedInsertion still blocks submission.
              sequences[sequence]!();
              pending = pending.slice(sequence.length);
              continue;
            }
            if (
              [begin, ...Object.keys(sequences)].some((key) => key.startsWith(pending)) ||
              pending === '\x1bO' ||
              /^\x1b\[[0-?]*[ -/]*$/.test(pending)
            ) {
              // Raw input has no bound on transport delay between bytes, including
              // ESC itself. Wait for the sequence; Ctrl+C is the cancellation key.
              break;
            }
            // Unsupported keys are consumed whole, never typed: a CSI sequence, an SS3 key (F1–F4, application-mode
            // Home/End: ESC O x) or an Alt/Meta key (ESC plus one character).
            // Read boundaries never change the result: an Alt key split after its ESC is consumed the same way, and the
            // notice below shows that a key was not typed.
            const unsupported =
              pending.match(/^\x1b\[[0-?]*[ -/]*[@-~]/)?.[0] ??
              // An SS3 key is recognized across read boundaries too (a slow link can split F1 after its ESC).
              pending.match(/^\x1bO[^\p{Cc}]/u)?.[0] ??
              // A following control key (Ctrl+C, Ctrl+D, another ESC) is never swallowed with the ESC.
              pending.match(/^\x1b[^\p{Cc}]/u)?.[0];
            pending = pending.slice(unsupported?.length ?? 1);
            problem = 'Unsupported key; use Left/Right or Home/End to move.';
            continue;
          }
          const c = String.fromCodePoint(pending.codePointAt(0)!);
          pending = pending.slice(c.length);
          if (c === '\x03') {
            cancelled();
            break;
          }
          if (c === '\x04') {
            problem =
              rejectedInsertion ||
              (Buffer.byteLength(value) > limit ? sizeProblem(Buffer.byteLength(value)) : (validate?.(value) ?? ''));
            if (!problem) finish();
            continue;
          }
          problem = '';
          if (c === '\x7f' || c === '\b') {
            const to = cursor;
            left();
            value = value.slice(0, cursor) + value.slice(to);
            if (cursor !== to) rejectedInsertion = '';
          } else if (c === '\x15') {
            value = '';
            cursor = 0;
            rejectedInsertion = '';
          } else if (c === '\x01') cursor = 0;
          else if (c === '\x05') cursor = value.length;
          else if (c === '\r') {
            pendingCR = true;
          } else if (c === '\n' || c === '\t' || !/\p{Cc}/u.test(c)) insert(c);
          else problem = 'Unsupported control key; Ctrl+D submits and Ctrl+C cancels.';
        }
        if (!settled) render();
      } catch (error) {
        finish(error as Error);
      }
    };
    input.on('data', data);
    input.on('error', failed);
    input.on('end', cancelled);
    input.on('close', cancelled);
    output.on('error', failed);
    output.on('close', cancelled);
    signal?.addEventListener('abort', cancelled, { once: true });
    try {
      setRawMode(true);
      input.resume();
      output.write(
        `\n${paint(visible(message), 'heading')}\n${paint("Type or paste complete text. Enter adds a line and doesn't submit.", 'secondary')}\n${paint(visible(submitHint), 'accent')}\n${paint(`Limit: ${limit / 1024} KiB.`, 'secondary')}\n\x1b[?2004h`
      );
      render();
      if (signal?.aborted) cancelled();
    } catch (error) {
      finish(error as Error);
    }
  });
}
