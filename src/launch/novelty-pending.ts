import { completedSubmission } from './submit.ts';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalTransportJson,
  idSchema,
  judgesSuppliedPapers,
  noveltyCheckSchema,
  noveltyDeliverySchema,
  noveltyLaneSchema,
  noveltyProblemSchema,
  postSolveNoveltyOutputSchema,
  transportDigest,
  sha256Schema,
  type NoveltyCheck,
  type NoveltyDelivery,
} from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { TransportError } from '../http.ts';
import { ImmutableFileError, publishImmutable, syncDirectory } from '../persistence/atomic-file.ts';
import { acquirePathLock, PathLockBusy } from '../persistence/path-lock.ts';
import { PrivateStoreError } from '../persistence/private-store.ts';
import { recoverReceipt } from '../providers/receipt.ts';
import { digest, loadLaunchPrepared, privateDirectory, readPrivate, writeExclusive } from '../providers/storage.ts';
import { ProviderError, type LaunchExecutionOutcome, type LaunchPrepared } from '../providers/types.ts';
import { copiedNote, cutCopiedPassages, givenPapers, notGivenNote } from './novelty-pdf.ts';
import { retiredRuleReport, type LocalNoveltyNote, type NoveltyTurn } from './novelty-repair.ts';
import { localNoveltyMarkdown, localNoteName } from './novelty-local-report.ts';
import { repairExecutionId } from './repair.ts';
import { archivedApiSpend, executionSpend } from './route-check.ts';
import { readArtifactJson, type ContentRef } from './artifacts.ts';
import { launchMutation, LaunchServiceError, type LaunchService } from './service.ts';
import { annotatedNovelty, classifyOriginalNoveltySources } from './novelty-source.ts';
import { forgetWrongCopies } from './novelty-update.ts';
import { politeReader, readPublicLookup, type LookupReader } from './novelty-http.ts';
import { checkUnreadSources, type UnreadReading } from './novelty-unread.ts';

const receiptSchema = z.strictObject({ key: idSchema, delivery: noveltyDeliverySchema });
const pendingSchema = z.strictObject({
  id: idSchema,
  attemptId: idSchema,
  inputSha256: sha256Schema,
  resultRevisionId: idSchema,
  target: noveltyProblemSchema.shape.target,
  originalSourceKeys: z.array(z.string()).max(680).optional(),
  lanes: z.array(noveltyLaneSchema).min(1).max(2),
  finishKey: idSchema,
  cancelKey: idSchema.nullable(),
  // Each output is bounded by the contract at 64 KiB. The two receipts fit in one atomic private record.
  deliveries: z.array(receiptSchema).max(2),
  executions: z
    .array(z.strictObject({ id: idSchema, provider: z.enum(['openai', 'anthropic']) }))
    .min(1)
    .max(2),
  /**
   * go-v2.53 (#162): the whole check's time as this command measured it, kept so a retried finish sends the same value.
   * A check finished by a later command (after an interruption) has none: its time is not known.
   */
  elapsedMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  /** HB31: the check is of another participant's result, so its readable report goes to the checker's `others/`. */
  others: z.literal(true).optional(),
});
const pointerSchema = z.strictObject({ version: z.literal(1), check: pendingSchema.nullable() });
export type PendingNovelty = z.infer<typeof pendingSchema>;
type SettlementOutcome = { state: 'stored'; check: NoveltyCheck } | { state: 'cancelled' | 'expired' };
export type NoveltySettlement =
  | { state: 'stored'; check: NoveltyCheck; reportPath: string | null }
  | { state: 'cancelled' | 'expired'; pending: PendingNovelty };
type LocalOptions = {
  root: string;
  service: LaunchService;
  receipt: string;
  /** go-v2.68 (Batch F): how unread sources are read again (the public reader unless a test replays it). */
  lookupReader?: LookupReader;
};
export const sameNoveltyValue = (left: unknown, right: unknown) =>
  canonicalTransportJson(left) === canonicalTransportJson(right);
