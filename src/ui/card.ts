// Result cards: the one block a command ends on. Drawn with Clack's own box glyphs (as `note` draws
// them) but with the outcome's symbol, which `note` cannot change. Without a terminal a card is plain
// lines: the title, then `Label: value`.
import { styleText } from 'node:util';
import {
  S_BAR,
  S_BAR_H,
  S_BAR_END,
  S_CORNER_BOTTOM_LEFT,
  S_CORNER_BOTTOM_RIGHT,
  S_CORNER_TOP_RIGHT,
  S_STEP_ACTIVE,
  S_STEP_CANCEL,
  S_STEP_ERROR,
  S_STEP_SUBMIT,
} from '@clack/prompts';
import { sanitizeTerminalText, textCells, wrapExact, wrapText } from '../text.ts';

/** success ◆, info ◇, warning ▲ (incomplete), stop ■ (stopped or failed). The title always says it in words. */
export type CardTone = 'success' | 'info' | 'warning' | 'stop';
/**
 * A row: prose, or a labelled value. An `exact` value (a path, a URL, a citation) is shown whole and wraps
 * without dropping or changing a character: joining its lines gives back the value.
 */
export type CardRow =
  | string
  | { readonly label: string; readonly value: string; readonly exact?: boolean; readonly highlight?: boolean };
export interface Card {
  readonly tone: CardTone;
  readonly title: string;
  readonly rows: readonly CardRow[];
  /** Stay on Clack's guide, leaving room for a finding, paths and commands. */
  readonly compact?: boolean;
  /** In a command list, align descriptions together or stack all of them on a narrow screen. */
  readonly alignLabels?: boolean;
  readonly subject?: string;
}

/** Only suggest an action. The command is never executed or reparsed from prose. */
export interface NextAction {
  readonly label: string;
  readonly command: string;
}

/** Let the terminal soft-wrap the command so copying it never inserts newlines or guide glyphs. */
export function renderOutro(next: string | NextAction, columns: number | null): string {
  const text = typeof next === 'string' ? next : next.label;
  const command =
    typeof next === 'string' ? '' : sanitizeTerminalText(next.command, { maxLength: Number.MAX_SAFE_INTEGER });
  const parts = text.split('\n').map(safe);
  if (columns === null) return parts.join('\n') + '\n' + (command ? 'Next: ' + command + '\n' : '');
  const [first = '', ...rest] = parts.flatMap((part) => wrapText(part, columns - 4));
  return [
    styleText('gray', S_BAR),
    styleText('gray', S_BAR_END) + '  ' + first,
    ...rest.map((line) => '   ' + line),
    ...(command ? ['', '   ' + styleText(['bold', 'cyan'], command)] : []),
    '',
    '',
  ].join('\n');
}

const symbols = {
  success: () => styleText('green', S_STEP_ACTIVE),
  info: () => styleText('green', S_STEP_SUBMIT),
  warning: () => styleText('yellow', S_STEP_ERROR),
  stop: () => styleText('red', S_STEP_CANCEL),
};
const safe = (text: string) => sanitizeTerminalText(text, { maxLength: 2000 });
/** #156 N2b-1: a whole-line row is wrapped, never cut at 2,000 characters: it may hold a whole citation. */
const safeLine = (text: string) => sanitizeTerminalText(text, { maxLength: 16_384 });
const pad = (text: string, cells: number) => text + ' '.repeat(Math.max(0, cells - textCells(text)));
// Below this many cells beside its label a value moves under the label instead.
const MIN_VALUE_CELLS = 16;

