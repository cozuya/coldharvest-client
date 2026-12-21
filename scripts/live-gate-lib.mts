// The live gate's parts (server #57 R7b, R7e, R7f), as functions a test can run on the synthetic executables.
// Source-only tooling: never bundled, and nothing here runs in an automated suite against a provider. The
// command that calls a provider with these is `scripts/live-gate.mts`.
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import { eligibleNoveltySolve } from '@coldharvest/contracts/go-v2';
import type { CliContext } from '../src/context.ts';
import { EXIT } from '../src/exit-codes.ts';
import { LaunchAccounts, launchAccountFile } from '../src/launch/accounts.ts';
import { launchCommand, type LaunchOptions, type LaunchPrompts } from '../src/launch/commands.ts';
import { decisions } from '../src/launch/driver.ts';
import { LaunchJournal, launchJournalRoot } from '../src/launch/journal.ts';
import { readNoveltyAttempts } from '../src/launch/novelty-index.ts';
import { repairExecutionId } from '../src/launch/repair.ts';
import { checkSpendBound, unboundedCheckRoute, executionSpend, type RouteSpend } from '../src/launch/route-check.ts';
import { readUsageReport } from '../src/providers/usage-report.ts';
import { LaunchService } from '../src/launch/service.ts';
import { LaunchSession, type LaunchTask } from '../src/launch/session.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';
import type { LaunchExecutionOutcome, LaunchExecutor, LaunchRequest } from '../src/providers/types.ts';

// ---------------------------------------------------------------------------------------------------------
// The session ledger (R7f): one file per check session, the cap, and each part's reserve and measured spend.

/** The owner's cap for one check session, API-equivalent (server #50, "Live calls"). */
export const sessionCapMicrousd = 10_000_000;
const partSchema = z.strictObject({
  name: z.string().min(1).max(200),
  startedAt: z.iso.datetime(),
  /** What the part was assumed to cost when it was admitted. */
  reserveMicrousd: z.number().int().min(0),
  /**
   * The execution directories that existed when the part was admitted: its spend is what every other
   * directory accounts for. Kept in the part's own record, written in the one step that admits it, so that
   * a part whose process died can be settled and no other command can remove the record.
   */
  before: z.array(z.string().min(1).max(4096)).max(100_000),
  /** The process that runs the part: while it is alive the part is running, and is not to be settled. */
  pid: z.number().int().min(1),
  /**
   * The execution directories the part had made when it ended: what a later re-reading of its spend must
   * still find. Absent in a part that ended before this was recorded.
   */
  made: z.array(z.string().min(1).max(4096)).max(100_000).optional(),
  endedAt: z.iso.datetime().nullable(),
  /** The ledger's figure for the part once it ended: the whole of it when `measured`, else the known part. */
  spendMicrousd: z.number().int().min(0).nullable(),
  measured: z.boolean().nullable(),
  /**
   * Set when the part's spend was read again after it ended (`remeasure`): when it was last read, and what
   * the part ended with. The directories are the same; only what the ledger can read from them changed.
   */
  remeasured: z
    .strictObject({
      at: z.iso.datetime(),
      wasMicrousd: z.number().int().min(0),
      wasMeasured: z.boolean(),
    })
    .optional(),
});
const ledgerSchema = z.strictObject({
  format: z.literal('live-gate-session-v1'),
  capMicrousd: z.number().int().min(0),
  parts: z.array(partSchema).max(10_000),
});
export type SessionPart = z.infer<typeof partSchema>;
/** A part's reserve read from the session's parts when it is admitted (`unboundedScreenReserves`). */
export type PartReserve = (parts: readonly SessionPart[]) => number;
/** Why a part was not started. The message is the whole reason, in words for the operator. */
export class GateRefusal extends Error {
  override name = 'GateRefusal';
}
export const dollars = (microusd: number) => `$${(microusd / 1e6).toFixed(2)}`;
/**
 * The spend of one check session. A part is admitted only while the session's spend can be counted and has
 * room for it: every earlier part has ended, every earlier part was measured, and the spend so far plus the
 * new part's reserve stays within the cap. Nothing here is a default that lets a part through: a ledger that
 * cannot be read refuses.
 */
export class SessionLedger {
  private readonly file: string;
  private readonly capMicrousd: number;
  constructor(file: string, capMicrousd = sessionCapMicrousd) {
    this.file = file;
    this.capMicrousd = capMicrousd;
  }
  async read(): Promise<z.infer<typeof ledgerSchema>> {
    let text: string;
    try {
      text = await fs.readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return { format: 'live-gate-session-v1', capMicrousd: this.capMicrousd, parts: [] };
    }
    const ledger = ledgerSchema.parse(JSON.parse(text));
    if (ledger.capMicrousd !== this.capMicrousd)
      throw new GateRefusal(
        `The session ledger was begun with a cap of ${dollars(ledger.capMicrousd)}, not ${dollars(this.capMicrousd)}.`
      );
    return ledger;
  }
  private async write(ledger: z.infer<typeof ledgerSchema>) {
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(ledgerSchema.parse(ledger), null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporary, this.file);
  }
  /** The session's spend so far: each ended part's figure. */
  static spent(parts: readonly SessionPart[]): number {
    return parts.reduce((total, part) => total + (part.spendMicrousd ?? 0), 0);
  }
  /** What a part may still spend: the cap less the spend so far. Refuses as `begin` would. */
  async remaining(): Promise<number> {
    const { parts } = await this.read();
    this.countable(parts);
    return this.capMicrousd - SessionLedger.spent(parts);
  }
  private countable(parts: readonly SessionPart[]) {
    const open = parts.find((part) => part.endedAt === null);
    if (open)
      throw new GateRefusal(
        `The part "${open.name}" was started and never ended, so the session's spend is not known. Settle it (live-gate settle) before another part.`
      );
    const unmeasured = parts.find((part) => part.measured === false);
    if (unmeasured)
      throw new GateRefusal(
        `The usage ledger could not measure the spend of the part "${unmeasured.name}" (it accounts for ${dollars(unmeasured.spendMicrousd ?? 0)}). The session stops here: ask the owner before any further live call.`
      );
  }
  /**
   * One read-check-write of the ledger at a time, across processes: a lock file beside it, made exclusively.
   * A lock that is already there refuses; it is never waited for or broken, since two parts must not run.
   */
  private async exclusively<T>(work: () => Promise<T>): Promise<T> {
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const lock = `${this.file}.lock`;
    try {
      await (await fs.open(lock, 'wx', 0o600)).close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      throw new GateRefusal(
        `Another gate command is writing the session ledger (${lock}). If none is running, a command died there: remove that file.`
      );
    }
    try {
      return await work();
    } finally {
      await fs.rm(lock, { force: true });
    }
  }
  /**
   * Admits a part and records its start, or refuses. Returns what the session had left when it was
   * admitted, read in the same locked step: the room the part's own executions are admitted against.
   */
  begin(
    name: string,
    reserve: number | PartReserve,
    before: readonly string[] | (() => Promise<readonly string[]>) = [],
    now = new Date()
  ): Promise<number> {
    return this.exclusively(() => this.admit(name, reserve, before, now));
  }
  private async admit(
    name: string,
    reserve: number | PartReserve,
    listed: readonly string[] | (() => Promise<readonly string[]>),
    now: Date
  ): Promise<number> {
    const ledger = await this.read();
    this.countable(ledger.parts);
    // A reserve read from the session's own parts is read here, under the lock, from the snapshot that admits it.
    const reserveMicrousd = typeof reserve === 'number' ? reserve : reserve(ledger.parts);
    // The directories that exist now are listed here, under the lock and once no part is open: a part that
    // ended a moment ago is not counted again as this one's.
    const before = typeof listed === 'function' ? await listed() : listed;
    const spent = SessionLedger.spent(ledger.parts);
    if (spent + reserveMicrousd > this.capMicrousd)
      throw new GateRefusal(
        `The part "${name}" is assumed to cost up to ${dollars(reserveMicrousd)}; with ${dollars(spent)} spent that would pass the session cap of ${dollars(this.capMicrousd)}. Ask the owner before going past the cap.`
      );
    ledger.parts.push({
      name,
      startedAt: now.toISOString(),
      reserveMicrousd,
      before: [...before],
      pid: process.pid,
      endedAt: null,
      spendMicrousd: null,
      measured: null,
    });
    await this.write(ledger);
    return this.capMicrousd - spent;
  }
  /** Records what the open part spent. */
  end(expected: string | SessionPart, spend: RouteSpend, made?: readonly string[], now = new Date()) {
    return this.exclusively(async () => {
      const ledger = await this.read();
      const name = typeof expected === 'string' ? expected : expected.name;
      const part = ledger.parts.at(-1);
      if (
        !part ||
        part.name !== name ||
        part.endedAt !== null ||
        (typeof expected !== 'string' && (expected.startedAt !== part.startedAt || expected.pid !== part.pid))
      )
        throw new GateRefusal(`The part "${name}" is not the session's open part.`);
      part.endedAt = now.toISOString();
      part.spendMicrousd = spend.microusd;
      part.measured = spend.measured;
      if (made !== undefined) part.made = [...made];
      await this.write(ledger);
      return ledger;
    });
  }
  /**
   * Reads the last part's spend again, when it ended unmeasured. Only the last part: its spend is every
   * directory not in its `before` list, which is exact only while no later part has made any. `spend` is
   * given the part and returns what its directories account for now. The earlier figure stays in the record.
   * Returns the part, or refuses when there is nothing to read again.
   */
  remeasure(
    spend: (part: SessionPart) => Promise<RouteSpend>,
    /** The executions on record that are no longer on disk (`missingExecutions`). Any one refuses. */
    missing: (part: SessionPart) => Promise<readonly string[]>,
    now = new Date()
  ): Promise<SessionPart> {
    return this.exclusively(async () => {
      const ledger = await this.read();
      const part = ledger.parts.at(-1);
      if (!part || part.endedAt === null || part.measured !== false || part.spendMicrousd === null)
        throw new GateRefusal('The last part did not end unmeasured: there is nothing to measure again.');
      // A total cannot show that the evidence is all there: an execution whose spend was unknown adds
      // nothing to it, present or gone. The executions on record are looked for first, one by one.
      const lost = await missing(part);
      if (lost.length)
        throw new GateRefusal(
          `${lost.length} execution${lost.length === 1 ? '' : 's'} on record ${lost.length === 1 ? 'is' : 'are'} no longer on disk (the first: ${lost[0]}). The part "${part.name}" cannot be measured again: nothing was changed; ask the owner before any further live call.`
        );
      const again = await spend(part);
      // Every accepted reading is accounted spend. A later reading cannot lower it, even when the
      // original end-of-part figure was smaller; the session stays stopped if evidence is lost.
      const accounted = part.spendMicrousd;
      if (again.microusd < accounted)
        throw new GateRefusal(
          `The part "${part.name}" has at least ${dollars(accounted)} already accounted for, and its directories now account for ${dollars(again.microusd)}: some of its evidence is missing. Nothing was changed; ask the owner before any further live call.`
        );
      // What the part ended with is kept, however often it is read again.
      part.remeasured = {
        at: now.toISOString(),
        wasMicrousd: part.remeasured?.wasMicrousd ?? part.spendMicrousd,
        wasMeasured: false,
      };
      part.spendMicrousd = again.microusd;
      part.measured = again.measured;
      await this.write(ledger);
      return part;
    });
  }
  /** The part that was started and has not ended, or null. */
  async open(): Promise<SessionPart | null> {
    return (await this.read()).parts.find((part) => part.endedAt === null) ?? null;
  }
  /** One line per part and the total, for the receipt. */
  async lines(): Promise<string[]> {
    const { parts } = await this.read();
    const whole = parts.every((part) => part.measured === true);
    return [
      ...parts.map((part) =>
        part.endedAt === null
          ? `${part.name}: started ${part.startedAt}, not ended (reserve ${dollars(part.reserveMicrousd)})`
          : `${part.name}: ${part.measured ? 'about' : 'at least'} ${dollars(part.spendMicrousd ?? 0)}`
      ),
      `Session: ${whole ? 'about' : 'at least'} ${dollars(SessionLedger.spent(parts))} of ${dollars(this.capMicrousd)} API-equivalent by the usage ledger.`,
    ];
  }
}