export const uncertainNoveltyMutation = (error: unknown) =>
  error instanceof TransportError ||
  (error instanceof LaunchServiceError &&
    ['INVALID_RESPONSE', 'MONGO_UNAVAILABLE', 'STORAGE_UNAVAILABLE', 'INTERNAL_ERROR'].includes(error.code));
const missing = (error: unknown) => error instanceof LaunchServiceError && error.code === 'NOT_FOUND';

/**
 * The finish request: its saved key, and (go-v2.53, #162) the check's time as first measured, so a retried or later
 * finish sends the same request. A check without a measured time sends none.
 */
export const noveltyFinishBody = (check: Pick<PendingNovelty, 'finishKey' | 'elapsedMs'>) => ({
  ...launchMutation(check.finishKey),
  ...(check.elapsedMs !== undefined && { elapsedMs: check.elapsedMs }),
});

/** Replay exact control requests without repeating provider work. */
export async function noveltyMutation<T>(send: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
  try {
    return await send(signal);
  } catch (error) {
    signal.throwIfAborted();
    if (!uncertainNoveltyMutation(error)) throw error;
    return send(signal);
  }
}

async function noveltySpend(directory: string | null, result: LaunchExecutionOutcome | null): Promise<number | null> {
  if (!directory) return 0;
  if (result?.profile?.mode === 'api_key' && !result.profile.control) {
    if (result.state === 'rejected_before_execution') return 0;
    return archivedApiSpend(result);
  }
  const spend = await executionSpend(directory, result).catch(() => null);
  return spend?.measured ? spend.microusd : null;
}

function hasNoveltyReport(result: LaunchExecutionOutcome | null) {
  return (
    !!result?.research &&
    ((result.state === 'returned' && result.failure === null) ||
      (result.research.role === 'novelty_check' && completedSubmission(result)))
  );
}

export const localNoveltyArtifact = '/v2/artifacts/';
// A local adjustment record holds at most 12,000 characters (`localNoveltyNoteSchema`); the provider's capture keeps
// the complete report.
const adjustmentNote = (text: string) =>
  text.length <= 12_000 ? text : text.slice(0, 11_999).toWellFormed().trimEnd() + '…';