// Measure plain text first. Apply terminal styles only after sanitizing and wrapping each line.
function compactCard(card: Card, columns: number): string[] {
  const width = Math.max(10, columns - 4);
  const bar = styleText('gray', S_BAR);
  const guide = (text: string) => (text ? `${bar}  ${text}` : bar);
  const lines = [bar];
  if (card.subject) for (const line of wrapText(card.subject, width)) lines.push(guide(styleText('cyan', line)));
  const [first = '', ...more] = wrapText(card.title, width);
  lines.push(
    `${symbols[card.tone]()}  ${styleText('bold', first)}`,
    ...more.map((line) => guide(styleText('bold', line)))
  );
  // A single long label must not squeeze every other value into a narrow column.
  const maxLabel = card.alignLabels ? Infinity : Math.min(16, width - MIN_VALUE_CELLS - 2);
  let labelWidth = 0;
  for (const row of card.rows) {
    if (typeof row === 'string') continue;
    const cells = textCells(row.label);
    if (cells <= maxLabel) labelWidth = Math.max(labelWidth, cells);
  }
  for (const row of card.rows) {
    if (typeof row === 'string') {
      lines.push(...wrapText(row, width).map(guide));
      continue;
    }
    const wrap = row.exact ? wrapExact : wrapText;
    const beside =
      width >= labelWidth + 2 + MIN_VALUE_CELLS &&
      textCells(row.label) <= maxLabel &&
      (!row.exact || textCells(row.value) <= width - labelWidth - 2);
    if (!beside) for (const label of wrapText(row.label, width)) lines.push(guide(styleText('cyan', label)));
    const indent = beside ? labelWidth + 2 : 0;
    const values = wrap(row.value, width - indent);
    values.forEach((line, i) => {
      const prefix = beside && i === 0 ? styleText('cyan', pad(row.label, indent)) : ' '.repeat(indent);
      lines.push(guide(prefix + (row.highlight ? styleText('bold', line) : line)));
    });
  }
  return lines;
}

/** The card's lines for a terminal `columns` wide, or plain lines when `columns` is null. */
export function renderCard(card: Card, columns: number | null): string[] {
  const title = safe(card.title);
  const subject = card.subject ? safe(card.subject) : '';
  const rows = card.rows.map((row) =>
    typeof row === 'string'
      ? safeLine(row)
      : {
          label: safe(row.label),
          value: row.exact ? sanitizeTerminalText(row.value, { maxLength: Number.MAX_SAFE_INTEGER }) : safe(row.value),
          exact: row.exact === true,
          highlight: row.highlight === true,
        }
  );
  const wrap = (row: { value: string; exact: boolean }, width: number) =>
    row.exact ? wrapExact(row.value, width) : wrapText(row.value, width);
  if (columns === null)
    return [
      ...(subject ? [subject] : []),
      title,
      ...rows.map((row) => (typeof row === 'string' ? row : `${row.label}: ${row.value}`)),
    ];
  if (card.compact) return compactCard({ ...card, title, subject, rows }, columns);
  const labelCells = Math.max(0, ...rows.map((row) => (typeof row === 'string' ? 0 : textCells(row.label))));
  // Six cells of frame (`│  ` and `  │`) and one spare last column, so no row wraps by itself.
  const available = Math.max(10, columns - 7);
  // Values sit beside their labels unless the terminal leaves them too little room there.
  const beside = available - labelCells - 2 >= MIN_VALUE_CELLS;
  const natural = Math.max(
    textCells(title) + 2,
    ...rows.map((row) =>
      typeof row === 'string'
        ? textCells(row)
        : beside
          ? labelCells + 2 + textCells(row.value)
          : Math.max(textCells(row.label), textCells(row.value))
    )
  );
  const inner = Math.min(natural, available);
  const [heading = '', ...titleRest] = wrapText(title, inner);
  const body = [...titleRest];
  for (const row of rows) {
    if (typeof row === 'string') body.push(...wrapText(row, inner));
    else if (beside) {
      const [first = '', ...rest] = wrap(row, inner - labelCells - 2);
      body.push(
        `${pad(row.label, labelCells)}  ${first}`,
        ...rest.map((line) => `${' '.repeat(labelCells + 2)}${line}`)
      );
    } else body.push(...wrapText(row.label, inner), ...wrap(row, inner));
  }
  const bar = styleText('gray', S_BAR);
  const rule = (cells: number) => styleText('gray', S_BAR_H.repeat(Math.max(1, cells)));
  return [
    bar,
    `${symbols[card.tone]()}  ${heading} ${rule(inner + 1 - textCells(heading))}${styleText('gray', S_CORNER_TOP_RIGHT)}`,
    ...body.map((line) => `${bar}  ${pad(line, inner)}  ${bar}`),
    // Client-go G: the box closes on itself (`╰───╯`); what follows continues the rail below it.
    `${styleText('gray', S_CORNER_BOTTOM_LEFT)}${rule(inner + 4)}${styleText('gray', S_CORNER_BOTTOM_RIGHT)}`,
  ];
}
