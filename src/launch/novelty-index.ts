import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  canonicalTransportJson,
  eligibleNoveltySolve,
  eligibleVerificationSolve,
  idSchema,
  leanFoundSchema,
  noveltyHeadline as contractNoveltyHeadline,
  noveltyAttemptSchema,
  noveltyCheckSchema,
  targetCardSchema,
  verificationCheckApproves,
  verificationCheckSchema,
  verificationFidelityApproves,
  verificationFidelityLabel,
  type NoveltyAttempt,
  type NoveltyCheck,
  type NoveltyHeadline,
  type VerificationCheck,
} from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { syncDirectory } from '../persistence/atomic-file.ts';
import { providerName } from '../ui/names.ts';
import { isOriginalNoveltySource, noveltyDeliverySourceKeys } from './novelty-source.ts';
import { acquirePathLock, PathLockBusy } from '../persistence/path-lock.ts';
import {
  missingRunIndexPath,
  openRunIndexData,
  publishRunIndexLink,
  requireRunIndexRoot,
  runIndexData,
  runIndexName,
  runIndexReadPath,
  runIndexRoot,
  UnsafeRunIndexPath,
} from '../persistence/run-index-file.ts';
import { readArtifactJson } from './artifacts.ts';
import { blindCheckUnavailable, disputedForAnswer } from './verification-fidelity.ts';
import { LaunchServiceError, type LaunchResponse, type LaunchService } from './service.ts';
import { TransportError } from '../http.ts';
import {
  PublicationHandoffError,
  publicationOrder,
  publicationRecordSchema,
  retainPublication,
  retainedPublications,
  type PublicationRecord,
} from './publish/record.ts';

export function checksRecordImprovement({ problem, claim }: Pick<NoveltyCheck['input'], 'problem' | 'claim'>) {
  return Boolean(
    problem.standingRecord &&
      claim.standingRecordResult &&
      claim.outcome === 'standard_met' &&
      claim.scope.coverage === 'full'
  );
}

/**
 * N2b (go-v2.29): a check's one public answer, from the contract (`noveltyHeadline`): derived from the cited sources,
 * never from a verdict label. The target's own source is never a record of earlier work, so it is left out here.
 */
export function checkNoveltyHeadline(check: Pick<NoveltyCheck, 'input' | 'providers'>): NoveltyHeadline {
  const originals = noveltyDeliverySourceKeys(check.input.problem);
  const independent = (url: string) => !isOriginalNoveltySource(url, originals);
  // The contract's `admit` applies to sources only: a Lean lead at the target's own source is dropped here too, so it
  // never reads as a proof that "may cover this result". Whether the headline is found depends on sources alone.
  return contractNoveltyHeadline(
    check.providers.map(({ delivery }) => ({
      provider: providerName(delivery.provider),
      output: delivery.output && {
        ...delivery.output,
        lean: delivery.output.lean.filter(({ url }) => independent(url)),
      },
    })),
    independent
  );
}
/**
 * N2b: whether the server refuses to publish this check (its requireEligiblePublication): a prior_found label, or a
 * found headline over the reports as stored, which does not leave out the target's own source. The client's displayed
 * headline leaves that source out, so both are checked.
 */
export function noveltyBlocksPublication(check: Pick<NoveltyCheck, 'verdict' | 'input' | 'providers'>): boolean {
  return (
    check.verdict === 'prior_found' ||
    checkNoveltyHeadline(check).found ||
    contractNoveltyHeadline(
      check.providers.map(({ delivery }) => ({ provider: delivery.provider, output: delivery.output }))
    ).found
  );
}
/** The headline as one line: its words without the colon that introduces the found sources. */
export const noveltyHeadlineTitle = (headline: NoveltyHeadline) => headline.text.replace(/:$/, '');

const indexCheck = noveltyCheckSchema.safeExtend({
  headline: z.string(),
  lean: z.array(leanFoundSchema),
});
const verificationIndexCheck = verificationCheckSchema.safeExtend({
  leanPath: z.string().refine(path.isAbsolute).nullable(),
});
const entrySchema = noveltyAttemptSchema
  .extend({
    version: z.literal(1),
    participantId: idSchema,
    resultsPath: z.string().refine(path.isAbsolute).nullable(),
    noveltyCheck: z.array(indexCheck),
    verified: z.array(verificationIndexCheck).nullable(),
    published: z.array(publicationRecordSchema).optional(),
    // #156: the service names an attempt's target by its catalog number now (`problem.target`); `formerTargets` are the
    // numbers it had before in this index (the 2026-12-09 renumbering). `numberedAt`: when that number was read from the
    // service; `unlistedAt`: when the service said the target is no longer public, so its number may be another's now.
    // A row kept from before the renumbering has neither until its target is read once.
    formerTargets: z
      .array(z.string().regex(/^CH-[1-9][0-9]*$/u))
      .max(16)
      .optional(),
    numberedAt: z.iso.datetime().optional(),
    unlistedAt: z.iso.datetime().optional(),
  })
  .refine(
    (entry) =>
      (entry.eligibleResultId === null ||
        entry.solves.some(
          (solve) => solve.resultRevisionId === entry.eligibleResultId && eligibleNoveltySolve(solve)
        )) &&
      entry.noveltyCheck.every(
        (check) => check.attemptId === entry.attemptId && check.targetId === entry.problem.targetId
      ) &&
      new Set(entry.noveltyCheck.map((check) => check.id)).size === entry.noveltyCheck.length &&
      (!entry.verified ||
        entry.verified.every(
          (check, at) =>
            check.attemptId === entry.attemptId &&
            check.targetId === entry.problem.targetId &&
            check.targetVersionId === entry.problem.targetVersionId &&
            check.contributorId === entry.participantId &&
            check.leanPath === (entry.resultsPath ? path.join(entry.resultsPath, 'lean') : null) &&
            (!at || byDate(entry.verified![at - 1]!, check) < 0)
        )) &&
      new Set(entry.verified?.map((check) => check.id)).size === (entry.verified?.length ?? 0) &&
      new Set(entry.published?.map((record) => record.githubRepositoryId)).size === (entry.published?.length ?? 0) &&
      (!entry.published ||
        entry.published.every((record, at) => at === 0 || publicationOrder(entry.published![at - 1]!, record) < 0))
  );
export type NoveltyIndexEntry = z.infer<typeof entrySchema>;

export { attemptsForTarget, targetSelectorLine } from './verification-selector.ts';