export async function noveltyDelivery(
  provider: string,
  mode: PendingNovelty['lanes'][number]['profile']['model']['mode'],
  directory: string | null,
  result: LaunchExecutionOutcome | null,
  failure: string | null,
  artifactIds: readonly string[],
  fallback: NoveltyDelivery['output'] = null,
  findingIds: readonly string[] = [],
  originalSourceKeys: readonly string[] = [],
  retainSourceAdjustment?: (note: LocalNoveltyNote) => void,
  unread?: UnreadReading,
  papers?: ReturnType<typeof givenPapers>,
  /** go-v2.80: the addresses the person's copies were supplied for: the service refuses a report that judges others. */
  supplied: readonly string[] = []
): Promise<NoveltyDelivery> {
  const parsed = postSolveNoveltyOutputSchema.safeParse(fallback ?? result?.research?.output);
  const report =
    (fallback !== null || hasNoveltyReport(result)) &&
    parsed.success &&
    judgesSuppliedPapers(supplied, parsed.data) &&
    (parsed.data.findings ?? []).every((f) => findingIds.includes(f.findingId)) &&
    parsed.data.lean.every(
      ({ url }) => !url.startsWith(localNoveltyArtifact) || artifactIds.includes(url.slice(localNoveltyArtifact.length))
    )
      ? parsed.data
      : null;
  const classified = report ? classifyOriginalNoveltySources(report, originalSourceKeys) : undefined;
  let output = classified === undefined ? report : (classified?.output ?? null);
  if (report && classified) {
    const changes: string[] = [];
    const revised = classified.output;
    if (report.verdict !== revised.verdict) changes.push(`verdict ${report.verdict} → ${revised.verdict}`);
    const originalFindings = new Map(report.findings?.map(({ findingId, status }) => [findingId, status]));
    for (const { findingId, status } of revised.findings ?? []) {
      const original = originalFindings.get(findingId);
      if (original && original !== status) changes.push(`finding ${findingId} ${original} → ${status}`);
    }
    const note = changes.length
      ? 'The client excluded the target source from earlier-work evidence and changed the ' + changes.join(', ') + '.'
      : null;
    const omitted = classified.omitted;
    // #122: the notes go in the public summary when they fit, never at the cost of another row. Omitted rows
    // are always listed in the local adjustment record; the provider's capture keeps the complete report.
    const annotated = annotatedNovelty(revised, [...(note ? [note] : []), ...(omitted ? [omitted.notice] : [])]);
    output = annotated.output;
    const local = [...annotated.local.filter((text) => text !== omitted?.notice), ...(omitted ? [omitted.detail] : [])];
    if (local.length) retainSourceAdjustment?.({ kind: 'source_adjustment', note: local.join('\n\n') });
  }
  // go-v2.68 (Batch F): before the report is kept, its unread addresses are looked at again. What the client found goes
  // in the public summary when it fits, and in the local adjustment record when it does not.
  if (output && unread) {
    const checked = await checkUnreadSources(output, unread, originalSourceKeys, supplied);
    if (checked.notes.length) {
      const annotated = annotatedNovelty(checked.output, checked.notes);
      output = annotated.output;
      if (annotated.local.length)
        retainSourceAdjustment?.({ kind: 'source_adjustment', note: adjustmentNote(annotated.local.join('\n\n')) });
    }
  }
  // The owner's PDF batch: a paper's text is never published. A long passage the report copied from one is cut where
  // it stands, and a paper whose text the checker could not be given is named; neither note ever holds the text.
  let withheld: string | null = null;
  if (output && papers) {
    const notes = papers.notGiven.length ? [notGivenNote(papers.notGiven)] : [];
    const copied = papers.corpus ? cutCopiedPassages(output, papers.corpus, papers.words) : null;
    if (copied?.cuts.length) {
      const parsed = postSolveNoveltyOutputSchema.safeParse(copied.value);
      if (parsed.success) output = parsed.data;
      else {
        output = null;
        withheld = 'The report copied long passages from a paper’s text and could not be shortened';
      }
      notes.push(copiedNote(copied.cuts, copied.pages));
    }
    if (output && notes.length) {
      const annotated = annotatedNovelty(output, notes);
      output = annotated.output;
      if (annotated.local.length)
        retainSourceAdjustment?.({ kind: 'source_adjustment', note: adjustmentNote(annotated.local.join('\n\n')) });
    }
  }
  const reason = output
    ? null
    : (withheld ??
      failure ??
      (result?.failure ? result.failure.replaceAll('_', ' ') : 'Provider returned no valid novelty result'));
  // Keep the provider's wording in the evidence and its exact result in the private receipt.
  // A report recovered from an earlier refused turn may stand beside a later turn that left no receipt, so its
  // `full_text` claims are never kept on that later turn's word.
  const supported =
    output &&
    (mode === 'subscription' || fallback !== null || result?.profile?.control || result?.launch?.submitted) &&
    output.sources.some(({ access }) => access === 'full_text')
      ? {
          ...output,
          sources: output.sources.map((source) =>
            // HB32: a paper whose text the client gave the checker was read in full, as the v37 policy has it cited.
            source.access === 'full_text' && !papers?.given.includes(source.url)
              ? { ...source, access: 'snippet' as const }
              : source
          ),
        }
      : output;
  return { provider, output: supported, failure: reason, spendMicrousd: await noveltySpend(directory, result) };
}

/**
 * The prompt a turn was sent, from its native input: the bytes its receipt's digest binds, which recovery checks before
 * it uses a turn. The request's own copy beside them has no digest, so it is never read instead: a copied passage would
 * pass uncut if that copy were damaged.
 */