// ---------------------------------------------------------------------------------------------------------
// Spend of a part: every execution directory the part created under the client's state directory.

/** The execution directories under a state root: those an adapter prepared (`prepared.json`). */
export async function executionDirectories(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string, depth: number) => {
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (entries.some((entry) => entry.isFile() && entry.name === 'prepared.json')) {
      found.push(directory);
      return;
    }
    if (depth >= 10) return;
    for (const entry of entries) if (entry.isDirectory()) await walk(path.join(directory, entry.name), depth + 1);
  };
  await walk(root, 0);
  return found.sort();
}
/**
 * The spend of one execution directory, from what the adapter kept there: its usage report, and its receipt
 * (`outcome.json`) for the searches it counted and for whether anything was sent at all. A directory with
 * no receipt is not measured: its execution has not ended, or ended without one.
 */
export async function directorySpend(directory: string): Promise<RouteSpend> {
  const receipt = await readReceipt(directory);
  // Prepared and never dispatched (the adapter writes `dispatch.json` before it starts a harness): nothing
  // was sent from this directory, so its spend is a measured zero, as for an execution refused at its start.
  if (!receipt && !(await exists(path.join(directory, 'dispatch.json'))) && !(await readUsageReport(directory)))
    return { microusd: 0, measured: true };
  return executionSpend(directory, receipt);
}
const exists = (file: string) =>
  fs.stat(file).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  );
/** The outcome an adapter's receipt holds (`outcome.json` wraps it with its digests), or null. */
async function readReceipt(directory: string): Promise<LaunchExecutionOutcome | null> {
  try {
    const receipt = JSON.parse(await fs.readFile(path.join(directory, 'outcome.json'), 'utf8')) as {
      outcome?: LaunchExecutionOutcome;
    } | null;
    return receipt?.outcome && typeof receipt.outcome === 'object' ? receipt.outcome : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return null;
  }
}
/**
 * The executions on record that are no longer on disk, for a re-reading of a part's spend. Two records are
 * read, each written before or when the execution ran, neither by the re-reading: the directories the part
 * had made when it ended (`made`, when the ledger has it), and every execution the gate client's own journal
 * says was dispatched (its directory is named by the journal's ids). An execution of either record whose
 * directory no longer holds what the adapter prepared is returned. A journal that cannot be read refuses.
 */
export async function missingExecutions(
  env: NodeJS.ProcessEnv,
  stateRoot: string,
  part: Pick<SessionPart, 'made'>
): Promise<string[]> {
  const present = new Set(await executionDirectories(stateRoot));
  const expected = new Set(part.made ?? []);
  const account = await new LaunchAccounts(launchAccountFile(env)).active();
  if (!account)
    throw new GateRefusal('The gate client has no account on record, so its journal of executions cannot be read.');
  const work = path.join(path.dirname(launchJournalRoot(env)), 'launch-work', account.accountId);
  for (const entry of (await new LaunchJournal(launchJournalRoot(env)).load(account.accountId)).invocations)
    for (const execution of entry.executions)
      if (execution.dispatch !== null)
        expected.add(path.join(work, entry.invocationId, 'executions', execution.clientExecutionId));
  return [...expected].filter((directory) => !present.has(directory)).sort();
}
/** The spend of every execution directory under `root` that is not in `before`. */
export async function partUsage(root: string, before: ReadonlySet<string>) {
  const made = (await executionDirectories(root)).filter((directory) => !before.has(directory));
  let microusd = 0;
  let measured = true;
  for (const directory of made) {
    const spend = await directorySpend(directory);
    microusd += spend.microusd;
    measured &&= spend.measured;
  }
  return { made, spend: { microusd, measured } };
}

export async function spendSince(root: string, before: ReadonlySet<string>): Promise<RouteSpend> {
  return (await partUsage(root, before)).spend;
}

// ---------------------------------------------------------------------------------------------------------
// The screen evaluation set (R7e) and its report.

const sourceSchema = z.strictObject({ url: z.url(), asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
const targetSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9-]{1,60}$/),
    label: z.enum(['resolved', 'open']),
    title: z.string().min(1).max(200),
    /** The target as a participant would type it. */
    text: z.string().min(1).max(2000),
    resolution: z
      .strictObject({
        outcome: z.enum(['proved', 'disproved', 'computed']),
        url: z.url(),
        // A year alone where the source gives no month.
        date: z.string().regex(/^\d{4}(-\d{2}(-\d{2})?)?$/),
        note: z.string().min(1).max(500).optional(),
      })
      .optional(),
    open: z.strictObject({ list: z.string().min(1).max(60) }).optional(),
    /**
     * screen-evaluation-set-v2: what the attempt's screens must do. `resolution` true: its last screen reports a
     * prior resolution; false: no screen of it reports one. `note` says what the best pass looks like.
     */
    expect: z.strictObject({ resolution: z.boolean(), note: z.string().min(1).max(500) }).optional(),
  })
  .refine(
    (target) => (target.label === 'resolved') === !!target.resolution && (target.label === 'open') === !!target.open,
    {
      message: 'A resolved target cites its resolution and an open target its list, and neither cites both.',
    }
  );
export const evaluationSetSchema = z
  .strictObject({
    format: z.enum(['screen-evaluation-set-v1', 'screen-evaluation-set-v2']),
    verifiedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    note: z.string().min(1).max(2000),
    openLists: z.record(z.string(), sourceSchema),
    targets: z.array(targetSchema).min(1).max(500),
    /** Cases taken out of the set, each with when and why: not run, and their results are left out of the report. */
    retired: z
      .array(
        z.strictObject({
          id: z.string().regex(/^[a-z0-9-]{1,60}$/),
          title: z.string().min(1).max(200),
          on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          reason: z.string().min(1).max(500),
        })
      )
      .max(500)
      .optional(),
  })
  .superRefine((set, ctx) => {
    // v1 is the labelled survey (at least 20 targets, no expectations); v2 holds chosen cases, each with its own.
    if (set.format === 'screen-evaluation-set-v1' && set.targets.length < 20)
      ctx.addIssue({ code: 'custom', message: 'A v1 set has at least 20 targets.' });
    for (const target of set.targets)
      if ((set.format === 'screen-evaluation-set-v2') !== !!target.expect)
        ctx.addIssue({
          code: 'custom',
          message: `Target ${target.id}: a v2 target states its expectation, a v1 one none.`,
        });
    const ids = new Set<string>();
    for (const target of set.targets) {
      if (ids.has(target.id)) ctx.addIssue({ code: 'custom', message: `Duplicate target id ${target.id}.` });
      ids.add(target.id);
      if (target.open && !Object.hasOwn(set.openLists, target.open.list))
        ctx.addIssue({ code: 'custom', message: `Target ${target.id} names an open list the set does not have.` });
    }
    for (const { id } of set.retired ?? [])
      if (ids.has(id))
        ctx.addIssue({ code: 'custom', message: `Target ${id} is both in the set and retired from it.` });
  });
