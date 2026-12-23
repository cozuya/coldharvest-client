// #193: what a provider's refusal of an execution leaves, for a run's failure record and for one of `ch verify`'s steps.
import { readPrivate } from '../providers/storage.ts';
import { launchRefusalLimit, type LaunchExecutionOutcome } from '../providers/types.ts';
import { usageLedgerFile, usageLedgerFormat, type LedgerReport } from '../providers/usage-ledger.ts';

/**
 * go-v2.69 (#193): `record` is what may be public: the category of the refusal that stood and whether no response
 * completed before it (no earlier session, nothing submitted). `body` is private: the provider's request IDs of every
 * refused request and its explanation. `sessions` are the execution's sessions in order, the refused one last.
 */
export function providerRefusal(sessions: readonly Pick<LaunchExecutionOutcome, 'launch'>[], submitted: boolean) {
  const refused = sessions.at(-1)?.launch;
  const last = refused?.refusals?.at(-1);
  const requestIds = [...new Set(sessions.flatMap((value) => value.launch?.refusalRequestIds ?? []))].slice(
    0,
    launchRefusalLimit
  );
  return {
    record: {
      category: last && !last.continued ? last.category : null,
      beforeOutput: sessions.length === 1 && refused?.refusedBeforeOutput === true && !submitted,
    },
    body: {
      ...(requestIds.length && { providerRequestIds: requestIds }),
      ...(last?.explanation && { providerExplanation: last.explanation }),
    },
  };
}

/**
 * Whether the session had given its answer before its provider refused to go on: `submit` accepted a valid output and
 * the adapter kept it (`submitted`: read back, parsed, with the retrieval evidence its role needs). The adapter also keeps
 * an output `submit` refused for control characters alone, so the acceptance is asked for by itself. Codex's next
 * request, which the model makes only to end its turn, can be flagged although the answer was not.
 */
export const answeredBeforeRefusal = (outcome: LaunchExecutionOutcome) =>
  outcome.failure === 'refusal' && submittedAnswer(outcome);
/** HB33: the same of a session whose later response ended at the provider's output cap. */
export const answeredBeforeCap = (outcome: LaunchExecutionOutcome) =>
  outcome.failure === 'output_limit' && outcome.launch?.outputCapped === true && submittedAnswer(outcome);
const submittedAnswer = (outcome: LaunchExecutionOutcome) =>
  outcome.state !== 'rejected_before_execution' &&
  outcome.launch?.submitted === true &&
  !!outcome.launch.submissions?.accepted &&
  outcome.research !== null;

/** What a ledger says of a turn whose one failed request ended it, when every other request reported its usage. */
const refusedLastReasons = new Set(['attempts_without_usage', 'failed_terminal']);
/**
 * Whether the only usage an answered session is missing is that of the request its provider refused, read from its saved
 * ledger: one request without usage, made after every response (the submission's too) had reported its own. Codex only:
 * Claude Code's ledger counts a request it retried there, never the refused one. Anything the ledger does not show, or a
 * ledger that cannot be read, is no.
 */
export async function onlyRefusedRequestUnmeasured(directory: string, outcome: LaunchExecutionOutcome) {
  const ledger = await readPrivate(directory, usageLedgerFile)
    .then((text) => JSON.parse(text) as Partial<LedgerReport> | null)
    .catch(() => null);
  return (
    answeredBeforeRefusal(outcome) &&
    // A request the harness retried is another one without usage; the adapter stops at the first refusal.
    !outcome.launch?.transportRetries &&
    ledger?.format === usageLedgerFormat &&
    ledger.harness === 'codex' &&
    ledger.accounting === 'lower_bound' &&
    ledger.attemptsWithoutUsage === 1 &&
    !!ledger.responses?.length &&
    !!ledger.failedAttemptCalls &&
    // A call the refused request itself made could be the submission.
    Object.values(ledger.failedAttemptCalls).every((count) => count === 0) &&
    !!ledger.reasons?.every((reason) => refusedLastReasons.has(reason)) &&
    ledger.reasons.includes('failed_terminal')
  );
}
