import { usdText } from '../providers/usage-report.ts';
import { spendBasis } from './spend-label.ts';

/**
 * #179 W8l: where the terminal shows money. Subscription use is not charged per call, so its API-equivalent figures
 * stay in the records, usage reports and run pages, and the terminal shows none: a run stops at its natural
 * points with a plain question, and its steps show their time. An API key's spend is real money: a run that can spend
 * one says once where it stops and asks once when it gets there, and shows no other amount.
 */
/** Whether a spend basis (as `spendBasis` words it) includes an API key's spend. */
export const basisPays = (basis: string): boolean => basis !== spendBasis([]);

/**
 * The one line an API-key run starts with. The stop bounds what the run admits: a provider session already running
 * is measured when it ends, so it can pass the stop, which the line says.
 */
export function stopsAtLine(capMicrousd: number, basis: string): string {
  return (
    'Stops at ' +
    usdText(capMicrousd) +
    ' of your API key' +
    (basis === spendBasis(['api_key']) ? '' : ' (subscription use counts at API prices)') +
    '. A session already running can go past it.'
  );
}

/** Two amounts that differ by less than a cent are said to the microdollar, so a raise never reads as no change. */
function stopAmounts(capMicrousd: number, raisedMicrousd: number): [string, string] {
  if (usdText(capMicrousd) !== usdText(raisedMicrousd)) return [usdText(capMicrousd), usdText(raisedMicrousd)];
  const exact = (microusd: number) => '$' + (microusd / 1e6).toFixed(6);
  return [exact(capMicrousd), exact(raisedMicrousd)];
}

/**
 * The one question an API-key run asks at its stop, when the next step does not fit under it: raise it to `raised`
 * and do `next` (`start proof attempt 3`).
 */
export function raiseStopQuestion(capMicrousd: number, raisedMicrousd: number, next: string): string {
  const [from, to] = stopAmounts(capMicrousd, raisedMicrousd);
  return 'Raise the stop on your API key from ' + from + ' to ' + to + ' and ' + next + '?';
}

/** A plain question for a natural stopping point (`start proof attempt 3` → `Start proof attempt 3?`). */
export const stoppingPointQuestion = (next: string): string => next.charAt(0).toUpperCase() + next.slice(1) + '?';

/**
 * Owner, 2026-12-23: going on costs no money in a check that uses only subscriptions, so its cap ends it only once the
 * known spend reaches what was agreed to at the start. Until then the next step is admitted without a question, although
 * one as large as the largest so far would not fit under the cap.
 */
export const goesOnUnasked = (basis: string, totalMicrousd: number, agreedMicrousd: number): boolean =>
  !basisPays(basis) && totalMicrousd < agreedMicrousd;

/**
 * A recorded cause, or a line that says one, as the terminal shows it. The causes a cap stops a check with stay in the
 * record as they are (the service and the repair rule read them); the terminal says them as the stopping point, or the
 * API-key stop, they are.
 */
export function shownCause(text: string, pays: boolean): string {
  const before = pays ? 'Paused at the stop on your API key before ' : 'Paused before ';
  const passed = (what: string) =>
    pays ? what + ' passed the stop on your API key.' : 'Paused after ' + what.toLowerCase() + '.';
  return text
    .replace(/The cap cannot admit another proof round\./gu, before + 'the next proof attempt.')
    .replace(/The cap cannot admit the next verification phase\./gu, before + 'the next phase.')
    .replace(
      /The (?:cap cannot admit|remaining cap cannot cover) ([^.]+)\./gu,
      (_, what: string) => before + what + '.'
    )
    .replace(/Spend so far is only a minimum\./gu, 'Paused before the next proof attempt.')
    .replace(
      /The measured spend exceeds the cap\./gu,
      pays ? 'The spend passed the stop on your API key.' : 'Paused after the last phase.'
    )
    .replace(/The statement exceeded its verification cap\./gu, passed('The statement'))
    .replace(/The re-review exceeded its \$[\d,]+\.\d\d cap\./gu, passed('The re-review'))
    .replace(
      /run verify again to raise the cap and continue/gu,
      pays ? 'run verify again to raise the stop and continue' : 'run verify again to continue'
    )
    .replace(
      /Run verify again to reconsider the cap\./gu,
      pays ? 'Run verify again to reconsider the stop.' : 'Run verify again to continue.'
    );
}