/** #156: `entry` as the service names its target now (`number`), keeping the number it had as a former one. */
function renumbered(
  entry: NoveltyIndexEntry,
  number: string,
  at: string,
  former?: readonly string[]
): NoveltyIndexEntry {
  const formerTargets = [
    // Oldest first: the numbers the row kept, then the one it had until now.
    ...new Set([...(entry.formerTargets ?? []), ...(former ?? []), entry.problem.target]),
  ]
    .filter((value) => value !== number)
    .slice(-16);
  const { formerTargets: _kept, numberedAt, unlistedAt: _unlisted, ...rest } = entry;
  const moved = entry.problem.target !== number || !!former?.some((value) => value !== number);
  return {
    ...rest,
    problem: { ...entry.problem, target: number },
    ...(formerTargets.length ? { formerTargets } : {}),
    // A row whose number is unchanged keeps the time it was first read, so a rebuild writes the same bytes.
    numberedAt: !moved && numberedAt ? numberedAt : at,
  };
}

function checkEntry(check: NoveltyCheck): NoveltyIndexEntry['noveltyCheck'][number] {
  // Preserve every lane's report. The combined Lean list also includes direct discoveries
  // the providers did not repeat or could not assess.
  const leads = [...check.input.lean, ...check.providers.flatMap(({ delivery }) => delivery.output?.lean ?? [])];
  const lean = [...new Map(leads.map((lead) => [canonicalTransportJson(lead), lead])).values()];
  return { ...check, headline: noveltyHeadlineTitle(checkNoveltyHeadline(check)), lean };
}

const byDate = (a: { checkedAt: string; id: string }, b: { checkedAt: string; id: string }) =>
  Date.parse(a.checkedAt) - Date.parse(b.checkedAt) || a.id.localeCompare(b.id);

/** Historical native checks lack the exact axiom list necessary for publication. */
export function needsNativeVerificationInventory(checker: VerificationCheck['checker']) {
  return checker?.usesNativeDecide === true && checker.nativeDecideAxioms === undefined;
}

/**
 * go-v2.42/go-v2.43 (VF, VF2): a published passing check whose approval predates the fidelity review and the blind
 * back-translation. Its statement can be re-reviewed and its proof kept (see verification-rereview.ts). An unpublished
 * pass is published first: a re-reviewed check has no local approval to publish from.
 */
export function needsFidelityRereview(
  check: Pick<
    VerificationCheck,
    'id' | 'status' | 'statement' | 'review' | 'manifest' | 'checker' | 'proofExecutions' | 'backTranslation'
  >,
  published: NoveltyIndexEntry['published']
): boolean {
  return (
    check.status === 'passed' &&
    !!check.manifest &&
    !!check.review &&
    check.proofExecutions.length > 0 &&
    !check.backTranslation &&
    verificationCheckApproves(check.statement, check.review, check.backTranslation) &&
    !!published?.some((record) => record.verifyCheckId === check.id) &&
    // A pass that still needs its native-decide inventory needs a new proof, not an inherited one.
    !needsNativeVerificationInventory(check.checker)
  );
}

/**
 * #179 (CH-5741, run 73): a labelled pass whose statement review approved it, labelled disputed only because the blind
 * judge (or the translation it reads) gave no verdict. Its frozen statement can be reviewed afresh as a go-v2.42
 * re-review: the proof stands if they confirm it, and the check keeps its record and label either way.
 */
export function needsJudgeRereview(
  check: Pick<
    VerificationCheck,
    | 'id'
    | 'status'
    | 'statement'
    | 'review'
    | 'manifest'
    | 'checker'
    | 'proofExecutions'
    | 'backTranslation'
    | 'fidelity'
  >
): boolean {
  return (
    check.status === 'passed' &&
    !!check.manifest &&
    !!check.review &&
    check.proofExecutions.length > 0 &&
    check.fidelity?.label === 'disputed' &&
    blindCheckUnavailable(check.statement, check.backTranslation) !== null &&
    verificationFidelityApproves(check.statement, check.review) &&
    !needsNativeVerificationInventory(check.checker)
  );
}

/**
 * A pass labelled disputed because its blind judge disagreed with the statement review that approved it, or
 * `different` when that judge's verdict alone made it so (a scoped review approves with `weaker`). It is re-reviewable only when that judge ran before it was told the claim's direction (`needsDirectionRereview`): a
 * dispute from a judge that knew the direction is a finding. A check that is itself a re-review is never offered
 * again, so the two reviews get one more try, not repeated ones.
 */
export function judgeDisagreed(
  check: Pick<
    VerificationCheck,
    | 'id'
    | 'status'
    | 'statement'
    | 'review'
    | 'manifest'
    | 'checker'
    | 'proofExecutions'
    | 'backTranslation'
    | 'fidelity'
    | 'rereviewedFrom'
  >
): boolean {
  const { statement, review, backTranslation } = check;
  const verdict = backTranslation?.judge?.verdict;
  return (
    check.status === 'passed' &&
    !check.rereviewedFrom &&
    !!check.manifest &&
    !!statement &&
    !!review &&
    check.proofExecutions.length > 0 &&
    (check.fidelity?.label === 'disputed' || check.fidelity?.label === 'different') &&
    backTranslation?.typeSha256 === statement.typeSha256 &&
    backTranslation.translation.statement !== null &&
    !!verdict &&
    verdict !== review.targetVerdict &&
    verificationFidelityApproves(statement, review) &&
    !needsNativeVerificationInventory(check.checker)
  );
}

/**
 * A pass labelled disputed only because its statement review said the answer to the problem does not follow
 * (`disputedForAnswer`). Re-reviewable as a `judgeDisagreed` pass is: only when that review ran before it was told the
 * claim's direction, since of a disproof it was then asked about the assertion it refutes; and never a re-review itself.
 */
export function reviewDisagreed(check: Parameters<typeof judgeDisagreed>[0]): boolean {
  return (
    check.status === 'passed' &&
    !check.rereviewedFrom &&
    !!check.manifest &&
    check.proofExecutions.length > 0 &&
    disputedForAnswer(check) &&
    !needsNativeVerificationInventory(check.checker)
  );
}

/**
 * A pass recorded as disputed whose own verdicts today's rule counts (go-v2.82, run 119: a statement that proves more than
 * the solve claimed). Its record keeps that label, so a fresh review is offered, once: never of a re-review.
 */
export function countedToday(check: Parameters<typeof judgeDisagreed>[0]): boolean {
  if (
    check.status !== 'passed' ||
    check.rereviewedFrom ||
    !check.manifest ||
    !check.statement ||
    !check.review ||
    !check.proofExecutions.length ||
    check.fidelity?.label !== 'disputed' ||
    needsNativeVerificationInventory(check.checker)
  )
    return false;
  const label = verificationFidelityLabel(check.statement, check.review, check.backTranslation, check.fidelity.unread);
  return label === 'matches' || label === 'stronger';
}

/** No check whose judge or review is known to have run without the claim's direction. */
export const noDirectionDisputes: ReadonlySet<string> = new Set();