export type EvaluationSet = z.infer<typeof evaluationSetSchema>;
export type EvaluationTarget = EvaluationSet['targets'][number];
export const evaluationSetFiles = {
  v1: new URL('../test/fixtures/evaluation/screen-set-v1.json', import.meta.url),
  v2: new URL('../test/fixtures/evaluation/screen-set-v2.json', import.meta.url),
} as const;
export const evaluationSetFile = evaluationSetFiles.v1;
export async function readEvaluationSet(file: string | URL = evaluationSetFile): Promise<EvaluationSet> {
  return evaluationSetSchema.parse(JSON.parse(await fs.readFile(file, 'utf8')));
}
/** The order a route's targets are run in: resolved and open alternately, so that any prefix has both. */
export function evaluationOrder(set: EvaluationSet): EvaluationTarget[] {
  const resolved = set.targets.filter((target) => target.label === 'resolved'),
    open = set.targets.filter((target) => target.label === 'open');
  const order: EvaluationTarget[] = [];
  for (let i = 0; i < Math.max(resolved.length, open.length); i++) {
    if (resolved[i]) order.push(resolved[i]!);
    if (open[i]) order.push(open[i]!);
  }
  return order;
}

const verdicts = ['check_passed', 'prior_resolution_found', 'check_incomplete'] as const;
type Verdict = (typeof verdicts)[number];
/**
 * One screen of an attempt: a prior-resolution task with its automatic retry, if it had one (R4). An attempt
 * has one, or two when the first was incomplete and the service asked the other provider.
 */
const screenSchema = z.strictObject({
  /** The provider whose screen route ran it, read from the executions, never from what was asked for. */
  provider: z.enum(['openai', 'anthropic']),
  /** The verdict of its valid, accepted output; null when it ended without one. */
  verdict: z.enum(verdicts).nullable(),
  /**
   * go-v2.64 (run 50): true when that output reports a prior resolution resting on a known_result lead alone (no
   * prior_resolution lead); absent otherwise, and before go-v2.64.
   */
  knownResult: z.literal(true).optional(),
});
/** What became of one evaluation target. */
export const evaluationResultSchema = z.strictObject({
  format: z.literal('screen-evaluation-result-v2'),
  targetId: z.string().min(1).max(60),
  /** The route the target was run for: the account's default provider when it ran. */
  route: z.enum(['openai', 'anthropic']),
  /**
   * `accepted`: every screen that ran ended with a valid output the service accepted. `not_accepted`: a
   * screen ran and ended without one. `not_screened`: an attempt was started and no screen ran (the
   * resolver failed or resolved the text to no target, or the part's spend stopped the attempt first).
   * `not_started`: no attempt was started (a refused start, an ended session): nothing was spent, and only
   * such a target is run again.
   */
  end: z.enum(['accepted', 'not_accepted', 'not_screened', 'not_started']),
  /** The screens in the order they ran. */
  screens: z.array(screenSchema).max(4),
  /** Why there is no accepted output, by rule: states, exit codes and the gate's own reasons, never model text. */
  detail: z.string().max(300).nullable(),
});
export type EvaluationResult = z.infer<typeof evaluationResultSchema>;
type Counts = Record<Verdict | 'no_accepted_output', number>;
export interface EvaluationReport {
  /** Per provider: every screen that provider's route ran, against the label of its target. */
  routes: Record<string, { resolved: Counts; open: Counts; ran: number }>;
  /** Resolved targets whose attempt went on as novel: the screen's misses, each by name. */
  resolvedPassed: { targetId: string; title: string; route: string; resolution: string }[];
  /** Open targets an attempt's screens reported as already resolved. */
  openFound: { targetId: string; title: string; route: string }[];
  /** Targets with a screen that ended without a valid, accepted output, or with no screen at all. */
  notAccepted: { targetId: string; route: string; detail: string | null }[];
  /** Results for a target the set does not have. */
  unknown: string[];
}
const zero = (): Counts => ({ check_passed: 0, prior_resolution_found: 0, check_incomplete: 0, no_accepted_output: 0 });
/**
 * Pass, prior-resolution-found and incomplete counts against the labels (R7e). Every screen is counted under
 * the provider that ran it; a target's outcome is the verdict its attempt went on with, the last screen's.
 */
export function evaluationReport(set: EvaluationSet, results: readonly EvaluationResult[]): EvaluationReport {
  const byId = new Map(set.targets.map((target) => [target.id, target]));
  const retired = new Set(set.retired?.map(({ id }) => id));
  const report: EvaluationReport = { routes: {}, resolvedPassed: [], openFound: [], notAccepted: [], unknown: [] };
  // A target is run again on a route only when its attempt was never started; what is reported for a target
  // on a route is its latest result there, and an earlier one says nothing any more.
  const latest = new Map<string, EvaluationResult>();
  for (const result of results) latest.set(`${result.route}\0${result.targetId}`, result);
  for (const result of latest.values()) {
    // A retired case's results say nothing about the set any more.
    if (retired.has(result.targetId)) continue;
    const target = byId.get(result.targetId);
    if (!target) {
      report.unknown.push(result.targetId);
      continue;
    }
    for (const screen of result.screens) {
      const route = (report.routes[screen.provider] ??= { resolved: zero(), open: zero(), ran: 0 });
      route.ran++;
      route[target.label][screen.verdict ?? 'no_accepted_output']++;
    }
    const last = result.screens.at(-1);
    if (result.end !== 'accepted' || !last?.verdict)
      report.notAccepted.push({ targetId: target.id, route: result.route, detail: result.detail ?? 'no screen ran' });
    // The attempt went on with its last screen's verdict, whatever an earlier screen of it ended with: a
    // target listed above is still named here when that verdict contradicts its label.
    if (!last?.verdict) continue;
    if (target.label === 'resolved' && last.verdict === 'check_passed')
      report.resolvedPassed.push({
        targetId: target.id,
        title: target.title,
        route: last.provider,
        resolution: `${target.resolution!.outcome} ${target.resolution!.date}, ${target.resolution!.url}`,
      });
    else if (target.label === 'open' && last.verdict === 'prior_resolution_found')
      report.openFound.push({ targetId: target.id, title: target.title, route: last.provider });
  }
  return report;
}
/**
 * screen-evaluation-set-v2: each target's latest result on each route against its expectation. A pass needs every
 * screen accepted; a screen that reports a prior resolution where none may fails the target whatever else happened.
 */
export function expectationLines(set: EvaluationSet, results: readonly EvaluationResult[]): string[] {
  const expected = set.targets.filter((target) => target.expect);
  if (!expected.length) return [];
  const latest = new Map<string, EvaluationResult>();
  for (const result of results) latest.set(`${result.route}\0${result.targetId}`, result);
  const lines = ['Expectations (latest result per route):'];
  for (const target of expected) {
    const ran = [...latest.values()].filter((result) => result.targetId === target.id);
    if (!ran.length) lines.push(`  ${target.id}: not run`);
    for (const result of ran) {
      const found = result.screens.map((screen) => screen.verdict === 'prior_resolution_found');
      // A resolution that rests on a known result alone is the service's only once its confirmation, the screen after
      // the first that reported one, agrees (go-v2.64): a lone one, or a re-screen's no confirmation could check, is
      // held as evidence and settles nothing.
      const last = result.screens.at(-1);
      const before = result.screens.at(-2);
      const resolved =
        last?.verdict === 'prior_resolution_found' &&
        (!last.knownResult || (before?.verdict === 'prior_resolution_found' && !!before.knownResult));
      const outcome =
        !target.expect!.resolution && found.some(Boolean)
          ? 'FAIL'
          : result.end !== 'accepted'
            ? `no result (${result.end})`
            : target.expect!.resolution === resolved
              ? 'pass'
              : 'FAIL';
      const screens = result.screens
        .map(
          (screen) =>
            `${screen.provider} ${screen.verdict ?? 'no accepted output'}${screen.knownResult ? ' (known result)' : ''}`
        )
        .join(', ');
      lines.push(
        `  ${target.id} on ${result.route}: ${outcome} — ${screens || 'no screen'}. Expected: ${target.expect!.note}`
      );
    }
  }
  for (const { id, on, reason } of set.retired ?? []) lines.push(`  ${id}: retired ${on} — ${reason}`);
  return lines;
}
/**
 * Each evaluated target's spend against the reserve it was admitted with, and the session's against its cap. Where a
 * part's spend was not measured in full (or a part never ended), its figure is a lower bound, and what it does not
 * prove is said to be unknown.
 */
