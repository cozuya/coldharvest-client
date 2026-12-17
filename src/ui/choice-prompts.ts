// Client #157: setup questions that clack has no widget for. Each is a small @clack/core prompt drawn like clack's
// own multiselect: arrows move, space toggles, enter answers, escape or Ctrl+C cancels (the answer is then
// clack's cancel symbol, as from every other prompt).
import type { Readable, Writable } from 'node:stream';
import { styleText } from 'node:util';
import { CANCEL_SYMBOL, getColumns, getRows, Prompt, SelectPrompt } from '@clack/core';
import { truncateCells, wrapText } from '../text.ts';
import {
  limitOptions,
  S_BAR,
  S_BAR_END,
  S_CHECKBOX_ACTIVE,
  S_CHECKBOX_INACTIVE,
  S_CHECKBOX_SELECTED,
  S_RADIO_ACTIVE,
  S_RADIO_INACTIVE,
  symbol,
} from '@clack/prompts';

interface Row {
  readonly value: string;
  readonly label: string;
}
interface Io {
  readonly input: Readable;
  readonly output: Writable;
  readonly signal: AbortSignal;
  readonly message: string;
  /** A dim line under the question while it is asked: what the answer applies to. */
  readonly hint?: string;
}

/** Keep dates and titles in a stable list. Show only the highlighted attempt's history beneath it.
 * Clack owns the cursor, scrolling, input, cancellation and focus colours as it does in setup. */
export function attemptPrompt<T extends string>(
  io: Io & { initialValue: T; options: { value: T; label: string; hint?: string }[] }
): Promise<T | symbol> {
  return new SelectPrompt({
    ...io,
    render() {
      const row = this.options[this.cursor]!;
      const grayBar = styleText('gray', S_BAR);
      const width = Math.max(10, getColumns(io.output) - 4);
      const height = getRows(io.output);
      const [question = '', ...more] = wrapText(io.message, width);
      const bar = styleText('cyan', S_BAR);
      const head =
        [grayBar, symbol(this.state) + '  ' + question, ...more.map((line) => bar + '  ' + line)].join('\n') + '\n';
      if (this.state === 'submit') return head + grayBar + '  ' + styleText('dim', row.label);
      if (this.state === 'cancel') return head + grayBar;
      // Reserve the guide, all question lines, the controls and a spare last row. Clack always
      // keeps the cursor row even when a long disambiguating ID wraps past its nominal budget.
      const reserved = 4 + more.length;
      const detail = wrapText(row.hint ?? '', width);
      const desired = Math.min(4, detail.length, Math.max(1, height - reserved - 5));
      const choices = limitOptions({
        options: this.options,
        cursor: this.cursor,
        output: io.output,
        columnPadding: 4,
        rowPadding: reserved + desired + 1,
        style: (entry, active) =>
          active
            ? styleText('green', S_RADIO_ACTIVE) + ' ' + entry.label
            : styleText('dim', S_RADIO_INACTIVE + ' ' + entry.label),
      });
      const space = height - reserved - choices.length;
      const maxLines = Math.min(4, space > 1 ? space - 1 : space);
      if (maxLines < 1) detail.length = 0;
      else if (detail.length > maxLines)
        detail.splice(maxLines - 1, Infinity, truncateCells(detail.slice(maxLines - 1).join(' '), width));
      const lines = [...choices, ...(space > 1 ? [''] : []), ...detail].map((line) => bar + (line ? '  ' + line : ''));
      return (
        head +
        lines.join('\n') +
        '\n' +
        styleText('cyan', S_BAR_END) +
        '  ' +
        styleText('dim', '↑↓ Move   Enter Confirm')
      );
    },
  })
    .prompt()
    .then((value) => value ?? CANCEL_SYMBOL);
}

const box = (selected: boolean, active: boolean) =>
  selected
    ? styleText('green', S_CHECKBOX_SELECTED)
    : active
      ? styleText('cyan', S_CHECKBOX_ACTIVE)
      : styleText('dim', S_CHECKBOX_INACTIVE);

/**
 * One checkbox list drawn the way clack draws its own: the message, a row per entry with the cursor's row
 * highlighted, the answer once given, and the refusal of an answer under the rows.
 */
function draw(
  prompt: Prompt<string[]>,
  io: Io,
  rows: readonly (Row & { selected: boolean })[],
  cursor: number,
  answer: () => string,
  instructions = '↑↓ Move   Space Select   Enter Confirm'
) {
  const message = io.message;
  const head = `${styleText('gray', S_BAR)}\n${symbol(prompt.state)}  ${message}\n`;
  if (prompt.state === 'submit') return `${head}${styleText('gray', S_BAR)}  ${styleText('dim', answer())}`;
  if (prompt.state === 'cancel') return `${head}${styleText('gray', S_BAR)}`;
  const bar = styleText(prompt.state === 'error' ? 'yellow' : 'cyan', S_BAR);
  const hint = io.hint ? `${bar}  ${styleText('dim', io.hint)}\n` : '';
  // The rows the hint takes once wrapped, after the bar and its two spaces.
  const columns = Math.max(1, ((io.output as { columns?: number }).columns ?? 80) - 3);
  const hintRows = io.hint ? Math.ceil(io.hint.length / columns) : 0;
  // A list taller than the terminal scrolls with the cursor, wrapped labels counted, as clack's own lists do.
  const lines = limitOptions({
    options: rows,
    cursor,
    output: io.output,
    columnPadding: 3,
    // The hint's rows are kept beside clack's own padding of 4.
    ...(hintRows ? { rowPadding: 4 + hintRows } : {}),
    style: (row, active) => `${box(row.selected, active)} ${active ? row.label : styleText('dim', row.label)}`,
  }).map((line) => `${bar}  ${line}`);
  const end = styleText(prompt.state === 'error' ? 'yellow' : 'cyan', S_BAR_END);
  const footer = prompt.state === 'error' ? styleText('yellow', prompt.error) : styleText('dim', instructions);
  return `${head}${hint}${lines.join('\n')}\n${end}  ${footer}`;
}