function sentPrompt({ input }: LaunchPrepared): string {
  const { user } = JSON.parse(input) as { user?: unknown };
  if (typeof user !== 'string') throw new ProviderError('storage');
  return user;
}

export async function noveltyTurnDelivery(
  provider: string,
  mode: PendingNovelty['lanes'][number]['profile']['model']['mode'],
  turns: readonly NoveltyTurn[],
  failure: string | null,
  artifactIds: readonly string[],
  findingIds: readonly string[] = [],
  originalSourceKeys: readonly string[] = [],
  unread?: UnreadReading
): Promise<NoveltyDelivery> {
  const last = turns.at(-1);
  // What the checker was given is read from its first turn (a repair turn repeats it), so a recovered turn is cut as a
  // live one is.
  const papers = givenPapers(turns[0] && sentPrompt(turns[0].prepared));
  // Client #48 (go-v2.29): a report whose verdict, coverage and evidence labels disagree is a valid report, so the
  // client no longer downgrades or withholds one; the headline is derived from its cited sources.
  let note = null as LocalNoveltyNote | null;
  const delivery = await noveltyDelivery(
    provider,
    mode,
    last?.prepared.directory ?? null,
    last?.result ?? null,
    failure,
    artifactIds,
    // An explicit provider refusal, or a last turn that returned a report, stands as it is.
    last?.result?.failure === 'refusal' || hasNoveltyReport(last?.result ?? null)
      ? null
      : await retiredRuleReport(turns, artifactIds, findingIds),
    findingIds,
    originalSourceKeys,
    (adjustment) => {
      // Both records stay local: a downgrade and the client's source adjustment are kept in one note.
      const earlier: LocalNoveltyNote | null = note;
      note =
        earlier && earlier.kind !== 'proof' && adjustment.kind !== 'proof'
          ? { kind: 'source_adjustment', note: adjustmentNote(earlier.note + '\n\n' + adjustment.note) }
          : (earlier ?? adjustment);
    },
    unread,
    papers,
    turns[0]?.prepared.request.task.launch.context.suppliedPapers
  );
  if (note && last) {
    const directory = path.dirname(path.dirname(last.prepared.directory));
    if (note.kind === 'proof')
      note.sources = note.sources.map((source) =>
        source.access === 'full_text' ? { ...source, access: 'snippet' } : source
      );
    // An earlier client may already have kept a note for this same delivery, in its own words. That note stays;
    // the provider's capture keeps the complete report, so recovery never stops on a changed local record.
    await publishImmutable(directory, localNoteName(delivery), Buffer.from(JSON.stringify(note))).catch((error) => {
      if (!(error instanceof ImmutableFileError && error.reason === 'conflict')) throw error;
    });
  }
  for (const turn of turns.slice(0, -1)) {
    const cost = await noveltySpend(turn.prepared.directory, turn.result);
    delivery.spendMicrousd = cost === null || delivery.spendMicrousd === null ? null : delivery.spendMicrousd + cost;
  }
  return delivery;
}

export async function recoverNoveltyTurns(
  root: string,
  prepared: LaunchPrepared,
  repairs: number
): Promise<NoveltyTurn[]> {
  const { task } = prepared.request;
  const turns: NoveltyTurn[] = [{ prepared, result: await recoverReceipt(root, prepared) }];
  if (!turns[0]!.result) return [];
  for (let index = 2; index <= repairs + 1; index++) {
    const child = await loadLaunchPrepared(root, repairExecutionId(prepared.request.executionId, index));
    if (!child) break;
    if (
      child.request.task.launch.repair !== index ||
      child.request.task.id !== task.id ||
      child.request.task.launch.profileSha256 !== task.launch.profileSha256
    )
      throw new ProviderError('storage');
    const result = await recoverReceipt(root, child);
    if (!result) {
      // Both adapters publish this marker before sending the first provider request.
      const started = await readPrivate(child.directory, 'dispatch.json', 4096).then(
        () => true,
        (error) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw error;
        }
      );
      if (!started) break;
    }
    turns.push({ prepared: child, result });
  }
  return turns;
}