export function reserveLines(parts: readonly SessionPart[], capMicrousd = sessionCapMicrousd): string[] {
  const evaluated = parts.filter((part) => part.name.startsWith('evaluate:'));
  if (!evaluated.length) return [];
  const whole = parts.every((part) => part.endedAt !== null && part.measured === true);
  const spent = SessionLedger.spent(parts);
  const known = (part: SessionPart) => part.endedAt !== null && part.measured === true;
  const over = evaluated.filter((part) => (part.spendMicrousd ?? 0) > part.reserveMicrousd);
  const unknown = evaluated.filter((part) => !known(part) && (part.spendMicrousd ?? 0) <= part.reserveMicrousd);
  const plural = (count: number) => `${count} target${count === 1 ? '' : 's'}`;
  const cap =
    spent > capMicrousd
      ? `${whole ? '' : 'at least '}${dollars(spent - capMicrousd)}`
      : whole
        ? 'none'
        : 'unknown (some spend was not measured)';
  const reserve = [
    over.length
      ? `${plural(over.length)} spent beyond ${over.length === 1 ? 'its' : 'their'} reserve`
      : 'no target is known to have spent beyond its reserve',
    ...(unknown.length ? [`${plural(unknown.length)} not measured, so not known to be within it`] : []),
  ].join('; ');
  return [
    'Evaluated targets, spend against reserve:',
    ...evaluated.map((part) => {
      const spend = part.spendMicrousd ?? 0;
      const figure = part.endedAt === null ? 'not ended' : `${known(part) ? 'about' : 'at least'} ${dollars(spend)}`;
      const note =
        spend > part.reserveMicrousd
          ? ' (over its reserve)'
          : known(part)
            ? ''
            : ' (not measured: may be over its reserve)';
      return `  ${part.name.slice('evaluate:'.length)}: ${figure} of ${dollars(part.reserveMicrousd)}${note}`;
    }),
    `Over the cap: ${cap}; ${reserve}.`,
  ];
}
export function evaluationLines(set: EvaluationSet, report: EvaluationReport): string[] {
  const lines = [
    `Screen evaluation set ${set.format}, ${set.targets.length} targets (${set.targets.filter((t) => t.label === 'resolved').length} resolved, ${set.targets.filter((t) => t.label === 'open').length} open), labels verified ${set.verifiedOn}.`,
  ];
  const row = (label: string, counts: Counts) =>
    `  ${label}: passed ${counts.check_passed}, prior resolution found ${counts.prior_resolution_found}, incomplete ${counts.check_incomplete}, no accepted output ${counts.no_accepted_output}`;
  const ran = Object.keys(report.routes).length > 0;
  for (const [route, counts] of Object.entries(report.routes).sort(([a], [b]) => a.localeCompare(b)))
    lines.push(
      `${route}: ${counts.ran} screens`,
      row('labelled resolved', counts.resolved),
      row('labelled open', counts.open)
    );
  // With no screen run, nothing is said about what screens did.
  if (!ran) lines.push('No screen has run.');
  else
    lines.push(
      report.resolvedPassed.length
        ? 'Resolved targets a screen passed as novel:'
        : 'No resolved target was passed as novel by a screen that ran.'
    );
  for (const miss of report.resolvedPassed)
    lines.push(`  ${miss.title} (${miss.targetId}) on ${miss.route}: ${miss.resolution}`);
  if (report.openFound.length) lines.push('Open targets a screen reported as resolved (to be read by a person):');
  for (const found of report.openFound) lines.push(`  ${found.title} (${found.targetId}) on ${found.route}`);
  if (report.notAccepted.length) lines.push('Targets without a valid, accepted screen output:');
  else if (ran) lines.push('Every screen that ran ended with a valid, accepted output.');
  for (const bad of report.notAccepted) lines.push(`  ${bad.targetId} on ${bad.route}: ${bad.detail ?? 'unknown'}`);
  if (report.unknown.length) lines.push(`Results for targets the set does not have: ${report.unknown.join(', ')}.`);
  return lines;
}
export async function readResults(file: string): Promise<EvaluationResult[]> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => evaluationResultSchema.parse(JSON.parse(line)));
}
/**
 * The targets that are done on a route: those whose latest result there is of an attempt that was started,
 * whatever came of it (the same text would spend the same resolver call again). Only a target whose latest
 * result is `not_started` runs again.
 */
export function doneOn(results: readonly EvaluationResult[], route: 'openai' | 'anthropic'): Set<string> {
  const latest = new Map<string, EvaluationResult>();
  for (const result of results) if (result.route === route) latest.set(result.targetId, result);
  return new Set([...latest.values()].filter((result) => result.end !== 'not_started').map((r) => r.targetId));
}
/**
 * The row written for a target before its command runs. If the process dies before the target's own result
 * is written, this row stands: the target was started, is reported as unfinished, and is not run again.
 */
export function startedRow(targetId: string, route: 'openai' | 'anthropic'): EvaluationResult {
  return {
    format: 'screen-evaluation-result-v2',
    targetId,
    route,
    end: 'not_screened',
    screens: [],
    detail: 'started; the gate command ended before this target had a result',
  };
}
export async function appendResult(file: string, result: EvaluationResult) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.appendFile(file, `${JSON.stringify(evaluationResultSchema.parse(result))}\n`, { mode: 0o600 });
}

// ---------------------------------------------------------------------------------------------------------
// Running the client inside the gate: its own state directory, and a guard on which roles may call a provider.

/** Where one gate keeps everything: the client's state and configuration, the ledger and the results. */
export interface Gate {
  directory: string;
  /** The client's environment: the gate's own XDG directories, and the real HOME for the harness logins. */
  env: NodeJS.ProcessEnv;
  /** The adapter for a task (the official CLIs when live; the synthetic executables in a rehearsal). */
  executor: NonNullable<LaunchOptions['executor']>;
  /** Seams a rehearsal sets (its HTTP client); empty when live. */
  options: Partial<LaunchOptions>;
  signal: AbortSignal;
  /**
   * Asked before every execution is prepared: a reason not to start it (the part's spend can no longer be
   * counted, or has no room left), or null. Set by the part that runs under the session ledger.
   */
  admit?: (phaseReserveMicrousd?: number) => Promise<string | null>;
  reservations?: ExecutionReservations;
  /**
   * Evaluation only, with the owner's approval (`evaluate --owner-approved-unbounded-screens`): a screen-role
   * execution whose route guarantees no spend bound is admitted at this assumed cost instead of refused. A running
   * one cannot be stopped at that amount; each target's own reserve is what keeps the session near its cap.
   */
  unboundedScreens?: { executionReserveMicrousd: number };
}
/**
 * The bound an execution is admitted at: its route's own, or, under the owner's evaluation override, a screen role's
 * assumed cost. Null where it may not start: no bound, and no override for this role.
 */
export function executionBound(
  gate: Pick<Gate, 'unboundedScreens'>,
  executor: Pick<LaunchExecutor, 'checkSpendUpperBound'>,
  request: Pick<LaunchRequest, 'task'>
): number | null {
  const bound = checkSpendBound(executor, request.task.model.provider, request.task.model.modelId);
  if (bound !== null) return bound;
  return gate.unboundedScreens && screenRoles.has(request.task.launch.outputRole)
    ? gate.unboundedScreens.executionReserveMicrousd
    : null;
}
/**
 * What the owner's evaluation override admits at (evaluation only): each target needs twice the worst measured
 * evaluation target of this session so far on the same route (its confirmation screen included, and any re-screen
 * its attempt ran elsewhere), at least $1.00, left under the cap; each of its executions needs that worst target's
 * whole spend, at least $0.50, left under what the target had. #179 W8n: per route, because the routes' spend is
 * read differently (Claude Code's helper requests are bounded at the dearest model's rates; Codex reports each
 * response), so one route's worst says little about the other's.
 */
export function unboundedScreenReserves(parts: readonly SessionPart[], route: 'openai' | 'anthropic') {
  const worstMicrousd = Math.max(
    0,
    ...parts
      .filter((part) => part.name.startsWith(`evaluate:${route}:`) && part.measured === true)
      .map((part) => part.spendMicrousd ?? 0)
  );
  return {
    worstMicrousd,
    targetMicrousd: Math.max(1_000_000, 2 * worstMicrousd),
    executionMicrousd: Math.max(500_000, worstMicrousd),
  };
}
export const gatePaths = (directory: string) => ({
  state: path.join(directory, 'state'),
  config: path.join(directory, 'config'),
  indexHome: path.join(directory, 'index'),
  ledger: path.join(directory, 'session-ledger.json'),
  results: path.join(directory, 'evaluation-results.jsonl'),
});
/**
 * The client environment of a gate (R7b): state and configuration under the gate's directory and nowhere
 * else. HOME stays the caller's, because the harness logins live there and are only read.
 */
export function gateEnvironment(directory: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!path.isAbsolute(directory)) throw new GateRefusal('The gate directory must be an absolute path.');
  const paths = gatePaths(directory);
  const env: NodeJS.ProcessEnv = { ...base, XDG_STATE_HOME: paths.state, XDG_CONFIG_HOME: paths.config, NO_COLOR: '1' };
  // A limit for one check is set by the part that runs it, from the session ledger; never inherited.
  delete env.COLDHARVEST_CHECK_LIMIT_USD;
  return env;
}
/**
 * The environment of one client command in the gate. Packaged route checks use their own native executor, outside
 * the part's execution reservations, so a nested route check has no paid reservation of its own: its limit is zero.
 * #179 W8h: so `setup`'s plan-access probe (go-v2.55), which no subscription route can bound, is not run either.
 */
export const gateCommandEnvironment = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...env,
  COLDHARVEST_CHECK_LIMIT_USD: '0',
});
/**
 * The admission of a part's executions (R7f): before each one is prepared, the executions the part has made
 * so far must all be measured, and their spend plus the reserve of the one to come must fit within what the
 * session had when the part began. `before` is the set of execution directories that existed then.
 */
