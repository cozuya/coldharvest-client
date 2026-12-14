// Issue 28 B05: an application-owned, read-only budget status surface for go-v1.6 computed native solves.
// The solver may read it (server-acknowledged guidance names COLDHARVEST_BUDGET_STATUS); it never changes a
// limit. Writing it is the only thing a recorded `task-budget-v1` observation claims: `delivery: status_file`
// says the file was updated, not that the model read it.
//
// Location: a fresh unguessable directory under `<real /tmp>/coldharvest-<uid>-status`. That parent is outside
// every command-writable tree and every denied sandbox parent, so both native sandboxes inherit read-only
// access, while neither can write there. The parent is mode 0300 (owner write+search, no read), so a lane
// cannot list it to discover another lane's directory; each lane learns only its own path.
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {
  budgetObservationSchema,
  budgetObservationV2Schema,
  budgetObservationV3Schema,
  commandAllowanceAdvice,
  commandReserves,
  fileBudgetAdvice,
  fileBudgetReserves,
  type BudgetObservation,
  type ExecutionProfile,
} from '@coldharvest/contracts/go-v1';
import { ProviderError } from './types.ts';
import { commandAllowanceProfile, compactProfile, fileBudgetProfile } from './profile-format.ts';

export function budgetStatusRoot(): string {
  let base = '/tmp';
  try {
    base = realpathSync(base);
  } catch {}
  return path.join(base, `coldharvest-${process.getuid?.() ?? 'user'}-status`);
}

const minute = 60_000;
// Advisory thresholds. Checkpoint early enough to write reports before the hard stop; stop leaves only
// time to return the compact result. Neither delays or extends the authoritative limit.
export function budgetAdvice(
  remainingMs: number,
  deadlineMs: number,
  fileLimit: number | null,
  availableFiles: number | null
): BudgetObservation['advice'] {
  if (remainingMs <= 10 * minute || (fileLimit !== null && availableFiles !== null && availableFiles <= 8))
    return 'stop';
  if (
    remainingMs <= Math.max(30 * minute, deadlineMs / 10) ||
    (fileLimit !== null && availableFiles !== null && availableFiles <= Math.max(16, Math.floor(fileLimit / 10)))
  )
    return 'checkpoint';
  return 'continue';
}

const adviceRank = { continue: 0, checkpoint: 1, stop: 2 } as const;
/** The stronger of two advices: reserves can only raise the time/headroom advice, never lower it. */
const stronger = (a: BudgetObservation['advice'], b: BudgetObservation['advice']) =>
  adviceRank[a] >= adviceRank[b] ? a : b;

const recordedSamples = 16;
export class BudgetStatus {
  readonly file: string;
  private readonly directory: string;
  private readonly deadlineMs: number;
  // The hard stop actually scheduled: the pinned deadline or a shorter explicit operator cap.
  private readonly effectiveDeadlineMs: number;
  private readonly fileLimit: number | null;
  // go-v1.8 (#46): a file-budget profile reports task-budget-v2 with its reserves; v4 keeps task-budget-v1.
  private readonly fileBudget: boolean;
  // go-v1.9 (#48): a command-allowance profile reports task-budget-v3 (also command starts and reserves).
  private readonly commandLimit: number | null;
  private readonly recorded: BudgetObservation[] = [];
  private latest: BudgetObservation | null = null;
  private writing: Promise<void> = Promise.resolve();
  private closed = false;

  private constructor(directory: string, profile: ExecutionProfile, effectiveDeadlineMs: number) {
    this.directory = directory;
    this.file = path.join(directory, 'status.json');
    this.deadlineMs = profile.limits.deadlineMs;
    this.effectiveDeadlineMs = Math.max(1, Math.min(effectiveDeadlineMs, this.deadlineMs));
    this.fileLimit = 'computation' in profile ? (profile.computation?.limits.maxFiles ?? null) : null;
    this.fileBudget = fileBudgetProfile(profile);
    this.commandLimit =
      commandAllowanceProfile(profile) && profile.computation ? profile.computation.limits.maxCommands : null;
  }

  /** Only go-v1.6 computed native solves get a status surface. */
  static applies(profile: ExecutionProfile | undefined): boolean {
    return !!profile && compactProfile(profile) && profile.role === 'solve' && !!profile.computation;
  }