function pendingRoot(root: string) {
  return path.join(root, 'pending');
}

export async function pendingNoveltyAttempts(root: string): Promise<string[]> {
  const directory = pendingRoot(root);
  try {
    await privateDirectory(directory);
    return (await fs.readdir(directory))
      .filter((name) => name.endsWith('.json') && idSchema.safeParse(name.slice(0, -5)).success)
      .map((name) => name.slice(0, -5))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export async function lockPendingNovelty<T>(
  options: LocalOptions,
  attemptId: string,
  use: (journal: NoveltyJournal) => Promise<T>
): Promise<T | null> {
  const directory = pendingRoot(options.root);
  await privateDirectory(directory, true);
  const journal = new NoveltyJournal(options, path.join(directory, idSchema.parse(attemptId) + '.json'));
  const release = await acquirePathLock(path.join(directory, 'locks'), journal.file).catch((error) => {
    if (error instanceof PathLockBusy) return null;
    throw error;
  });
  if (!release) return null;
  try {
    return await use(journal);
  } finally {
    await release();
  }
}

class NoveltyJournal {
  readonly file: string;
  private readonly options: LocalOptions;
  private writing = Promise.resolve();
  constructor(options: LocalOptions, file: string) {
    this.options = options;
    this.file = file;
  }

  async read(): Promise<PendingNovelty | null> {
    let text: string;
    try {
      text = await readPrivate(path.dirname(this.file), path.basename(this.file), 1024 * 1024);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    try {
      const { check } = pointerSchema.parse(JSON.parse(text));
      if (check && check.attemptId + '.json' !== path.basename(this.file)) throw new PrivateStoreError('corrupt');
      return check;
    } catch {
      throw new PrivateStoreError('corrupt');
    }
  }

  private update(change: (state: { check: PendingNovelty | null }) => void) {
    // The recoverable attempt lock excludes other processes. Serialize the two lanes within
    // this process. A crash can leave staging bytes, but the last published state remains readable.
    const work = this.writing.then(async () => {
      const state = { version: 1 as const, check: await this.read() };
      change(state);
      const directory = path.dirname(this.file);
      const staged = path.basename(this.file) + '.' + randomUUID() + '.tmp';
      await writeExclusive(directory, staged, JSON.stringify(pointerSchema.parse(state)));
      await fs.rename(path.join(directory, staged), this.file);
      await syncDirectory(directory);
    });
    this.writing = work.catch(() => {});
    return work;
  }

  async keep(check: PendingNovelty) {
    await this.update((state) => {
      if (state.check) throw new PrivateStoreError('conflict');
      state.check = check;
    });
  }

  /** go-v2.53 (#162): keeps the check's measured time once; a value already kept is not replaced. */
  async timed(check: PendingNovelty, elapsedMs: number): Promise<PendingNovelty> {
    let kept = check;
    await this.update((state) => {
      if (state.check?.id !== check.id) throw new PrivateStoreError('conflict');
      state.check.elapsedMs ??= Math.max(0, Math.round(elapsedMs));
      kept = { ...check, elapsedMs: state.check.elapsedMs };
    });
    return kept;
  }

  async retain(check: PendingNovelty, delivery: NoveltyDelivery) {
    let saved: z.infer<typeof receiptSchema> = { key: randomUUID(), delivery };
    await this.update((state) => {
      if (state.check?.id !== check.id) throw new PrivateStoreError('conflict');
      const existing = state.check.deliveries.find((row) => row.delivery.provider === delivery.provider);
      if (existing) saved = existing;
      else state.check.deliveries.push(saved);
    });
    return saved;
  }

  private async close(check: PendingNovelty, state: SettlementOutcome): Promise<NoveltySettlement> {
    // Retain the receipts beside their execution evidence after removing the check from the pending list.
    const directory = path.join(await fs.realpath(this.options.root), check.id);
    await privateDirectory(directory, true);
    let reportPath: string | null = null;
    if (state.state === 'stored') {
      // Leave settlement pending on a storage failure so another check cannot reuse a rejected copy.
      await forgetWrongCopies(this.options.root, state.check);
      // Native delivery and sync converge here. Report copies are optional, but must
      // use the same immutable stored bytes before removal of the pending journal.
      try {
        await publishImmutable(directory, 'report.json', Buffer.from(JSON.stringify(state.check, null, 2) + '\n'));
        reportPath = path.join(directory, 'report.json');
        const local = await localNoveltyMarkdown([state.check], this.options.root);
        if (local.withNotes) {
          await publishImmutable(directory, 'novelty.md', Buffer.from(local.text));
          reportPath = path.join(directory, 'novelty.md');
        }
      } catch {
        // A conflicting or unwritable local copy leaves the service check and index authoritative.
      }
    }
    await fs.rename(this.file, path.join(directory, 'settlement.json'));
    await syncDirectory(directory);
    await syncDirectory(path.dirname(this.file));
    return state.state === 'stored' ? { ...state, reportPath } : { ...state, pending: check };
  }

  private async record(check: PendingNovelty, ref: ContentRef, signal: AbortSignal) {
    const { service, receipt } = this.options;
    const record = await readArtifactJson(service, receipt, ref, noveltyCheckSchema, signal);
    if (
      record.id !== check.id ||
      record.attemptId !== check.attemptId ||
      record.resultRevisionId !== check.resultRevisionId ||
      record.input.problem.target !== check.target ||
      digest(canonicalTransportJson(record.input)) !== check.inputSha256 ||
      !sameNoveltyValue(
        record.providers.map(({ delivery: _delivery, ...lane }) => lane),
        check.lanes
      )
    )
      throw new LaunchServiceError('INVALID_RESPONSE', null, 'readNoveltyCheck');
    return record;
  }

  private async finished(check: PendingNovelty, signal: AbortSignal) {
    const { service, receipt } = this.options;
    try {
      const result = await service.call('readNoveltyCheck', { checkId: check.id }, undefined, receipt, signal);
      return await this.record(check, result.check, signal);
    } catch (error) {
      if (!missing(error)) throw error;
      return null;
    }
  }

  async cancel(check: PendingNovelty, signal: AbortSignal) {
    await this.update((state) => {
      if (state.check?.id !== check.id) throw new PrivateStoreError('conflict');
      state.check.cancelKey ??= randomUUID();
    });
    return this.settle(check, signal, true);
  }

  /** Both adapters use the same verified terminal-receipt reader. No preparation or dispatch is repeated. */
  private async recoverDeliveries(check: PendingNovelty, signal: AbortSignal, recheck = true) {
    const root = path.join(this.options.root, check.id, 'executions');
    // go-v2.68 (Batch F): the lanes' unread sources are read again at one pace. A cancelled check's accounting reads
    // nothing (its deliveries are never sent).
    const read = recheck ? politeReader(this.options.lookupReader ?? readPublicLookup) : null;
    const restored = await Promise.allSettled(
      check.executions.map(async ({ provider, id }) => {
        if (check.deliveries.some(({ delivery }) => delivery.provider === provider)) return;
        const prepared = await loadLaunchPrepared(root, id);
        if (!prepared) return;
        const lane = check.lanes.find(({ profile }) => profile.model.provider === provider);
        const { task } = prepared.request;
        if (
          !lane ||
          task.launch.outputRole !== 'novelty_check' ||
          task.model.provider !== provider ||
          task.launch.profileSha256 !== (await transportDigest(lane.profile))
        )
          throw new ProviderError('storage');
        const turns = await recoverNoveltyTurns(root, prepared, lane.profile.turns.repairs);
        if (!turns.length) return;
        signal.throwIfAborted();
        await this.retain(
          check,
          await noveltyTurnDelivery(
            provider,
            lane.profile.model.mode,
            turns,
            null,
            task.launch.context.artifactIds,
            task.launch.context.findingIds,
            check.originalSourceKeys,
            read ? { read, signal } : undefined
          )
        );
      })
    );
    for (const lane of restored) if (lane.status === 'rejected') throw lane.reason;
  }

  // A service read or cancellation can fail while the native usage receipts are already local.
  // Keep the original service outcome and recover only the independently measured deliveries.
  // A cancelled check's deliveries are never sent, so they are kept as they are; any other is kept only once its
  // unread sources were read again (a recovery that runs out of time keeps nothing, and the next one tries again).
  private async recoverLocalSpend(check: PendingNovelty, cancelled: boolean) {
    await this.recoverDeliveries(check, AbortSignal.timeout(15_000), !cancelled).catch(() => {});
  }

  async settle(expected: PendingNovelty, signal: AbortSignal, recovering: boolean): Promise<NoveltySettlement> {
    let check = await this.read();
    if (check?.id !== expected.id) throw new PrivateStoreError('conflict');
    const { service, receipt } = this.options;
    const params = { checkId: check.id };
    if (check.cancelKey) {
      const body = launchMutation(check.cancelKey);
      let complete: NoveltyCheck | null = null;
      try {
        await noveltyMutation((current) => service.call('cancelNoveltyCheck', params, body, receipt, current), signal);
      } catch (error) {
        if (!missing(error)) throw error;
        complete = await this.finished(check, signal);
      } finally {
        // Send cancellation first. Even an offline service can leave priced native
        // receipts on disk. Local accounting gets its own time and never sends a delivery.
        if (!complete) await this.recoverLocalSpend(check, true);
      }
      if (complete) return this.close(check, { state: 'stored', check: complete });
      const current = await this.read();
      if (current?.id !== check.id) throw new PrivateStoreError('conflict');
      return this.close(current, { state: 'cancelled' });
    }
    if (recovering) {
      const pending = check;
      const complete = await this.finished(pending, signal).catch(async (error: unknown) => {
        await this.recoverLocalSpend(pending, false);
        throw error;
      });
      if (complete) return this.close(check, { state: 'stored', check: complete });
      await this.recoverDeliveries(check, signal);
      check = await this.read();
      if (check?.id !== expected.id) throw new PrivateStoreError('conflict');
      if (check.deliveries.length === 0) return this.cancel(check, signal);
    }
    const saved = check;
    // The attempt lock excludes an active writer. A missing response after a local process failure is
    // uncertain evidence and must never cause that provider to run again on this draft.
    const deliveries = await Promise.all(
      check.lanes.map(
        ({
          profile: {
            model: { provider },
          },
        }) =>
          saved.deliveries.find(({ delivery }) => delivery.provider === provider) ??
          this.retain(saved, {
            provider,
            output: null,
            failure: 'Provider result unavailable after interruption',
            spendMicrousd: null,
          })
      )
    );
    try {
      const sent = await Promise.allSettled(
        deliveries.map(({ key, delivery }) => {
          const body = { ...launchMutation(key), ...delivery };
          return noveltyMutation(
            (current) => service.call('deliverNoveltyCheck', params, body, receipt, current),
            signal
          );
        })
      );
      signal.throwIfAborted();
      for (const result of sent) if (result.status === 'rejected') throw result.reason;
      const body = noveltyFinishBody(saved);
      const result = await noveltyMutation(
        (current) => service.call('finishNoveltyCheck', params, body, receipt, current),
        signal
      );
      return this.close(check, { state: 'stored', check: await this.record(check, result.check, signal) });
    } catch (error) {
      signal.throwIfAborted();
      const complete = await this.finished(check, signal);
      if (complete) return this.close(check, { state: 'stored', check: complete });
      if (missing(error) || (error instanceof LaunchServiceError && error.code === 'REVISION_CONFLICT'))
        return this.close(check, { state: 'expired' });
      throw error;
    }
  }
}