/**
 * The disproof-judge fix: a `judgeDisagreed` pass whose judge, or a `reviewDisagreed` pass whose review, ran before it was
 * told the claim's direction, as `withoutDirection` lists them (read from each published phase file). Its frozen
 * statement is reviewed afresh as for `needsJudgeRereview`.
 */
export function needsDirectionRereview(
  check: Parameters<typeof judgeDisagreed>[0],
  withoutDirection: ReadonlySet<string>
) {
  return withoutDirection.has(check.id) && (judgeDisagreed(check) || reviewDisagreed(check));
}

/** Whether this very check's proof was published. */
export const checkPublished = (check: Pick<VerificationCheck, 'id'>, published: NoveltyIndexEntry['published']) =>
  !!published?.some((record) => record.verifyCheckId === check.id);

/**
 * A pass whose statement can be re-reviewed with its proof kept: approved before the fidelity review, its judge was
 * unavailable, its judge or review disagreed without the claim's direction, or today's rule counts its verdicts. A re-reviewed
 * check has no local approval to publish from, so a pass never published is one only for those last three, and only when a
 * person is asked (`asks`), who is told.
 */
export function statementRereviewable(
  check: Parameters<typeof needsFidelityRereview>[0] &
    Parameters<typeof needsJudgeRereview>[0] &
    Parameters<typeof judgeDisagreed>[0],
  published: NoveltyIndexEntry['published'],
  withoutDirection: ReadonlySet<string> = noDirectionDisputes,
  asks = false
) {
  return (
    needsFidelityRereview(check, published) ||
    ((asks || checkPublished(check, published)) &&
      (needsJudgeRereview(check) || needsDirectionRereview(check, withoutDirection))) ||
    // Never without asking, a published pass included: its label is a choice to leave as it is.
    (asks && countedToday(check))
  );
}

export function verificationCandidates(
  entries: readonly NoveltyIndexEntry[],
  exactRecheckId?: string,
  withoutDirection: ReadonlySet<string> = noDirectionDisputes,
  /** A person is asked before a re-review starts, so a pass that was never published is offered one too. */
  asks = false
) {
  return entries.flatMap((attempt) => {
    const resultRevisionId = attempt.eligibleResultId;
    if (
      !resultRevisionId ||
      !attempt.verified ||
      !attempt.solves.some((solve) => solve.resultRevisionId === resultRevisionId && eligibleVerificationSolve(solve))
    )
      return [];
    const lastCheck = attempt.verified.findLast((check) => check.resultRevisionId === resultRevisionId) ?? null;
    if (
      lastCheck?.status === 'passed' &&
      attempt.verified.at(-1)?.id === lastCheck.id &&
      lastCheck.id !== exactRecheckId &&
      !needsNativeVerificationInventory(lastCheck.checker) &&
      !statementRereviewable(lastCheck, attempt.published, withoutDirection, asks)
    )
      return [];
    const offered = !!lastCheck && (asks || checkPublished(lastCheck, attempt.published));
    const judgeRereview = offered && needsJudgeRereview(lastCheck);
    const directionRereview = offered && needsDirectionRereview(lastCheck, withoutDirection);
    return [
      {
        attempt,
        resultRevisionId,
        lastCheck,
        ...(judgeRereview && { judgeRereview }),
        ...(directionRereview && { directionRereview }),
        ...(asks && !!lastCheck && countedToday(lastCheck) && { labelRereview: true }),
      },
    ];
  });
}

export class NoveltyIndexError extends Error {
  readonly reason: 'unsafe' | 'corrupt' | 'busy';
  constructor(reason: NoveltyIndexError['reason']) {
    super(
      {
        unsafe: 'The run index or its lock path is not a private local file or directory.',
        corrupt: 'The run index cannot be read. Run sync to rebuild it from the server.',
        busy: 'Another command is updating the run index.',
      }[reason]
    );
    this.reason = reason;
  }
}

/** The run file is shared by commands in the same home, independently of their XDG configuration. */
export function noveltyIndexFile(env: Readonly<NodeJS.ProcessEnv>): string {
  const home = env.HOME && path.isAbsolute(env.HOME) ? env.HOME : homedir();
  return path.join(home, runIndexName);
}

type NoveltyReadService = Pick<LaunchService, 'call' | 'getContent'>;

/**
 * How the index reads the service: `attempts` at a time, and at most `perMinute` requests sent in any minute by this
 * process for one account. The service allows an account 600 research requests a minute, shared by all of its commands
 * on every machine; a tenth is left for the others. A request the service refuses is sent again only after the wait
 * it asks for (`LaunchService`), which this count does not add to.
 */
export const noveltyIndexReads = Object.freeze({ attempts: 4, perMinute: 540 });
export type NoveltyIndexReads = {
  attempts?: number;
  perMinute?: number;
  /** Milliseconds on a monotonic clock, and a wait (tests replace the clock). */
  now?: () => number;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
};

/** Each account's requests this process sent in the last minute, on the monotonic clock: every index shares them. */
const sentByAccount = new Map<string, number[]>();
/** At most `perMinute` requests in any 60 seconds: a request past that waits until the oldest leaves the minute. */
function pacedService(service: NoveltyReadService, reads: NoveltyIndexReads, account: string): NoveltyReadService {
  const perMinute = reads.perMinute ?? noveltyIndexReads.perMinute;
  const now = reads.now ?? (() => performance.now());
  const sleep = reads.sleep ?? ((milliseconds, signal) => delay(milliseconds, undefined, { signal }));
  // A test's own clock keeps its own count.
  let sent: number[] = [];
  if (!reads.now) {
    sent = sentByAccount.get(account) ?? [];
    sentByAccount.set(account, sent);
  }
  const take = async (signal: AbortSignal) => {
    for (;;) {
      signal.throwIfAborted();
      const at = now();
      while (sent.length && sent[0]! <= at - 60_000) sent.shift();
      if (sent.length < perMinute) {
        sent.push(at);
        return;
      }
      await sleep(sent[0]! + 60_000 - at, signal);
    }
  };
  return {
    call: (async (...args: Parameters<LaunchService['call']>) => {
      await take(args[4]);
      return service.call(...args);
    }) as LaunchService['call'],
    async getContent(request, receipt, signal) {
      await take(signal);
      return service.getContent(request, receipt, signal);
    },
  };
}

/**
 * `work` for each item, `width` at a time, its results in the items' order. The first failure stops the others (their
 * signal aborts) and is thrown once every one has stopped, so nothing is still reading when the caller goes on.
 */