  static async create(
    profile: ExecutionProfile,
    root = budgetStatusRoot(),
    effectiveDeadlineMs = profile.limits.deadlineMs
  ): Promise<BudgetStatus> {
    try {
      await fs.mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
      const info = await fs.lstat(root);
      if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.())
        throw new Error('unsafe status root');
      // No read bit: lanes can reach their own directory but cannot enumerate others.
      if ((info.mode & 0o777) !== 0o300) await fs.chmod(root, 0o300);
      const directory = path.join(root, randomBytes(16).toString('hex'));
      await fs.mkdir(directory, { mode: 0o700 });
      return new BudgetStatus(directory, profile, effectiveDeadlineMs);
    } catch {
      throw new ProviderError('storage');
    }
  }

  /**
   * Write one observation. `observedFiles` counts every non-directory entry in every writable tree,
   * including runtime overhead; an incomplete inventory promises no headroom. Returns the recorded
   * observation only when the status file was actually replaced.
   */
  async write(
    elapsedMs: number,
    inventory: { files: number; complete: boolean } | null,
    record: boolean,
    // go-v1.9: command starts observed so far (a lower bound; every command and every nonempty input write).
    commands: number | null = null
  ): Promise<BudgetObservation | null> {
    // Advice and the model-visible remaining time follow the hard stop actually scheduled; the recorded
    // observation keeps the pinned deadline its contract binds (remainingMs = deadlineMs - elapsedMs).
    const remainingMs = Math.max(0, this.effectiveDeadlineMs - elapsedMs);
    const observedFiles = this.fileLimit === null || !inventory ? null : inventory.files;
    const inventoryComplete = observedFiles !== null && inventory!.complete;
    const availableFiles =
      this.fileLimit !== null && observedFiles !== null && inventoryComplete
        ? Math.max(0, this.fileLimit - observedFiles)
        : null;
    const timed = budgetAdvice(remainingMs, this.effectiveDeadlineMs, this.fileLimit, availableFiles);
    const fields = {
      observedAt: new Date().toISOString(),
      elapsedMs: Math.max(0, Math.round(elapsedMs)),
      deadlineMs: this.deadlineMs,
      remainingMs: Math.max(0, this.deadlineMs - Math.max(0, Math.round(elapsedMs))),
      fileLimit: this.fileLimit,
      observedFiles,
      inventoryComplete,
      availableFiles,
      delivery: 'status_file' as const,
      diagnostics: null,
    };
    // An observed count is a lower bound even when the inventory is incomplete, so the reserves always apply to it.
    const fileAdvice =
      this.fileLimit !== null && observedFiles !== null
        ? stronger(timed, fileBudgetAdvice(this.fileLimit, observedFiles))
        : timed;
    const observedCommands = this.commandLimit === null ? null : commands;
    const observation: BudgetObservation =
      this.commandLimit !== null
        ? budgetObservationV3Schema.parse({
            format: 'task-budget-v3',
            ...fields,
            reserves: this.fileLimit === null ? null : fileBudgetReserves(this.fileLimit),
            commandLimit: this.commandLimit,
            observedCommands,
            availableCommands: observedCommands === null ? null : Math.max(0, this.commandLimit - observedCommands),
            commandReserves: commandReserves(this.commandLimit),
            // Advice is at least what the file and the command reserves require; time may raise it, never lower it.
            advice:
              observedCommands === null
                ? fileAdvice
                : stronger(fileAdvice, commandAllowanceAdvice(this.commandLimit, observedCommands)),
          })
        : this.fileBudget
          ? budgetObservationV2Schema.parse({
              format: 'task-budget-v2',
              ...fields,
              reserves: this.fileLimit === null ? null : fileBudgetReserves(this.fileLimit),
              advice:
                this.fileLimit !== null && observedFiles !== null
                  ? stronger(timed, fileBudgetAdvice(this.fileLimit, observedFiles))
                  : timed,
            })
          : budgetObservationSchema.parse({ format: 'task-budget-v1', ...fields, advice: timed });
    // Serialize writes, but never let one failed write block later ones: the next write retries.
    const written = (this.writing = this.writing
      .catch(() => {})
      .then(async () => {
        if (this.closed) throw new Error('closed');
        const { delivery: _delivery, diagnostics: _diagnostics, format: _format, ...visible } = observation;
        const text =
          JSON.stringify({
            // The v2 status file also states the reserves (checkpointAt, finalizeAt) of the pinned live limit; v3 also
            // the command allowance, the observed command starts and their reserves.
            format:
              this.commandLimit !== null
                ? 'coldharvest-budget-status-v3'
                : this.fileBudget
                  ? 'coldharvest-budget-status-v2'
                  : 'coldharvest-budget-status-v1',
            ...visible,
            deadlineMs: this.effectiveDeadlineMs,
            remainingMs: Math.max(0, this.effectiveDeadlineMs - visible.elapsedMs),
            note:
              this.commandLimit !== null
                ? 'Advisory only. The hard time, file and command limits still end the attempt; nothing here extends or resets them.'
                : 'Advisory only. The hard time and file limits still end the attempt; nothing here extends them.',
          }) + '\n';
        const temporary = path.join(this.directory, `.status-${randomBytes(4).toString('hex')}`);
        await fs.writeFile(temporary, text, { mode: 0o600, flag: 'wx' });
        await fs.rename(temporary, this.file);
      }));
    try {
      await written;
    } catch {
      return null;
    }
    if (record) {
      this.recordSample(observation);
      this.latest = observation;
    }
    return observation;
  }

  // Bounded selection for the execution control: the first delivered observation, every advice change and
  // the most recent one. Each is a delivered status write; the full history is not retained.
  private recordSample(observation: BudgetObservation): void {
    const last = this.recorded.at(-1);
    if (!last || last.advice !== observation.advice) {
      if (this.recorded.length < recordedSamples - 1) this.recorded.push(observation);
      return;
    }
  }

  samples(): BudgetObservation[] {
    const latest = this.latest;
    return latest && !this.recorded.includes(latest) ? [...this.recorded, latest] : [...this.recorded];
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.writing.catch(() => {});
    await fs.rm(this.directory, { recursive: true, force: true }).catch(() => {});
  }
}