/**
 * Provider access: one row per provider and access mode. At most one row of a provider is selected (selecting
 * the other row of the same provider moves the selection to it), a selected row can be deselected, and enter
 * is refused until a row is selected. A row's provider is its value up to the first `:`. The answer keeps the
 * initial order (the stored preference order), with newly selected rows after it.
 */
export function accessPrompt(
  io: Io & { readonly options: readonly Row[]; readonly initial: readonly string[] }
): Promise<string[] | symbol> {
  const provider = (value: string) => value.slice(0, value.indexOf(':'));
  const offered = io.initial.filter((value) => io.options.some((row) => row.value === value));
  // An initial answer with two rows of one provider keeps the one a start uses, the subscription (in the place of
  // that provider's first row): the prompt never shows what it refuses, nor moves the provider to its API key.
  const kept = (value: string) =>
    offered.find((other) => provider(other) === provider(value) && other.endsWith(':subscription')) ?? value;
  let selected = offered
    .filter((value, index) => offered.findIndex((other) => provider(other) === provider(value)) === index)
    .map(kept);
  let cursor = 0;
  const prompt: Prompt<string[]> = new Prompt<string[]>(
    {
      input: io.input,
      output: io.output,
      signal: io.signal,
      validate: (value) => (value?.length ? undefined : 'Select at least one provider access (space selects).'),
      render: () =>
        draw(
          prompt,
          io,
          io.options.map((row) => ({ ...row, selected: selected.includes(row.value) })),
          cursor,
          () => selected.map((value) => io.options.find((row) => row.value === value)!.label).join(', ')
        ),
    },
    false
  );
  prompt.value = [...selected];
  prompt.on('cursor', (action) => {
    if (action === 'up') cursor = (cursor + io.options.length - 1) % io.options.length;
    else if (action === 'down') cursor = (cursor + 1) % io.options.length;
    else if (action === 'space') {
      const row = io.options[cursor]!;
      selected = selected.includes(row.value)
        ? selected.filter((value) => value !== row.value)
        : [...selected.filter((value) => provider(value) !== provider(row.value)), row.value];
      prompt.value = [...selected];
    }
  });
  return prompt.prompt() as Promise<string[] | symbol>;
}

/**
 * Fields: an "All fields" row (the option whose value is `all`) over the list of fields. Checked, it hides the
 * list and answers every field, also those added later. Unchecking it shows the list with nothing selected;
 * checking it again selects every field and the list stays shown; unchecking it again clears them. A field
 * deselected while every field is checked unchecks "All fields" and keeps the others. Enter needs a selection.
 */
export function fieldsPrompt(
  io: Io & { readonly options: readonly Row[]; readonly initial: readonly string[]; readonly all?: string }
): Promise<string[] | symbol> {
  const all = io.all ?? '*';
  const allRow = io.options.find((row) => row.value === all) ?? { value: all, label: 'All fields' };
  const fields = io.options.filter((row) => row.value !== all);
  let everything = io.initial.includes(all);
  let selected = everything ? [] : fields.filter((row) => io.initial.includes(row.value)).map((row) => row.value);
  let listed = !everything;
  let cursor = 0;
  const rows = () => [
    { ...allRow, selected: everything },
    ...(listed ? fields.map((row) => ({ ...row, selected: everything || selected.includes(row.value) })) : []),
  ];
  const answer = () =>
    everything ? [all] : fields.filter((row) => selected.includes(row.value)).map((row) => row.value);
  const prompt: Prompt<string[]> = new Prompt<string[]>(
    {
      input: io.input,
      output: io.output,
      signal: io.signal,
      validate: (value) => (value?.length ? undefined : 'Select at least one field, or All fields (space selects).'),
      render: () =>
        draw(
          prompt,
          io,
          rows(),
          cursor,
          () =>
            everything
              ? allRow.label
              : fields
                  .filter((row) => selected.includes(row.value))
                  .map((row) => row.label)
                  .join(', '),
          listed ? undefined : 'Space Choose individual fields   Enter Keep all'
        ),
    },
    false
  );
  prompt.value = answer();
  prompt.on('cursor', (action) => {
    const count = rows().length;
    if (action === 'up') cursor = (cursor + count - 1) % count;
    else if (action === 'down') cursor = (cursor + 1) % count;
    else if (action === 'space') {
      if (cursor === 0) {
        everything = !everything;
        selected = [];
        listed = true;
      } else {
        const row = fields[cursor - 1]!;
        if (everything) {
          everything = false;
          selected = fields.map((field) => field.value).filter((value) => value !== row.value);
        } else
          selected = selected.includes(row.value)
            ? selected.filter((value) => value !== row.value)
            : [...selected, row.value];
      }
      prompt.value = answer();
    }
  });
  return prompt.prompt() as Promise<string[] | symbol>;
}