async function inOrder<T, R>(
  items: readonly T[],
  width: number,
  signal: AbortSignal,
  work: (item: T, signal: AbortSignal) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  const stop = new AbortController();
  const abort = () => stop.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  let next = 0;
  let failure: { error: unknown } | null = null;
  const lane = async () => {
    while (!failure && next < items.length) {
      const at = next++;
      try {
        results[at] = await work(items[at]!, stop.signal);
      } catch (error) {
        if (!failure) {
          failure = { error };
          stop.abort(error);
        }
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(width, items.length)) }, lane));
  } finally {
    signal.removeEventListener('abort', abort);
  }
  if (failure) throw (failure as { error: unknown }).error;
  return results;
}

/** The account's attempt list, a page of references at a time, in the service's order. */
async function* noveltyAttemptPages(service: NoveltyReadService, receipt: string, signal: AbortSignal) {
  let after: string | null = null;
  do {
    const page: LaunchResponse<'listNoveltyAttempts'> = await service.call(
      'listNoveltyAttempts',
      {},
      undefined,
      receipt,
      signal,
      after ? { after } : {}
    );
    if (after && page.next && page.next <= after)
      throw new LaunchServiceError('INVALID_RESPONSE', null, 'listNoveltyAttempts');
    after = page.next;
    yield page.attempts;
  } while (after !== null);
}

/** Authoritative account attempts without writing or requiring a local run index. */
export async function* readNoveltyAttempts(service: NoveltyReadService, receipt: string, signal: AbortSignal) {
  const seen = new Set<string>();
  for await (const refs of noveltyAttemptPages(service, receipt, signal))
    for (const ref of refs) {
      const attempt = await readArtifactJson(service, receipt, ref, noveltyAttemptSchema, signal);
      if (seen.has(attempt.attemptId)) throw new LaunchServiceError('INVALID_RESPONSE', null, 'listNoveltyAttempts');
      seen.add(attempt.attemptId);
      yield attempt;
    }
}

/**
 * #179: runs a read of the service's records under a step that says what the command waits on (a large account's
 * attempt list was a silent half-minute). Only reads that reach the service are wrapped.
 */
export type ServiceReading = <T>(work: () => Promise<T>) => Promise<T>;
const unannounced: ServiceReading = (work) => work();

export class NoveltyIndex {
  readonly file: string;
  private readonly lockRoot: string;
  private readonly participantId: string;
  private readonly service: NoveltyReadService;
  private readonly receipt: string;
  private readonly claimedGuests: ReadonlySet<string>;
  private claimIndexPending: boolean;
  private readonly onClaimIndexReady: (() => Promise<void>) | undefined;
  /** Attempts read at a time. */
  private readonly width: number;
  /** #179 W8g: this command has read the service's attempt list into the index already (`refresh` reads it once). */
  private backfilled = false;
  constructor(
    env: Readonly<NodeJS.ProcessEnv>,
    participantId: string,
    service: NoveltyReadService,
    receipt: string,
    indexHome?: string,
    claimedGuests: readonly string[] = [],
    claimIndexPending = false,
    onClaimIndexReady?: () => Promise<void>,
    reads: NoveltyIndexReads = {}
  ) {
    if (indexHome !== undefined && !path.isAbsolute(indexHome)) throw new NoveltyIndexError('unsafe');
    this.file = noveltyIndexFile(indexHome === undefined ? env : { HOME: indexHome });
    this.lockRoot = runIndexRoot(this.file);
    this.participantId = participantId;
    // Every read this index makes stays inside the service's request budget, counted with the account's other indexes.
    this.service = pacedService(service, reads, participantId);
    this.width = reads.attempts ?? noveltyIndexReads.attempts;
    this.receipt = receipt;
    this.claimedGuests = new Set(claimedGuests);
    this.claimIndexPending = claimIndexPending;
    this.onClaimIndexReady = onClaimIndexReady;
  }

  private rebind(entries: NoveltyIndexEntry[]) {
    return entries.map((entry) => {
      if (!this.claimedGuests.has(entry.participantId)) return entry;
      // Guests cannot create post-solve verification or publication records.
      // Never rewrite a verification contributor or a publication receipt.
      if (entry.verified?.length || entry.published?.length) throw new NoveltyIndexError('corrupt');
      return { ...entry, participantId: this.participantId };
    });
  }
  /** Confirmed aliases are durable first. Fetch authoritative recipient history before
   * a newly rebound guest row can make a partial index look complete. */
  async rebindClaimed(paths: ReadonlyMap<string, string>, signal: AbortSignal) {
    if (this.claimIndexPending) await this.rebuild(paths, signal, undefined, false);
  }
  private async claimIndexReady() {
    if (!this.claimIndexPending) return;
    await this.onClaimIndexReady?.();
    this.claimIndexPending = false;
  }

  /** An empty shared file carries no participant identity. Backfill when this account has no rows. */
  async read(recoverDetached = false): Promise<NoveltyIndexEntry[] | null> {
    if (this.claimIndexPending) return null;
    const all = await this.readAll(recoverDetached);
    if (this.claimIndexPending) return null;
    const entries = all?.filter((entry) => entry.participantId === this.participantId);
    return entries?.length ? entries : null;
  }

  /** `read`, after the targets of rows kept from before the renumbering are named by their numbers now (#156). */
  async readNumbered(
    signal: AbortSignal,
    recoverDetached = false,
    reading: ServiceReading = unannounced
  ): Promise<NoveltyIndexEntry[] | null> {
    await this.numberTargets(signal, recoverDetached, reading);
    return this.read(recoverDetached);
  }