export function partAdmission(
  stateRoot: string,
  before: ReadonlySet<string>,
  roomMicrousd: number,
  executionReserveMicrousd: number
) {
  return async (phaseReserveMicrousd = 0): Promise<string | null> => {
    const reserve = Math.max(executionReserveMicrousd, phaseReserveMicrousd);
    const spend = await spendSince(stateRoot, before);
    if (!spend.measured)
      return `the usage ledger could not measure an execution of this part (it accounts for ${dollars(spend.microusd)})`;
    // A running harness cannot be stopped at an amount, so the next execution must fit before it starts.
    if (spend.microusd + reserve > roomMicrousd)
      return `the next execution is assumed to cost up to ${dollars(reserve)}, and with the ${dollars(spend.microusd)} this part has spent that would pass what the session had left (${dollars(roomMicrousd)})`;
    return null;
  };
}
export interface ExecutionReservations {
  acquire(directory: string, boundMicrousd: number): Promise<string | null>;
  release(directory: string): Promise<void>;
}
/** Reserve each whole-execution bound across lanes. Finished executions must have measured receipts. */
export function parallelPartAdmission(
  stateRoot: string,
  before: ReadonlySet<string>,
  roomMicrousd: number,
  reserveMicrousd: number
): ExecutionReservations {
  const active = new Map<string, number>();
  let queue = Promise.resolve();
  const exclusive = <T,>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work);
    queue = next.then(
      () => {},
      () => {}
    );
    return next;
  };
  return {
    acquire(directory, boundMicrousd) {
      return exclusive(async () => {
        if (!Number.isSafeInteger(boundMicrousd) || boundMicrousd < 0)
          return 'the execution has no enforceable spend bound';
        if (before.has(directory))
          return 'the prepared execution belongs to an earlier session part; its spend cannot be charged twice';
        const held = active.get(directory) ?? 0;
        const reservation = Math.max(reserveMicrousd, boundMicrousd, held);
        let used = [...active.values()].reduce((total, amount) => total + amount, 0);
        for (const made of await executionDirectories(stateRoot)) {
          if (before.has(made) && !active.has(made)) continue;
          const spend = await directorySpend(made);
          if (active.has(made)) used += Math.max(0, spend.microusd - active.get(made)!);
          else {
            if (!spend.measured) return 'the usage ledger could not measure a finished execution of this part';
            used += spend.microusd;
          }
        }
        if (used + reservation - held > roomMicrousd)
          return 'measured spend plus active lane reservations and the next execution would pass the session room';
        active.set(directory, reservation);
        return null;
      });
    },
    release(directory) {
      return exclusive(async () => {
        active.delete(directory);
      });
    },
  };
}
const none: LaunchPrompts = {
  targetText: async () => null,
  confirmTarget: async () => null,
  continueSearch: async () => null,
  restartOrWithdraw: async () => null,
  closeAttempt: async () => null,
  routeCheck: async () => null,
};
/** The roles that run on a screen route. Only these may call a provider in an evaluation or a recovery part. */
export const screenRoles: ReadonlySet<string> = new Set(['target_resolution', 'novelty']);
export interface GateRun {
  code: number;
  output: string;
  /** Why the gate interrupted the command, when it did: the role it does not run, or the admission's reason. */
  stopped: string | null;
}
/**
 * Runs one client command in the gate. A task whose role is not in `roles`, and any execution the gate's
 * admission refuses, is never prepared: the command is interrupted there, before any provider call, exactly
 * as Ctrl+C would interrupt it.
 */
export async function gateCommand(
  gate: Gate,
  command: Parameters<typeof launchCommand>[0],
  change: {
    prompts?: Partial<LaunchPrompts>;
    roles?: ReadonlySet<string>;
    outputRole?: LaunchRequest['task']['launch']['outputRole'];
    wrap?: (executor: LaunchExecutor, task: LaunchTask) => LaunchExecutor;
    setup?: LaunchOptions['setupPrompts'];
  } = {}
): Promise<GateRun> {
  let output = '';
  let stopped: string | null = null;
  const stop = new AbortController();
  const signal = AbortSignal.any([gate.signal, stop.signal]);
  const context: CliContext = {
    invocationCwd: gate.directory,
    commandName: 'ch',
    version: '0.0.0-live-gate',
    profile: LOCAL_DEVELOPMENT,
    env: gateCommandEnvironment(gate.env),
    stdout: { write: (text: string) => void (output += text) },
    stderr: { write: (text: string) => void (output += text) },
  };
  const interrupt = (why: string): never => {
    stopped ??= why;
    const reason = Object.assign(new Error(`The gate stops here: ${why}.`), { name: 'AbortError' });
    stop.abort(reason);
    throw reason;
  };
  const refusing = (why: string): LaunchExecutor => ({
    prepareLaunch: async () => interrupt(why),
    adoptLaunch: async () => interrupt(why),
    dispatchLaunch: async () => interrupt(why),
    cancel() {},
    recoverLaunch: async () => null,
  });
  /** The adapter with the gate's admission asked before anything new is prepared or adopted. */
  const admitted = (executor: LaunchExecutor, root: string): LaunchExecutor => {
    const prepared = new Set<string>();
    const checkOutputRole = (request: LaunchRequest) => {
      if (change.outputRole && request.task.launch.outputRole !== change.outputRole)
        interrupt('the output role ' + request.task.launch.outputRole);
    };
    const ask = async (directory: string, request: LaunchRequest) => {
      const model = request.task.model;
      if (model.mode !== 'subscription') return interrupt('live checks require subscription routes');
      const bound = executionBound(gate, executor, request);
      if (bound === null) return interrupt(unboundedCheckRoute(model.provider));
      if (bound > 0 && !gate.reservations) return interrupt('a bounded paid execution requires the session ledger');
      const refusal = await gate.admit?.(bound);
      if (refusal) return interrupt(refusal);
      const reservation = await gate.reservations?.acquire(directory, bound);
      if (reservation) return interrupt(reservation);
      if (gate.reservations) prepared.add(directory);
    };
    return {
      ...(executor.recheckPreparedProof && { recheckPreparedProof: executor.recheckPreparedProof.bind(executor) }),
      prepareLaunch: async (...args) => {
        checkOutputRole(args[0]);
        const directory = path.join(root, args[0].executionId);
        await ask(directory, args[0]);
        try {
          return await executor.prepareLaunch(...args);
        } catch (error) {
          prepared.delete(directory);
          await gate.reservations?.release(directory);
          throw error;
        }
      },
      adoptLaunch: async (...args) => {
        checkOutputRole(args[0].request);
        const directory = path.join(root, args[1]);
        await ask(directory, args[0].request);
        try {
          return await executor.adoptLaunch(...args);
        } catch (error) {
          prepared.delete(directory);
          await gate.reservations?.release(directory);
          throw error;
        }
      },
      dispatchLaunch: async (...args) => {
        checkOutputRole(args[0].request);
        // Revalidate a resumed or prepared execution before it can reach the adapter.
        try {
          try {
            await ask(args[0].directory, args[0].request);
          } catch (error) {
            // For an already-journaled start, the adapter's aborted dispatch writes the zero-call
            // receipt. Never re-enter the adapter with a live signal after admission failed.
            if (!stop.signal.aborted) {
              stopped ??= 'spend admission could not be read';
              stop.abort(error);
            }
            args[1] = AbortSignal.abort(stop.signal.reason);
          }
          return await executor.dispatchLaunch(...args);
        } finally {
          prepared.delete(args[0].directory);
          await gate.reservations?.release(args[0].directory);
        }
      },
      cancel: (id) => executor.cancel(id),
      recoverLaunch: (prepared) => executor.recoverLaunch(prepared),
      releasePreparedLaunch: async () => {
        for (const directory of prepared) await gate.reservations?.release(directory);
        prepared.clear();
        await executor.releasePreparedLaunch?.();
      },
    };
  };
  const code = await launchCommand(command, context, {
    ...gate.options,
    ...(change.roles && { gateRoles: change.roles }),
    runIndexHome: gatePaths(gate.directory).indexHome,
    signal,
    prompts: { ...none, ...change.prompts },
    ...(change.setup ? { setupPrompts: change.setup } : {}),
    executor: (task, root, sources, toolchain, staged) => {
      if (change.roles && !change.roles.has(task.profile.role)) return refusing(`the role ${task.profile.role}`);
      const executor = admitted(gate.executor(task, root, sources, toolchain, staged), root);
      return change.wrap ? change.wrap(executor, task) : executor;
    },
  });
  return { code, output, stopped };
}

type Journaled = Awaited<ReturnType<LaunchJournal['load']>>['invocations'][number];
/** The gate client's account and journal. */
async function gateJournal(gate: Gate) {
  const accounts = gate.options.accounts ?? new LaunchAccounts(launchAccountFile(gate.env));
  const account = await accounts.active();
  if (!account?.receipt) throw new GateRefusal('The gate has no logged-in account: run the `account` part first.');
  const journal = new LaunchJournal(launchJournalRoot(gate.env));
  return { account, journal, invocations: (await journal.load(account.accountId)).invocations };
}
export async function requireNoveltySpikeSeed(gate: Gate, target: 'CH-40' | 'CH-74' | 'CH-96' = 'CH-40') {
  const { account } = await gateJournal(gate);
  const service = new LaunchService(LOCAL_DEVELOPMENT, gate.options.httpClient);
  for await (const attempt of readNoveltyAttempts(service, account.receipt!, gate.signal)) {
    if (
      attempt.problem.target === target &&
      attempt.solves.some((solve) => solve.resultRevisionId === attempt.eligibleResultId && eligibleNoveltySolve(solve))
    )
      return attempt;
  }
  throw new GateRefusal(
    'Seed the public ' +
      target +
      ' completed attempt and supported solve for this account in the disposable gate database before starting the spike.'
  );
}
/** The latest invocation this gate's client journaled whose start the service did not refuse, or null. */
export async function latestInvocation(gate: Gate): Promise<Journaled | null> {
  return (await gateJournal(gate)).invocations.findLast((value) => !value.startRejected) ?? null;
}
/**
 * Runs a command that starts an attempt, and returns the attempt it started: the invocation the journal did
 * not have before, with a workflow the service granted. Null when the command started none (nothing was
 * submitted, the start was refused, the session had ended): an earlier attempt is never taken for it.
 */
