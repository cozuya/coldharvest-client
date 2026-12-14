// Terminal-safe rendering of untrusted text such as user arguments or backend messages.
import { eastAsianWidth } from 'get-east-asian-width';

// C0/C1 controls (including ESC, which starts terminal sequences), DEL, invisible formatting
// characters, bidirectional marks/overrides/isolates that can visually reorder a line, every other
// default-ignorable code point (tags, variation selectors, fillers), and interlinear annotations.
const UNSAFE_CLASS = String.raw`\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\p{Default_Ignorable_Code_Point}\ufff9-\ufffb`;
const UNSAFE = new RegExp(`[${UNSAFE_CLASS}]`, 'gu');

// Removes terminal controls and bounds the result; newlines and tabs become spaces unless allowed.
// Shortened text ends at a word boundary when one falls in the last two fifths of what is kept, so an
// excerpt never stops inside a word that could have been left out whole.
export function sanitizeTerminalText(text: string, { maxLength = 500, multiline = false } = {}): string {
  // U+2028/U+2029 are line and paragraph separators; treat them like newlines.
  const flattened = multiline
    ? text.replace(/\r\n?|[\u2028\u2029]/g, '\n')
    : text.replace(/[\r\n\t\u2028\u2029]+/g, ' ');
  const cleaned = flattened.replace(UNSAFE, '');
  const chars = [...cleaned];
  if (chars.length <= maxLength) return cleaned;
  let kept = chars.slice(0, Math.max(0, maxLength - 1));
  // A word boundary is whitespace at the cut itself or before it; the whitespace is dropped.
  let boundary = /\s/.test(chars[kept.length] ?? '') ? kept.length : -1;
  for (let index = kept.length - 1; boundary < 0 && index >= Math.ceil(kept.length * 0.6); index--)
    if (/\s/.test(kept[index]!)) boundary = index;
  if (boundary > 0) {
    kept = kept.slice(0, boundary);
    while (kept.length && /\s/.test(kept.at(-1)!)) kept.pop();
  }
  return `${kept.join('')}…`;
}

/**
 * Whether `LocalUi.exact` shows this text character for character. That display removes what
 * `sanitizeTerminalText` removes, normalizes line separators and expands tabs to spaces.
 */
export function terminalShowsVerbatim(text: string): boolean {
  return (
    !text.includes('\t') && sanitizeTerminalText(text, { maxLength: Number.MAX_SAFE_INTEGER, multiline: true }) === text
  );
}

// A single user-supplied token shown inside an error message. JSON quoting keeps spaces and
// unusual characters visible without letting them act as terminal controls.
export function displayToken(token: string): string {
  return JSON.stringify(sanitizeTerminalText(token, { maxLength: 120 }));
}

// Display width in terminal cells, measured per grapheme cluster: East Asian wide/fullwidth
// characters (complete Unicode data), emoji presentations, flags and keycaps take two cells;
// combining sequences stay with their base.
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const EMOJI = /\p{Extended_Pictographic}/u;
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}|\ufe0f/u;

const FLAG = /^\p{Regional_Indicator}{2}$/u;
const KEYCAP = /\u20e3/u;

function graphemeCells(grapheme: string): number {
  if (FLAG.test(grapheme) || KEYCAP.test(grapheme)) return 2;
  if (EMOJI.test(grapheme) && EMOJI_PRESENTATION.test(grapheme)) return 2;
  // Unicode East Asian Width of the base character (ambiguous characters count as narrow).
  return eastAsianWidth(grapheme.codePointAt(0) ?? 0);
}

export function textCells(text: string): number {
  let cells = 0;
  for (const { segment } of segmenter.segment(text)) cells += graphemeCells(segment);
  return cells;
}

/**
 * Client #41: text cut to at most `cells` terminal cells (wide graphemes count two), ending with an ellipsis when cut.
 * Unlike wrapping it has no minimum width; zero or fewer cells give an empty string.
 */