  /**
   * #156: a row written before the 2026-12-09 renumbering names its target by the number it had then; the service names
   * it by its number now. Each such target is read once by its id (`getTarget`), outside the index lock, and the rows
   * are renumbered under it. A target that is no longer public is marked so (`unlistedAt`); a target whose card cannot
   * be read is tried next time, and a service that cannot be reached ends the reads. `recoverDetached`: read the index
   * as the caller then does.
   */
  async numberTargets(
    signal: AbortSignal,
    recoverDetached = false,
    reading: ServiceReading = unannounced
  ): Promise<void> {
    if (this.claimIndexPending) return;
    const unread = (await this.readAll(recoverDetached).catch(() => null))?.filter(
      (entry) => entry.participantId === this.participantId && !entry.numberedAt && !entry.unlistedAt
    );
    // Rows a claimed guest index still holds wait for the authoritative backfill, which numbers them as it writes.
    if (!unread?.length || this.claimIndexPending) return;
    const numbers = new Map<string, string | null>();
    await reading(async () => {
      for (const targetId of new Set(unread.map((entry) => entry.problem.targetId))) {
        signal.throwIfAborted();
        try {
          const { target: ref } = await this.service.call(
            'getTarget',
            { targetRef: targetId },
            undefined,
            this.receipt,
            signal
          );
          const card = await readArtifactJson(this.service, this.receipt, ref, targetCardSchema, signal);
          if (card.targetId !== targetId) throw new LaunchServiceError('INVALID_RESPONSE', null, 'getTarget');
          numbers.set(targetId, 'CH-' + card.targetNo);
        } catch (error) {
          signal.throwIfAborted();
          // Only the catalog's own answer says the target is no longer public; a failed content read is tried again.
          if (error instanceof LaunchServiceError && error.code === 'NOT_FOUND' && error.operation === 'getTarget')
            numbers.set(targetId, null);
          // One target's unusable card or missing content leaves only that target unread; any other failure (the service
          // unreachable, refusing or busy) ends the reads.
          else if (
            error instanceof LaunchServiceError &&
            (error.code === 'INVALID_RESPONSE' || error.code === 'NOT_FOUND')
          )
            continue;
          else if (error instanceof LaunchServiceError || error instanceof TransportError) break;
          else throw error;
        }
      }
    });
    if (!numbers.size) return;
    const at = new Date().toISOString();
    // Numbering only names targets: an index another command holds is numbered next time rather than failing this one.
    await this.locked(signal, async () => {
      const all = await this.readAll(recoverDetached);
      if (!all || this.claimIndexPending) return;
      let changed = false;
      const next = all.map((entry) => {
        if (
          entry.participantId !== this.participantId ||
          entry.numberedAt ||
          entry.unlistedAt ||
          !numbers.has(entry.problem.targetId)
        )
          return entry;
        changed = true;
        const number = numbers.get(entry.problem.targetId);
        return number ? renumbered(entry, number, at) : { ...entry, unlistedAt: at };
      });
      if (changed) await this.write(next, signal);
    }).catch((error: unknown) => {
      if (!(error instanceof NoveltyIndexError && error.reason === 'busy')) throw error;
    });
  }

  /** Backfill older rows once under the same lock used by sync and result writes. */
  async readForVerification(
    paths: ReadonlyMap<string, string>,
    signal: AbortSignal,
    reading: ServiceReading = unannounced
  ): Promise<NoveltyIndexEntry[]> {
    await this.numberTargets(signal, true, reading);
    return this.locked(signal, async () => {
      const previous = (await this.readAll(true)) ?? [];
      const current = previous.filter((entry) => entry.participantId === this.participantId);
      if (!this.claimIndexPending && current.length && current.every((entry) => entry.verified !== null))
        return current;
      const entries = await reading(() => this.backfill(previous, paths, signal));
      this.backfilled = true;
      await this.write([...previous.filter((entry) => entry.participantId !== this.participantId), ...entries], signal);
      await this.claimIndexReady();
      return entries;
    });
  }

  /**
   * `explicit`: the participant asked for this rebuild (`sync`), which may replace a damaged shared index. An
   * automatic attachment backfill is not authorization to discard one, which may hold another account's only
   * receipt.
   */
  async rebuild(
    paths: ReadonlyMap<string, string>,
    signal: AbortSignal,
    reportPublicationProblems?: (count: number) => void,
    explicit = true,
    /** #156: taking in adopted attempts never replaces a damaged index, which only an explicit `sync` repairs. */
    preserveDamaged = false,
    /** #179 W8g: `refresh`'s read, which confirms no target's number by itself (`backfill`). */
    automatic = false
  ): Promise<NoveltyIndexEntry[]> {
    return this.locked(signal, async () => {
      const previous = await this.readAll(true).catch((error) => {
        if (
          error instanceof NoveltyIndexError &&
          error.reason === 'corrupt' &&
          !preserveDamaged &&
          (explicit || (!this.claimIndexPending && !this.claimedGuests.size))
        )
          return null;
        throw error;
      });
      const entries = await this.backfill(previous ?? [], paths, signal, reportPublicationProblems, automatic);
      this.backfilled = true;
      const other = previous?.filter((entry) => entry.participantId !== this.participantId) ?? [];
      await this.write([...other, ...entries], signal);
      await this.claimIndexReady();
      return entries;
    });
  }

  /**
   * #179 W8g: the service's attempt list, read into the index once as `sync` reads it, for a selector that names none
   * of the attempts indexed here (one made on another machine, say). It is an automatic read: a damaged index is kept
   * for an explicit `sync` to replace.
   */
  async refresh(
    paths: ReadonlyMap<string, string>,
    signal: AbortSignal,
    reading: ServiceReading = unannounced
  ): Promise<NoveltyIndexEntry[]> {
    // The rows it took in are numbered as `readNumbered` numbers any row not read yet: a target no longer public keeps
    // its number, which may be another target's now, so its attempts are named only by their IDs. The list and the
    // target reads that number its new rows are one announced read.
    // A backfill this command made already read the same list.
    if (this.backfilled) return (await this.readNumbered(signal, true, reading)) ?? [];
    return reading(async () => {
      const rebuilt = await this.rebuild(paths, signal, undefined, false, true, true);
      return (await this.readNumbered(signal, true)) ?? rebuilt ?? [];
    });
  }

  /**
   * The attempts on one CH number the service lists as this account's (`verify CH-N`, `novelty CH-N`), each read by its
   * ID into an index that already holds the account's attempts: one made on another machine costs the reads of that
   * attempt, not of the whole account. The listing gave the target that number now, so the rows are numbered.
   * Null where this cannot stand in for `refresh`, which reads every row again: the index holds none of the account's
   * rows, rows an older client wrote that a full read completes, or a claimed guest's; an attempt the service now puts
   * on another number; a row of this index on the same target under another number or no longer listed (it was read
   * before the target changed, so only a full read brings it up to date); a row on another target that still holds
   * this number; or a publication receipt that cannot be read.
   */
  async addTargetAttempts(
    target: string,
    attemptIds: readonly string[],
    paths: ReadonlyMap<string, string>,
    signal: AbortSignal
  ): Promise<NoveltyIndexEntry[] | null> {
    return this.locked(signal, async () => {
      const previous = (await this.readAll(true)) ?? [];
      const own = previous.filter((entry) => entry.participantId === this.participantId);
      if (this.claimIndexPending || !own.length || own.some((entry) => entry.verified === null)) return null;
      const missing = [...new Set(attemptIds)].filter((id) => !own.some((entry) => entry.attemptId === id));
      if (previous.some((entry) => missing.includes(entry.attemptId))) throw new NoveltyIndexError('corrupt');
      if (!missing.length) return own;
      const read = await inOrder(missing, this.width, signal, async (attemptId, lane) => {
        const { attempt: ref } = await this.service.call(
          'readNoveltyAttempt',
          { attemptId },
          undefined,
          this.receipt,
          lane
        );
        const attempt = await readArtifactJson(this.service, this.receipt, ref, noveltyAttemptSchema, lane);
        if (attempt.attemptId !== attemptId)
          throw new LaunchServiceError('INVALID_RESPONSE', null, 'readNoveltyAttempt');
        return attempt.problem.target === target ? this.withChecks(attempt, paths.get(attemptId) ?? null, lane) : null;
      });
      const added = read.filter((entry): entry is NoveltyIndexEntry => entry !== null);
      const targets = new Set(added.map((entry) => entry.problem.targetId));
      if (
        added.length !== read.length ||
        targets.size !== 1 ||
        own.some((entry) =>
          targets.has(entry.problem.targetId)
            ? entry.unlistedAt || entry.problem.target !== target
            : !entry.unlistedAt && entry.problem.target === target
        )
      )
        return null;
      const { receipts, unreadable } = await retainedPublications(this.lockRoot, this.participantId, signal);
      if (unreadable.size) return null;
      for (const entry of added) {
        const history = receipts.get(entry.attemptId);
        if (history?.length) entry.published = [...history].sort(publicationOrder);
      }
      await this.write([...previous, ...added], signal);
      return [...own, ...added];
    });
  }