async function startedBy(
  gate: Gate,
  run: () => Promise<GateRun>
): Promise<{ run: GateRun; entry: Journaled | null; unacknowledged: Journaled | null }> {
  const known = new Set((await gateJournal(gate)).invocations.map((value) => value.invocationId));
  const result = await run();
  const made = (await gateJournal(gate)).invocations.filter((value) => !known.has(value.invocationId));
  // 0.1.25: a `go` can start another GO on its own after a known result; its newest start is the one reported.
  const last = made.findLast((value) => !value.startRejected && (value.workflow || value.startRequest !== null));
  return {
    run: result,
    entry: last?.workflow ? last : null,
    // A start that was sent and neither granted nor refused (its reply was lost, or the service failed):
    // the service may hold an attempt this client has no workflow for.
    unacknowledged: last && !last.workflow ? last : null,
  };
}
/**
 * `check` reads this machine's newest recorded plan. Build a fresh one under current policy/settings,
 * stopping before any provider is prepared, so an earlier cheap or partial plan cannot pass as current.
 */
export async function prepareRouteCheckPlan(gate: Gate): Promise<string> {
  const before = new Set(await executionDirectories(gatePaths(gate.directory).state));
  const planning: Gate = {
    ...gate,
    executor() {
      throw new GateRefusal('No provider is allowed while preparing a route-check plan.');
    },
  };
  const { run, entry, unacknowledged } = await startedBy(planning, () =>
    gateCommand(planning, { kind: 'go', path: null }, { roles: new Set<string>() })
  );
  if (unacknowledged) {
    const state = await reconcileStart(gate, unacknowledged, 'route_check_plan_reply_lost');
    throw new GateRefusal(
      state === 'unknown'
        ? 'The route-check plan start could not be reconciled. Restart serve with a new isolated gate database before continuing.'
        : `The route-check plan reply was lost (${state}); no provider was permitted. Retry route-check.`
    );
  }
  if (!entry?.workflow)
    throw new GateRefusal(
      `A fresh route-check plan could not be prepared (exit ${run.code}). Run the gate account setup first.`
    );
  try {
    if (run.stopped !== 'the role scout')
      throw new GateRefusal(
        `Route-check planning stopped unexpectedly (exit ${run.code}, stopped ${run.stopped ?? 'none'}). The check was not run.`
      );
    if ((await executionDirectories(gatePaths(gate.directory).state)).some((directory) => !before.has(directory)))
      throw new GateRefusal('Route-check planning unexpectedly created a provider execution. The check was not run.');
    return entry.invocationId;
  } finally {
    // An acknowledged plan must be settled even when preparation was interrupted or a guard refused it.
    await closeAttempt(gate, entry.invocationId, 'route_check_plan_only');
  }
}

/** In a result's detail: the start may have been applied by the service, and the gate cannot go on. */
export const unacknowledgedStart = 'the start was sent and not acknowledged';
/**
 * Settles a start that was sent and not acknowledged, by asking the service for the account's latest
 * workflow. `applied`: it is this invocation's, so the start took effect; the attempt is adopted and closed.
 * `not_applied`: the service has no workflow for this invocation, so nothing started. `unknown`: the service
 * could not be asked, or the attempt it holds could not be closed.
 */
async function reconcileStart(
  gate: Gate,
  entry: Journaled,
  reason = 'evaluation_start_reply_lost'
): Promise<'applied' | 'not_applied' | 'unknown'> {
  const signal = settling(gate);
  try {
    const { account } = await gateJournal(gate);
    const service = new LaunchService(LOCAL_DEVELOPMENT, gate.options.httpClient);
    const latest = (await service.call('latestWorkflow', {}, undefined, account.receipt!, signal)).workflow;
    if (latest?.invocationId !== entry.invocationId) return 'not_applied';
    await (await sessionOf(gate, entry.invocationId, entry.workerId)).adopt(latest);
    // The start granted its lease to the worker that sent it, and nothing gave it back.
    await closeAttempt(gate, entry.invocationId, reason, entry.workerId);
    return 'applied';
  } catch {
    return 'unknown';
  }
}
/**
 * A session on one of this gate's invocations. `workerId` is given only for an attempt whose start lease
 * may still be held (a start whose reply was lost): the service takes a close from the worker it leased to.
 */
async function sessionOf(gate: Gate, invocationId: string, workerId: string = randomUUID()) {
  const { account, journal } = await gateJournal(gate);
  const service = new LaunchService(LOCAL_DEVELOPMENT, gate.options.httpClient);
  return new LaunchSession(journal, service, account.accountId, account.receipt!, invocationId, workerId);
}
const terminal = (status: string) => status === 'completed' || status === 'closed';
/**
 * The signal for what follows a command: reading what it left, and closing its attempt. An interrupt ends
 * the gate's commands, not these: an attempt left open would refuse every later start (and the client's own
 * `resume` would continue it past the gate's guard), and a target left unrecorded would be run and paid for
 * again. After an interrupt they run under a short deadline of their own.
 */
const settling = (gate: Gate) => (gate.signal.aborted ? AbortSignal.timeout(30_000) : gate.signal);
/**
 * Closes one attempt of this gate if it is still open, so that the next one can start and no further model
 * works on it. The close names a task that has not settled; a late receipt for it is evidence only.
 */
export async function closeAttempt(
  gate: Gate,
  invocationId: string,
  reason: string,
  workerId?: string
): Promise<'closed' | 'already_ended'> {
  const signal = settling(gate);
  const session = await sessionOf(gate, invocationId, workerId);
  const workflow = await session.refresh(signal);
  if (terminal(workflow.status)) return 'already_ended';
  const named =
    workflow.tasks.findLast((task) => !['returned', 'failed', 'closed'].includes(task.state)) ?? workflow.tasks.at(-1);
  if (!named) throw new GateRefusal('The open attempt has no task to close it by.');
  await decisions.closeAttempt(
    { session, clientVersion: '0.0.0-live-gate' },
    await session.task(named.id, signal),
    reason,
    signal
  );
  return 'closed';
}
/** The executions of an attempt that reached a provider adapter, as the journal has them now. */
async function dispatched(gate: Gate, invocationId: string) {
  const entry = (await gateJournal(gate)).invocations.find((value) => value.invocationId === invocationId);
  return entry?.executions.filter((execution) => execution.dispatch !== null) ?? [];
}

/**
 * The verdict of an execution's retained, validated output, or null, and whether it has a known_result lead. The
 * output is in the directory of the session that produced it: the execution's own, or the last started repair
 * request's (R1c).
 */
async function retainedScreen(
  root: string,
  execution: Journaled['executions'][number]
): Promise<{ verdict: Verdict | null; knownResult: boolean }> {
  if (!execution.outputFile) return { verdict: null, knownResult: false };
  const repair = execution.requests.findLast((request) => request.kind === 'repair' && request.started);
  const directory = path.join(
    root,
    repair ? repairExecutionId(execution.clientExecutionId, repair.index) : execution.clientExecutionId
  );
  const output = (await readReceipt(directory))?.research?.output;
  return {
    verdict: verdicts.find((value) => value === output?.verdict) ?? null,
    knownResult: restsOnKnownResult(output),
  };
}
/** Whether a screen's output reports a prior resolution resting on a known result alone (go-v2.64). */
export function restsOnKnownResult(output: unknown): boolean {
  const value = output as
    | { verdict?: unknown; retrieval?: { materialLeads?: { disposition?: unknown }[] } }
    | null
    | undefined;
  const leads = value?.retrieval?.materialLeads ?? [];
  return (
    value?.verdict === 'prior_resolution_found' &&
    leads.some((lead) => lead.disposition === 'known_result') &&
    !leads.some((lead) => lead.disposition === 'prior_resolution')
  );
}
/**
 * Runs one evaluation target through the real `target` flow on the account's screen route: the resolver,
 * the confirmation, and the prior-resolution screen (with its one re-screen when incomplete). The guard stops
 * the attempt before any other role, and the attempt is closed.
 */