export function truncateCells(text: string, cells: number): string {
  if (textCells(text) <= cells) return text;
  if (cells <= 0) return '';
  let out = '';
  let used = 0;
  for (const { segment } of segmenter.segment(text)) {
    const width = graphemeCells(segment);
    if (used + width > cells - 1) break;
    out += segment;
    used += width;
  }
  return `${out}…`;
}

// Breaks text into lines of at most `width` cells without removing, normalizing, or reordering
// anything: joining the lines gives back the exact input. Breaks before a space when one is available,
// so words stay whole and the space stays visible at the start of the next line; otherwise after a
// `/`, so path components stay whole where possible.
export function wrapExact(text: string, width: number): string[] {
  const max = Math.max(10, Math.floor(width));
  const lines: string[] = [];
  let line: string[] = [];
  let cells = 0;
  const cellsOf = (parts: readonly string[]) => parts.reduce((total, part) => total + graphemeCells(part), 0);
  for (const { segment } of segmenter.segment(text)) {
    const size = graphemeCells(segment);
    if (line.length && cells + size > max) {
      // Before the last space that has a non-space before it, else after the last slash; either break
      // is used only if what follows it still leaves room for this grapheme.
      const next = (index: number) => (index < line.length ? line[index] : segment);
      let space = line.length;
      while (space > 0 && !(line[space - 1] !== ' ' && next(space) === ' ')) space--;
      const slash = line.lastIndexOf('/') + 1;
      let keep = space > 0 ? space : slash > 0 && slash < line.length ? slash : line.length;
      if (cellsOf(line.slice(keep)) + size > max) keep = line.length;
      // A space at the end of a line is invisible; carry trailing spaces to the next line instead.
      let visible = keep;
      while (visible > 1 && line[visible - 1] === ' ') visible--;
      if (visible < keep && cellsOf(line.slice(visible)) + size <= max) keep = visible;
      lines.push(line.slice(0, keep).join(''));
      line = line.slice(keep);
      cells = cellsOf(line);
    }
    line.push(segment);
    cells += size;
  }
  lines.push(line.join(''));
  return lines;
}

// Word-wraps prose to `width` cells; the space at each break is dropped, and a word longer than a
// line is broken with wrapExact. Use wrapExact for anything that must be shown exactly, like paths.
export function wrapText(text: string, width: number): string[] {
  const max = Math.max(10, Math.floor(width));
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    let cells = 0;
    for (const word of paragraph.split(' ')) {
      const wordCells = textCells(word);
      const candidateCells = cells + (line ? 1 : 0) + wordCells;
      if (candidateCells <= max) {
        line = line ? `${line} ${word}` : word;
        cells = candidateCells;
        continue;
      }
      if (line) lines.push(line);
      const pieces = wrapExact(word, max);
      lines.push(...pieces.slice(0, -1));
      line = pieces.at(-1) ?? '';
      cells = textCells(line);
    }
    lines.push(line);
  }
  return lines;
}

// Characters a displayed path must never contain raw: everything UNSAFE removes, newlines, tabs,
// line/paragraph separators, and blanks that look like an ordinary space or like nothing.
const PATH_UNSAFE_CLASS = String.raw`${UNSAFE_CLASS}\n\r\t\u2028\u2029\u00a0\u1680\u2000-\u200a\u202f\u205f\u2800\u3000`;
const PATH_UNSAFE = new RegExp(`[${PATH_UNSAFE_CLASS}]`, 'u');
const PATH_UNSAFE_ALL = new RegExp(`[${PATH_UNSAFE_CLASS}]`, 'gu');

// Shows a path exactly. A path of ordinary visible characters is shown as is. Any path with
// whitespace, quotes, backslashes, controls, or invisible characters is shown JSON-quoted with those
// characters escaped, so leading/trailing or repeated spaces stay visible and the text on screen
// identifies exactly one path. Nothing is truncated or normalized.
export function displayPath(value: string): string {
  if (!/[\s"\\]/.test(value) && !PATH_UNSAFE.test(value)) return value;
  return JSON.stringify(value).replace(PATH_UNSAFE_ALL, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, '0')}`;
  });
}