  /** Resolve compact publication IDs against all retained identities, not only current rows. */
  async publicationAttemptIds(signal: AbortSignal) {
    return this.locked(signal, async () => {
      const entries = await this.readAll(true);
      if (!entries)
        throw new PublicationHandoffError(
          'The run index is missing. Use a full attempt ID or restore the index before resolving a prefix.'
        );
      const own = entries.filter((entry) => entry.participantId === this.participantId);
      if (!own.length)
        throw new PublicationHandoffError(
          'The run index has no rows for this account. Use a full attempt ID or restore the index before resolving a prefix.'
        );
      const { receipts, unreadable } = await retainedPublications(this.lockRoot, this.participantId, signal);
      if (unreadable.has(null))
        throw new PublicationHandoffError(
          'A saved publication receipt has an unknown attempt ID. Reconcile the private receipt before opening a draft.'
        );
      return [
        ...new Set([
          ...own.map((entry) => entry.attemptId),
          ...receipts.keys(),
          ...[...unreadable].filter((id): id is string => id !== null),
        ]),
      ];
    });
  }

  async readPublicationHandoff(
    attemptId: string | null,
    signal: AbortSignal,
    journals: readonly PublicationRecord[] = [],
    repositoryId?: number
  ) {
    return this.locked(signal, async () => {
      const entries = await this.readAll(true).catch((error) => {
        if (!(error instanceof NoveltyIndexError) || error.reason !== 'corrupt') throw error;
        // A sidecar can prove a specific push. It cannot order that push against older
        // clients' index-only entries whose repository IDs are now unreadable.
        if (repositoryId === undefined)
          throw new PublicationHandoffError(
            'The latest publication cannot be determined from the damaged run index. Restore a readable copy of the index before opening the latest draft.'
          );
        return null;
      });
      const { receipts, unreadable } = await retainedPublications(
        this.lockRoot,
        this.participantId,
        signal,
        attemptId === null ? repositoryId : undefined
      );
      let owner = attemptId;
      if (attemptId === null) {
        if (repositoryId === undefined)
          throw new PublicationHandoffError('A repository identity is required to reconcile an orphaned receipt.');
        const owners = new Set<string>();
        for (const row of entries ?? [])
          if (
            row.participantId === this.participantId &&
            row.published?.some((p) => p.githubRepositoryId === repositoryId)
          )
            owners.add(row.attemptId);
        for (const [id, rows] of receipts) if (rows.some((p) => p.githubRepositoryId === repositoryId)) owners.add(id);
        if (owners.size > 1 || unreadable.size)
          throw new PublicationHandoffError(
            'Reconcile the account receipts for this repository before opening the draft.'
          );
        owner = [...owners][0] ?? null;
      }
      const entry = entries?.find((row) => row.participantId === this.participantId && row.attemptId === owner);
      if (unreadable.has(null) || unreadable.has(owner))
        throw new PublicationHandoffError(
          'A saved publication receipt is unreadable. Reconcile the private receipt before opening the draft.'
        );
      // Older clients could keep history only in the index. A confirmed push can also
      // have a durable receipt before its index write finishes.
      const saved = new Map(entry?.published?.map((publication) => [publication.githubRepositoryId, publication]));
      for (const publication of [...(owner ? (receipts.get(owner) ?? []) : []), ...journals]) {
        const indexed = saved.get(publication.githubRepositoryId);
        if (indexed && JSON.stringify(indexed) !== JSON.stringify(publication))
          throw new PublicationHandoffError(
            'The saved publication and its local index disagree. Run coldharvest sync to restore the index.'
          );
        saved.set(publication.githubRepositoryId, publication);
      }
      return {
        entry,
        publication:
          repositoryId === undefined ? [...saved.values()].sort(publicationOrder).at(-1) : saved.get(repositoryId),
      };
    });
  }

  async unreadablePublicationReceipts(signal: AbortSignal) {
    return this.locked(
      signal,
      async () => (await retainedPublications(this.lockRoot, this.participantId, signal)).unreadable
    );
  }

  private async backfill(
    previous: NoveltyIndexEntry[],
    paths: ReadonlyMap<string, string>,
    signal: AbortSignal,
    reportPublicationProblems?: (count: number) => void,
    /**
     * #179 W8g: a read no one asked for (`refresh`). A row no longer public stays so, and a row whose number this
     * index has not confirmed (a new one among them) is left for `numberTargets`: the attempt names its target by the
     * number the target holds, which a target no longer public keeps after another takes it.
     */
    automatic = false
  ): Promise<NoveltyIndexEntry[]> {
    const previousEntries = new Map(
      previous.filter((entry) => entry.participantId === this.participantId).map((entry) => [entry.attemptId, entry])
    );
    const { receipts, unreadable } = await retainedPublications(this.lockRoot, this.participantId, signal);
    if (unreadable.size) reportPublicationProblems?.(unreadable.size);
    const attempts: NoveltyIndexEntry[] = [];
    const seen = new Set<string>();
    // A page of attempts is read `width` at a time; the rows keep the service's order.
    const pages = noveltyAttemptPages(this.service, this.receipt, signal);
    for await (const refs of pages)
      for (const { attempt, old, checked } of await inOrder(refs, this.width, signal, async (ref, lane) => {
        const attempt = await readArtifactJson(this.service, this.receipt, ref, noveltyAttemptSchema, lane);
        const old = previousEntries.get(attempt.attemptId);
        const resultsPath = paths.get(attempt.attemptId) ?? old?.resultsPath ?? null;
        return { attempt, old, checked: await this.withChecks(attempt, resultsPath, lane, old) };
      })) {
        if (seen.has(attempt.attemptId)) throw new LaunchServiceError('INVALID_RESPONSE', null, 'listNoveltyAttempts');
        seen.add(attempt.attemptId);
        const { numberedAt: _unconfirmed, ...unnumbered } = checked;
        const entry: NoveltyIndexEntry = !automatic
          ? checked
          : old?.unlistedAt
            ? { ...unnumbered, unlistedAt: old.unlistedAt }
            : // A number confirmed before is kept only while the service gives the target the same one.
              old?.numberedAt && old.problem.target === checked.problem.target
              ? checked
              : unnumbered;
        const history = receipts.get(attempt.attemptId);
        if (history?.length) {
          const records = new Map(entry.published?.map((record) => [record.githubRepositoryId, record]));
          for (const record of history) records.set(record.githubRepositoryId, record);
          entry.published = [...records.values()].sort(publicationOrder);
        }
        attempts.push(entry);
        previousEntries.delete(attempt.attemptId);
      }
    // A hidden or unavailable server attempt no longer offers a candidate. Its
    // private GitHub receipts still belong in the participant's local history.
    for (const old of previousEntries.values())
      if (old.published?.length) attempts.push({ ...old, eligibleResultId: null });
    return attempts;
  }

