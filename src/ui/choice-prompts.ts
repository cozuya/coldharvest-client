// Client #157: setup questions that clack has no widget for. Each is a small @clack/core prompt drawn like clack's
// own multiselect: arrows move, space toggles, enter answers, escape or Ctrl+C cancels (the answer is then
// clack's cancel symbol, as from every other prompt).
import type { Readable, Writable } from 'node:stream';
import { styleText } from 'node:util';
import { Prompt } from '@clack/core';
import {
  limitOptions,
  S_BAR,
  S_BAR_END,
  S_CHECKBOX_ACTIVE,
  S_CHECKBOX_INACTIVE,
  S_CHECKBOX_SELECTED,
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
  answer: () => string
) {
  const message = io.message;
  const head = `${styleText('gray', S_BAR)}\n${symbol(prompt.state)}  ${message}\n`;
  if (prompt.state === 'submit') return `${head}${styleText('gray', S_BAR)}  ${styleText('dim', answer())}`;
  if (prompt.state === 'cancel') return `${head}${styleText('gray', S_BAR)}`;
  const bar = styleText(prompt.state === 'error' ? 'yellow' : 'cyan', S_BAR);
  // A list taller than the terminal scrolls with the cursor, wrapped labels counted, as clack's own lists do.
  const lines = limitOptions({
    options: rows,
    cursor,
    output: io.output,
    columnPadding: 3,
    style: (row, active) => `${box(row.selected, active)} ${active ? row.label : styleText('dim', row.label)}`,
  }).map((line) => `${bar}  ${line}`);
  const end = styleText(prompt.state === 'error' ? 'yellow' : 'cyan', S_BAR_END);
  const footer =
    prompt.state === 'error'
      ? styleText('yellow', prompt.error)
      : styleText('dim', '↑/↓ to navigate • Space: select • Enter: confirm');
  return `${head}${lines.join('\n')}\n${end}  ${footer}`;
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
        draw(prompt, io, rows(), cursor, () =>
          everything
            ? allRow.label
            : fields
                .filter((row) => selected.includes(row.value))
                .map((row) => row.label)
                .join(', ')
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
