import type { LocalUi } from './local.ts';

/** Elapsed time for display: `41s`, `1m 5s`, and `2h 23m` from one hour on. */
export function elapsedText(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return seconds + 's';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's';
  return Math.floor(seconds / 3600) + 'h ' + Math.floor((seconds % 3600) / 60) + 'm';
}

export type StageUi = Pick<LocalUi, 'line'> & Partial<Pick<LocalUi, 'stage'>>;
/**
 * #92 B5: what a finished step says: its line, or its line with the mark of a step that did not succeed, or
 * nothing at all (a phase restored from a saved run, which a resumed run has already summarized).
 */
export type StageOutcome =
  | string
  | { readonly text: string; readonly end: 'error' | 'cancel' }
  | { readonly hidden: true }
  | undefined;

/**
 * Runs work as a step. `describe` turns its value into the line the step collapses to (its result, not only its
 * label); `footer` is one line under the live row, such as a spend meter.
 */
export async function runStage<T>(
  ui: StageUi,
  label: string,
  work: () => Promise<T>,
  describe?: (value: T) => StageOutcome,
  footer?: string
): Promise<T> {
  if (ui.stage) return ui.stage(label, work, describe, footer);
  await ui.line(label);
  const value = await work();
  const outcome = describe?.(value);
  const text = typeof outcome === 'string' ? outcome : outcome && 'text' in outcome ? outcome.text : undefined;
  if (text) await ui.line(text);
  return value;
}

/** A spend meter: what was spent against the cap, as an amount and a bar. */
export function spendMeter(spentMicrousd: number, capMicrousd: number, usd: (microusd: number) => string): string {
  const filled = Math.max(0, Math.min(16, Math.round((spentMicrousd / capMicrousd) * 16)));
  return (
    'Spent ' + usd(spentMicrousd) + ' of ' + usd(capMicrousd) + '  ' + '█'.repeat(filled) + '░'.repeat(16 - filled)
  );
}