  /** Refresh the projection and complete server history before replacing a single terminal attempt. */
  async upsert(
    attemptId: string,
    resultsPath: string | null,
    signal: AbortSignal,
    localPaths?: () => Promise<ReadonlyMap<string, string>>
  ): Promise<NoveltyIndexEntry> {
    return this.locked(signal, async () => {
      const { attempt: ref } = await this.service.call(
        'readNoveltyAttempt',
        { attemptId },
        undefined,
        this.receipt,
        signal
      );
      const attempt = await readArtifactJson(this.service, this.receipt, ref, noveltyAttemptSchema, signal);
      if (attempt.attemptId !== attemptId) throw new LaunchServiceError('INVALID_RESPONSE', null, 'readNoveltyAttempt');
      const previous = (await this.readAll(true)) ?? [];
      // If this creates the participant's index, retrieve their earlier attempts
      // before a later command can mistake the new file for a completed backfill.
      const entries =
        !this.claimIndexPending && previous.some((row) => row.participantId === this.participantId)
          ? previous
          : [
              ...previous.filter((row) => row.participantId !== this.participantId),
              ...(await this.backfill(previous, (await localPaths?.()) ?? new Map(), signal)),
            ];
      const old = entries.find((entry) => entry.attemptId === attemptId);
      if (old && old.participantId !== this.participantId) throw new NoveltyIndexError('corrupt');
      const entry = await this.withChecks(attempt, resultsPath ?? old?.resultsPath ?? null, signal, old);
      // #156: the service names the target by its number now, so every row on the same target follows it.
      const at = new Date().toISOString();
      const others = entries
        .filter((row) => row.attemptId !== attemptId)
        .map((row) =>
          row.participantId === this.participantId && row.problem.targetId === entry.problem.targetId
            ? renumbered(row, entry.problem.target, at)
            : row
        );
      await this.write([...others, entry], signal);
      await this.claimIndexReady();
      return entry;
    });
  }

  async recordPublication(
    attemptId: string,
    value: PublicationRecord,
    signal: AbortSignal,
    mode: 'ordinary' | 'recovery' = 'ordinary'
  ): Promise<void> {
    const publication = publicationRecordSchema.parse(value);
    await this.locked(signal, async () => {
      const entries =
        (await this.readAll(true).catch((error: unknown) => {
          if (mode === 'recovery' && error instanceof NoveltyIndexError && error.reason === 'corrupt') return null;
          throw error;
        })) ?? [];
      const entry = entries.find((row) => row.attemptId === attemptId);
      if ((entry && entry.participantId !== this.participantId) || (!entry && mode === 'ordinary'))
        throw new Error('The publication attempt is missing from the local account index.');
      const earlier = entry?.published ?? [];
      const same = earlier.find(({ githubRepositoryId }) => githubRepositoryId === publication.githubRepositoryId);
      if (same) {
        if (JSON.stringify(same) !== JSON.stringify(publication))
          throw new Error('The published repository has a different local receipt.');
      }
      await retainPublication(this.lockRoot, this.participantId, attemptId, publication);
      // A confirmed push owns an independent private receipt even when its index projection is unavailable. An
      // index that still holds a claimed guest's own rows is left as it is until the authoritative rebuild:
      // writing rebound rows here would hide that the attachment backfill has not run.
      if (same || !entry || this.claimIndexPending) return;
      entry.published = [...earlier, publication].sort(publicationOrder);
      await this.write(entries, signal);
    });
  }

  private async withChecks(
    attempt: NoveltyAttempt,
    resultsPath: string | null,
    signal: AbortSignal,
    retained?: NoveltyIndexEntry
  ) {
    const checks = new Map<string, NoveltyCheck>();
    // #179: a check this index already holds, as the service's list still summarizes it, is not read again (two
    // requests each, most of a rebuild's): a settled check does not change. Its headline is derived anew.
    const cached = new Map(
      (retained?.noveltyCheck ?? []).map(({ headline: _headline, lean: _lean, ...check }) => [check.id, check])
    );
    let after: string | null = null;
    do {
      const page: LaunchResponse<'listAttemptNoveltyChecks'> = await this.service.call(
        'listAttemptNoveltyChecks',
        { attemptId: attempt.attemptId },
        undefined,
        this.receipt,
        signal,
        after ? { after } : {}
      );
      if (after && page.next && page.next <= after)
        throw new LaunchServiceError('INVALID_RESPONSE', null, 'listAttemptNoveltyChecks');
      after = page.next;
      for (const summary of page.checks) {
        const kept = cached.get(summary.id);
        const reused =
          kept && kept.checkedAt === summary.checkedAt && kept.verdict === summary.verdict
            ? await noveltyCheckSchema.safeParseAsync(kept)
            : null;
        const check = reused?.success
          ? reused.data
          : await readArtifactJson(
              this.service,
              this.receipt,
              (await this.service.call('readNoveltyCheck', { checkId: summary.id }, undefined, this.receipt, signal))
                .check,
              noveltyCheckSchema,
              signal
            );
        if (
          check.id !== summary.id ||
          check.checkedAt !== summary.checkedAt ||
          check.verdict !== summary.verdict ||
          check.attemptId !== attempt.attemptId ||
          check.targetId !== attempt.problem.targetId ||
          checks.has(check.id)
        )
          throw new LaunchServiceError('INVALID_RESPONSE', null, 'readNoveltyCheck');
        checks.set(check.id, check);
      }
    } while (after !== null);
    return entrySchema
      .parseAsync({
        ...attempt,
        version: 1,
        participantId: this.participantId,
        resultsPath,
        noveltyCheck: [...checks.values()].sort(byDate).map(checkEntry),
        verified: await this.verificationHistory(attempt, resultsPath, signal, retained?.verified),
        ...(retained?.published ? { published: retained.published } : {}),
        // #156: the service named the target by its number now; a number the retained row had before still selects it.
        ...(retained?.formerTargets ? { formerTargets: retained.formerTargets } : {}),
        ...(retained?.numberedAt ? { numberedAt: retained.numberedAt } : {}),
      })
      .then((entry) =>
        renumbered(entry, attempt.problem.target, new Date().toISOString(), retained && [retained.problem.target])
      );
  }