export async function evaluateTarget(
  gate: Gate,
  target: EvaluationTarget,
  route: 'openai' | 'anthropic'
): Promise<EvaluationResult> {
  let asked = false;
  const { run, entry, unacknowledged } = await startedBy(gate, () =>
    gateCommand(
      gate,
      { kind: 'target' },
      {
        roles: screenRoles,
        prompts: {
          // The text is given once; a resolver that asks again gets no second text and the attempt waits.
          targetText: async () => (asked ? null : ((asked = true), target.text)),
          confirmTarget: async (resolved) => (resolved ? 'confirm' : 'withdraw'),
          restartOrWithdraw: async () => 'withdraw',
        },
      }
    )
  );
  const why = [`exit ${run.code}`, ...(run.stopped && !run.stopped.startsWith('the role ') ? [run.stopped] : [])];
  const result: EvaluationResult = {
    format: 'screen-evaluation-result-v2',
    targetId: target.id,
    route,
    end: 'not_screened',
    screens: [],
    detail: null,
  };
  const told = () => why.join('; ').slice(0, 300);
  if (!entry) {
    // No attempt is known to this client. A start that was sent and not acknowledged (the request failed
    // on its way, or its reply was lost) is settled with the service: an attempt it did start is closed.
    const settled = unacknowledged ? await reconcileStart(gate, unacknowledged) : 'not_applied';
    if (settled === 'applied') why.push('the reply to the start was lost; its attempt was found and closed');
    else if (settled === 'unknown') why.push(unacknowledgedStart);
    else why.push('no attempt was started');
    return { ...result, end: settled === 'not_applied' ? 'not_started' : 'not_screened', detail: told() };
  }
  // From here the target has a result whatever happens, an interrupt included: its attempt started, so it
  // is recorded, and it is not run (and paid for) again.
  if (gate.signal.aborted) why.push('interrupted');
  const signal = settling(gate);
  let read = false;
  let unrun = 0;
  try {
    const session = await sessionOf(gate, entry.invocationId);
    const workflow = await session.refresh(signal);
    const { account } = await gateJournal(gate);
    const root = path.join(
      path.dirname(launchJournalRoot(gate.env)),
      'launch-work',
      account.accountId,
      entry.invocationId,
      'executions'
    );
    const executions = (await gateJournal(gate)).invocations.find(
      (value) => value.invocationId === entry.invocationId
    )!.executions;
    // A screen is a prior-resolution task and its automatic retry: the retry names the task it retries.
    const screens: { tasks: string[] }[] = [];
    // Task projections can tie on timestamps. The selection records the actual screen/retry order.
    const ordered = workflow.selection?.taskIds ?? [];
    const headers = workflow.tasks.filter((task) => task.role === 'novelty');
    // go-v2.33 (U1b): an interrupted screen's replacement, held for resume, takes its slot in the selection's order,
    // so the screen that ran is no longer in it. One such screen comes last; more than one has no known order.
    const rank = (id: string) => (ordered.includes(id) ? ordered.indexOf(id) : ordered.length);
    if (headers.filter((task) => !ordered.includes(task.id)).length > 1)
      throw new Error('Screen order is unavailable.');
    headers.sort((a, b) => rank(a.id) - rank(b.id));
    for (const header of headers) {
      const retried = (await session.task(header.id, signal)).retryOfTaskId;
      const screen = retried ? screens.find((value) => value.tasks.includes(retried)) : undefined;
      if (screen) screen.tasks.push(header.id);
      else screens.push({ tasks: [header.id] });
    }
    for (const screen of screens) {
      const ran = executions.filter((execution) => screen.tasks.includes(execution.taskId) && execution.dispatch);
      const provider = ran[0]?.provider;
      // A screen task that no provider ran (the attempt was stopped before it) is not a screen that ran, and what the
      // screens that did run report is not the attempt's whole check (a known result's confirmation that never ran).
      if (provider !== 'openai' && provider !== 'anthropic') {
        unrun++;
        continue;
      }
      const accepted = ran.findLast((execution) => execution.delivered === 'complete');
      const read = accepted ? await retainedScreen(root, accepted) : null;
      result.screens.push({
        provider,
        verdict: read?.verdict ?? null,
        ...(read?.verdict && read.knownResult && { knownResult: true as const }),
      });
      if (!result.screens.at(-1)!.verdict)
        why.push(
          `screen on ${provider}: ${ran.at(-1)?.state ?? 'unknown'}, delivery ${ran.at(-1)?.delivered ?? 'none'}`
        );
    }
    if (unrun) why.push(`${unrun} screen${unrun === 1 ? '' : 's'} of the attempt did not run`);
    read = true;
  } catch (error) {
    // What the attempt left could not be read in full: said by rule, and the screens read so far are kept.
    why.push(`its records could not be read (${error instanceof Error ? error.name : 'error'})`);
  }
  if (!result.screens.length) why.push('no screen ran');
  else {
    // The screen ran on the provider its executions name: the result is evidence about that route.
    result.route = result.screens[0]!.provider;
    result.end =
      read && !unrun && result.screens.every((screen) => screen.verdict !== null) ? 'accepted' : 'not_accepted';
  }
  // Whatever happened, an interrupt included, no model works on this attempt after the screen.
  await closeAttempt(gate, entry.invocationId, 'evaluation_screen_only').catch(() => {
    why.push('the attempt could not be closed');
    if (result.end === 'accepted') result.end = 'not_accepted';
  });
  result.detail = result.end === 'accepted' ? null : told();
  return result;
}
export { EXIT };

// ---------------------------------------------------------------------------------------------------------
// The two recovery checks of the gate (server #50 B06L): a session that expires in the middle of a live task,
// and a provider process killed in the middle of one. Each runs the `target` flow on the screen route only.

export interface RecoveryResult {
  passed: boolean;
  /** What was observed, one fact per line, for the receipt. Never model output. */
  facts: string[];
}
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason as Error);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason as Error);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal.addEventListener('abort', stop, { once: true });
  });
/**
 * The adapter with `during` run while its dispatch is under way. `when` says at what point:
 * `request`, once the harness has named a provider request (Codex's turn has started, Claude Code has
 * answered): the task is then with the provider, past the adapter's own checks and the harness's connection.
 * `session`, once the task's harness has named its session or model: the adapter's readiness probes (which
 * run the same executable) are over and the one harness process left is the task's own, and no model frame
 * need have arrived yet (the kill check: R4 retries only an execution that captured no output).
 * A dispatch that ends without the event never runs `during`.
 * The dispatch's own result is what returns; a failure of `during` is thrown once the dispatch has settled.
 */
const whileRunning = (
  executor: LaunchExecutor,
  when: 'request' | 'session',
  during: () => Promise<void>
): LaunchExecutor => ({
  prepareLaunch: (...args) => executor.prepareLaunch(...args),
  adoptLaunch: (...args) => executor.adoptLaunch(...args),
  cancel: (id) => executor.cancel(id),
  recoverLaunch: (prepared) => executor.recoverLaunch(prepared),
  dispatchLaunch: async (prepared, signal, events) => {
    const action: { settled: Promise<{ failed: unknown } | null> | null } = { settled: null };
    // A failure of the action is held, never left unhandled, and thrown when the dispatch has settled.
    const act = () =>
      (action.settled ??= during().then(
        () => null,
        (failed: unknown) => ({ failed })
      ));
    const running = executor.dispatchLaunch(prepared, signal, async (event, eventSignal) => {
      if (event.kind === 'identity' && (when === 'session' || event.identity.requestId !== null)) void act();
      await events?.(event, eventSignal);
    });
    // The dispatch may fail while `during` is still at work: its failure is reported where it is awaited.
    running.catch(() => {});
    try {
      return await running;
    } finally {
      const outcome = await action.settled;
      if (outcome) throw outcome.failed;
    }
  },
});
/**
 * A session that expires while the first live task's provider is running. Passes when the provider ran to its
 * end all the same, the command said the session ended, and after `login` a `resume` delivered that very
 * output without running a provider again. `expire` ends every session in the disposable database.
 */
export async function sessionExpiryCheck(
  gate: Gate,
  target: EvaluationTarget,
  expire: () => Promise<void>,
  waits: { resumeTries: number; betweenMs: number; beforeResume?: () => Promise<void> } = {
    resumeTries: 8,
    betweenMs: 30_000,
  }
): Promise<RecoveryResult> {
  const facts: string[] = [];
  let asked = false,
    expired = false;
  const {
    run: first,
    entry,
    unacknowledged,
  } = await startedBy(gate, () =>
    gateCommand(
      gate,
      { kind: 'target' },
      {
        roles: screenRoles,
        prompts: { targetText: async () => (asked ? null : ((asked = true), target.text)) },
        wrap: (executor) =>
          whileRunning(executor, 'request', async () => {
            if (expired) return;
            expired = true;
            // The provider is running: the session ends under it.
            await expire();
          }),
      }
    )
  );
  if (!entry) {
    // A start that was sent and not acknowledged is settled with the service, as for an evaluation target.
    const settled = unacknowledged ? await reconcileStart(gate, unacknowledged) : 'not_applied';
    return {
      passed: false,
      facts: [
        `first command: exit ${first.code}; ${settled === 'applied' ? 'the reply to the start was lost; its attempt was found and closed' : settled === 'unknown' ? unacknowledgedStart : 'no attempt was started'}`,
      ],
    };
  }
  try {
    const ran = await dispatched(gate, entry.invocationId);
    const [task] = ran;
    facts.push(
      `first command: exit ${first.code}; provider executions ${ran.length}; first state ${task?.state ?? 'none'}`
    );
    const said =
      /Your sign-in ended\. Finished provider work is saved on this machine\. Run ch login, then ch resume/.test(
        first.output
      );
    facts.push(
      said ? 'the command said the session ended and nothing was lost' : 'the command did not say the session ended'
    );
    const kept = expired && ran.length === 1 && task?.state === 'returned' && task.delivered === null;
    facts.push(
      kept
        ? 'the provider ran to its end and its output is retained, undelivered'
        : 'the output was not retained undelivered'
    );
    const login = await gateCommand(gate, { kind: 'login' });
    facts.push(`login: exit ${login.code}`);
    // The ended command could not give its lease back: `resume` works once that lease has lapsed.
    let delivered = false,
      tries = 0;
    for (; tries < waits.resumeTries && !delivered; tries++) {
      if (tries) await pause(waits.betweenMs, gate.signal);
      await waits.beforeResume?.();
      // The resolver's proposal is not confirmed: the check ends with the target withdrawn, before any screen.
      await gateCommand(
        gate,
        { kind: 'resume' },
        { roles: screenRoles, prompts: { confirmTarget: async () => 'withdraw' } }
      );
      const now = await dispatched(gate, entry.invocationId);
      delivered =
        now.length === 1 && now[0]!.clientExecutionId === task?.clientExecutionId && now[0]!.delivered === 'complete';
    }
    facts.push(
      delivered
        ? `resume delivered the retained output on try ${tries}, with no second provider execution`
        : `resume did not deliver the retained output in ${tries} tries`
    );
    return { passed: first.code === EXIT.setup && said && kept && login.code === EXIT.ok && delivered, facts };
  } finally {
    await closeAttempt(gate, entry.invocationId, 'recovery_check_done').catch(() => {
      facts.push('the attempt could not be closed');
    });
  }
}
/**
 * A provider process killed in the middle of a task, twice. Passes when the first kill settled and the task
 * was retried once (R4), and when after the second kill `resume` offered the restart-or-withdraw decision.
 * `kill` ends the harness process of the execution that has just been dispatched.
 */