  private async verificationHistory(
    attempt: NoveltyAttempt,
    resultsPath: string | null,
    signal: AbortSignal,
    retained?: NoveltyIndexEntry['verified']
  ) {
    const cached = new Map(retained?.map(({ leanPath: _path, ...check }) => [check.id, check]));
    const checks: VerificationCheck[] = [];
    const ids = new Set<string>();
    let after: string | null = null;
    do {
      const page: LaunchResponse<'listAttemptVerificationChecks'> = await this.service.call(
        'listAttemptVerificationChecks',
        { attemptId: attempt.attemptId },
        undefined,
        this.receipt,
        signal,
        after ? { after } : {}
      );
      if (page.next !== null && (page.next !== page.checks.at(-1)?.id || page.next === after))
        throw new LaunchServiceError('INVALID_RESPONSE', null, 'listAttemptVerificationChecks');
      for (const summary of page.checks) {
        const previous = checks.at(-1);
        if (ids.has(summary.id) || (previous && byDate(previous, summary) >= 0))
          throw new LaunchServiceError('INVALID_RESPONSE', null, 'listAttemptVerificationChecks');
        ids.add(summary.id);
        let check = cached.get(summary.id);
        if (!check) {
          const { check: ref } = await this.service.call(
            'readVerificationCheck',
            { checkId: summary.id },
            undefined,
            this.receipt,
            signal
          );
          const decoded = await readArtifactJson(this.service, this.receipt, ref, z.unknown(), signal);
          const parsed = await verificationCheckSchema.safeParseAsync(decoded);
          if (!parsed.success) throw new LaunchServiceError('INVALID_RESPONSE', null, 'readVerificationCheck');
          check = parsed.data;
        }
        if (
          check.id !== summary.id ||
          check.checkedAt !== summary.checkedAt ||
          check.status !== summary.status ||
          check.resultRevisionId !== summary.resultRevisionId ||
          check.attemptId !== attempt.attemptId ||
          check.targetId !== attempt.problem.targetId ||
          check.targetVersionId !== attempt.problem.targetVersionId
        )
          throw new LaunchServiceError('INVALID_RESPONSE', null, 'readVerificationCheck');
        checks.push(check);
      }
      after = page.next;
    } while (after !== null);
    // HW-C2 (go-v2.40): another participant may verify this attempt; the run index, its candidates, statement reuse and
    // publication keep this participant's own checks (another's Lean is credited on the run page).
    return checks
      .filter((check) => check.contributorId === this.participantId)
      .map((check) => ({ ...check, leanPath: resultsPath ? path.join(resultsPath, 'lean') : null }));
  }

  private async readAll(recoverDetached = false): Promise<NoveltyIndexEntry[] | null> {
    try {
      const current = await runIndexReadPath(this.file, recoverDetached);
      if (!current) return null;
      const file = await openRunIndexData(current).catch(async (error) => {
        // A legacy plain file can become the protected link after reading its directory entry.
        if (current !== this.file || (error as NodeJS.ErrnoException).code !== 'ELOOP') throw error;
        const next = await runIndexReadPath(this.file, recoverDetached);
        if (!next || next === current) throw error;
        return openRunIndexData(next);
      });
      try {
        const raw = new TextDecoder('utf-8', { fatal: true }).decode(await file.readFile());
        const lines = raw.split('\n');
        if (lines.at(-1) === '') lines.pop();
        const entries = [];
        for (const line of lines) entries.push(await entrySchema.parseAsync(JSON.parse(line)));
        if (new Set(entries.map((entry) => entry.attemptId)).size !== entries.length)
          throw new NoveltyIndexError('corrupt');
        // A restored or alternate index may still hold the original guest
        // rows even if a different copy was already rebuilt.
        if (entries.some((entry) => this.claimedGuests.has(entry.participantId))) this.claimIndexPending = true;
        return this.rebind(entries);
      } finally {
        await file.close();
      }
    } catch (error) {
      if (missingRunIndexPath(error)) return null;
      if (error instanceof UnsafeRunIndexPath || (error as NodeJS.ErrnoException).code === 'ELOOP')
        throw new NoveltyIndexError('unsafe');
      if (error instanceof SyntaxError || error instanceof TypeError || error instanceof z.ZodError)
        throw new NoveltyIndexError('corrupt');
      throw error;
    }
  }

  private async write(entries: NoveltyIndexEntry[], signal: AbortSignal) {
    // Publish within the stable private directory so running sandboxes cannot see replacements.
    const temporary = path.join(this.lockRoot, `${randomUUID()}.tmp`);
    const ids = new Set<string>();
    const staged = await fs.open(temporary, 'wx', 0o600);
    try {
      try {
        for (const entry of entries) {
          signal.throwIfAborted();
          if (ids.has(entry.attemptId)) throw new NoveltyIndexError('corrupt');
          ids.add(entry.attemptId);
          // go-v2.56's `leanDiscipline` is a display hint read fresh with each attempt; it is not kept here, so a
          // go-v2.55 client sharing this file (its strict schema refuses the key) can still read every row.
          const { leanDiscipline: _hint, ...kept } = entry;
          await staged.writeFile(`${JSON.stringify(await entrySchema.parseAsync(kept))}\n`);
        }
        await staged.sync();
      } finally {
        await staged.close();
      }
      signal.throwIfAborted();
      await fs.rename(temporary, runIndexData(this.file));
      await syncDirectory(this.lockRoot);
      await publishRunIndexLink(this.file);
    } finally {
      await fs.unlink(temporary).catch((error) => {
        if (!missingRunIndexPath(error)) throw error;
      });
    }
  }

  private async locked<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const lockRoot = this.lockRoot;
    try {
      await requireRunIndexRoot(this.file, true);
    } catch (error) {
      if (error instanceof UnsafeRunIndexPath) throw new NoveltyIndexError('unsafe');
      throw error;
    }
    const until = performance.now() + 2000;
    for (;;) {
      signal.throwIfAborted();
      let release: () => Promise<void>;
      try {
        release = await acquirePathLock(lockRoot, this.file);
      } catch (error) {
        if (!(error instanceof PathLockBusy)) throw error;
        if (performance.now() >= until) throw new NoveltyIndexError('busy');
        await delay(25, undefined, { signal });
        continue;
      }
      try {
        return await operation();
      } finally {
        await release();
      }
    }
  }
}