export async function killRetryCheck(
  gate: Gate,
  target: EvaluationTarget,
  kill: () => Promise<number>
): Promise<RecoveryResult> {
  const facts: string[] = [];
  let asked = false,
    kills = 0;
  const {
    run: first,
    entry,
    unacknowledged,
  } = await startedBy(gate, () =>
    gateCommand(
      gate,
      { kind: 'target' },
      {
        roles: screenRoles,
        prompts: { targetText: async () => (asked ? null : ((asked = true), target.text)) },
        wrap: (executor) =>
          whileRunning(executor, 'session', async () => {
            if (kills >= 2) return;
            const killed = await kill().catch(() => 0);
            if (killed) kills++;
            facts.push(`dispatch ${kills}: ${killed} harness process${killed === 1 ? '' : 'es'} killed`);
          }),
      }
    )
  );
  if (!entry) {
    // A start that was sent and not acknowledged is settled with the service, as for an evaluation target.
    const settled = unacknowledged ? await reconcileStart(gate, unacknowledged) : 'not_applied';
    return {
      passed: false,
      facts: [
        `first command: exit ${first.code}; ${settled === 'applied' ? 'the reply to the start was lost; its attempt was found and closed' : settled === 'unknown' ? unacknowledgedStart : 'no attempt was started'}`,
      ],
    };
  }
  try {
    const ran = await dispatched(gate, entry.invocationId);
    facts.push(
      `first command: exit ${first.code}; provider executions ${ran.length} (${ran.map((e) => e.state).join(', ')})`
    );
    const retried = kills === 2 && ran.length === 2 && ran[0]!.taskId !== ran[1]!.taskId;
    facts.push(
      retried
        ? 'the first kill settled and the service allocated one retry, which was dispatched (R4)'
        : 'the killed task was not retried exactly once'
    );
    // After the second kill the attempt waits for a decision; `resume` must offer it.
    let offered = false;
    const resumed = await gateCommand(
      gate,
      { kind: 'resume' },
      {
        roles: screenRoles,
        prompts: {
          restartOrWithdraw: async () => {
            offered = true;
            return 'withdraw';
          },
        },
      }
    );
    facts.push(
      `resume: exit ${resumed.code}; ${offered ? 'it offered restart or withdraw, and withdraw was taken' : 'it offered no restart-or-withdraw decision'}`
    );
    const after = await dispatched(gate, entry.invocationId);
    facts.push(`provider executions after resume: ${after.length}`);
    return { passed: retried && offered && after.length === 2, facts };
  } finally {
    const ended = await closeAttempt(gate, entry.invocationId, 'recovery_check_done').catch(() => 'not closed');
    facts.push(`attempt after the check: ${ended === 'closed' ? 'closed by the gate' : ended}`);
  }
}
/** The command lines of the harnesses: the official CLIs live, the synthetic executables in a rehearsal. */
export const harnessPattern = /(^|[\s/])(codex|claude)(\s|$)/;
/**
 * Kills the harness processes this process has started. The adapter starts a supervisor, which starts the
 * harness; the supervisor's command line names the harness too. What is killed is the harness itself: among
 * this process's descendants whose command line matches `harness`, those with no matching descendant of
 * their own. It waits for one to appear, lets it run for `afterMs`, then sends SIGKILL to each, and returns
 * how many it killed. Only descendants of this very process are ever looked at. The adapter's readiness
 * probes run the same executables: the caller acts only once the task's harness has named its session
 * (`whileRunning`, `session`), when those probes are over.
 */
export async function killHarnessChildren(
  harness: RegExp,
  signal: AbortSignal,
  { appearMs = 5_000, afterMs = 0 } = {}
): Promise<number> {
  const children = async () => {
    const { stdout } = await promisify(execFile)('ps', ['-e', '-o', 'pid=,ppid=,args='], {
      maxBuffer: 16 * 1024 * 1024,
    });
    const rows = stdout
      .split('\n')
      .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
      .filter((match): match is RegExpExecArray => !!match)
      .map((match) => ({ pid: Number(match[1]), parent: Number(match[2]), args: match[3]! }));
    const below = (pid: number): typeof rows =>
      rows.filter((row) => row.parent === pid).flatMap((row) => [row, ...below(row.pid)]);
    const matching = below(process.pid).filter((row) => harness.test(row.args));
    // The harness, not what started it: a matching process with no matching process below it.
    return matching.filter((row) => !below(row.pid).some((lower) => harness.test(lower.args))).map((row) => row.pid);
  };
  const deadline = Date.now() + appearMs;
  while (!(await children()).length) {
    if (Date.now() > deadline) return 0;
    await pause(100, signal);
  }
  await pause(afterMs, signal);
  let killed = 0;
  for (const pid of await children())
    try {
      process.kill(pid, 'SIGKILL');
      killed++;
    } catch {
      // It ended by itself in between.
    }
  return killed;
}

export interface PipelineStep {
  output: string;
  error: string | null;
  startReconciliation: 'applied' | 'not_applied' | 'unknown' | null;
  invocationId: string | null;
  status: string | null;
  archive: string | null;
  runId: string | null;
  targetId: string | null;
  code: number;
  stopped: string | null;
}
export interface PipelineReport {
  format: 'pipeline-canary-v1';
  error: string | null;
  evaluationTarget: string;
  passed: boolean;
  failedAt: 'go' | 'evaluation' | 'run' | 'spend' | null;
  spend: (RouteSpend & { roomMicrousd: number }) | null;
  go: PipelineStep;
  evaluation: EvaluationResult | null;
  run: PipelineStep | null;
}
/** Run a fresh invocation and preserve its diagnostic even if a later authority read fails. */
export async function canaryResearchStep(
  gate: Gate,
  command: Parameters<typeof launchCommand>[0],
  reasonPrefix: 'pipeline' | 'long_haul' = 'pipeline'
): Promise<PipelineStep> {
  const value: PipelineStep = {
    invocationId: null,
    status: null,
    archive: null,
    runId: null,
    targetId: null,
    code: EXIT.internal,
    stopped: null,
    output: '',
    error: null,
    startReconciliation: null,
  };
  let ran: GateRun | undefined;
  try {
    const { entry, unacknowledged } = await startedBy(gate, async () => (ran = await gateCommand(gate, command)));
    value.invocationId = entry?.invocationId ?? unacknowledged?.invocationId ?? null;
    if (!entry && unacknowledged) {
      value.startReconciliation = await reconcileStart(
        gate,
        unacknowledged,
        `${reasonPrefix}_${command.kind}_start_reply_lost`
      );
      if (value.startReconciliation === 'unknown') value.error = unacknowledgedStart;
    }
    const workflow = entry ? await (await sessionOf(gate, entry.invocationId)).refresh(settling(gate)) : null;
    value.status = workflow?.status ?? null;
    value.archive = workflow?.archive ?? null;
    value.runId = workflow?.runId ?? null;
    value.targetId = workflow?.selection?.targetId ?? null;
  } catch (error) {
    value.error = error instanceof Error ? error.name : 'unknown error';
  }
  if (ran) {
    value.code = ran.code;
    value.output = ran.output;
    value.stopped = ran.stopped;
  }
  return value;
}
/** An end-to-end workflow check. Live callers must enforce the cheap gate policy and shared spend admission. */
export async function pipelineCanary(gate: Gate, target: EvaluationTarget): Promise<PipelineReport> {
  if (target.label !== 'open') throw new GateRefusal('The pipeline needs a labelled-open evaluation target.');
  const complete = (value: PipelineStep) =>
    value.error === null &&
    value.code === EXIT.ok &&
    value.stopped === null &&
    value.invocationId !== null &&
    value.status === 'completed' &&
    value.archive === 'complete' &&
    value.runId !== null;
  const first = await canaryResearchStep(gate, { kind: 'go', path: null });
  const result: PipelineReport = {
    format: 'pipeline-canary-v1',
    error: first.error,
    spend: null,
    evaluationTarget: target.id,
    passed: false,
    failedAt: 'go',
    go: first,
    evaluation: null,
    run: null,
  };
  if (!complete(first)) return result;
  try {
    result.failedAt = 'evaluation';
    result.evaluation = await evaluateTarget(gate, target, 'openai');
    const resolved = await latestInvocation(gate);
    if (
      result.evaluation.end !== 'accepted' ||
      !result.evaluation.screens.length ||
      result.evaluation.screens.at(-1)?.verdict !== 'check_passed' ||
      !resolved ||
      resolved.invocationId === first.invocationId ||
      !resolved.workflow?.selection
    )
      return result;
    const targetId = resolved.workflow.selection.targetId;
    result.failedAt = 'run';
    result.run = await canaryResearchStep(gate, { kind: 'run', target: targetId, fresh: false });
    result.passed =
      complete(result.run) && result.run.targetId === targetId && result.run.invocationId !== first.invocationId;
    result.error = result.run.error;
    if (result.passed) result.failedAt = null;
    return result;
  } catch (error) {
    result.error = error instanceof Error ? error.name : 'unknown error';
    return result;
  }
}

/** Final usage, including the last execution, governs whether the check may publish a passing report. */
export function finishPipelineReport(report: PipelineReport, spend: RouteSpend, roomMicrousd: number): PipelineReport {
  const counted = spend.measured && spend.microusd <= roomMicrousd;
  return {
    ...report,
    spend: { ...spend, roomMicrousd },
    passed: report.passed && counted,
    failedAt: report.passed && !counted ? 'spend' : report.failedAt,
  };
}
