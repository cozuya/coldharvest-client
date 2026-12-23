// #156: attempts this machine solved under the local-development profile, brought into a release profile so they can
// be verified and published from it. The local-development state is only read: every file is copied, never moved.
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { publishImmutable } from '../persistence/atomic-file.ts';
import { privateDirectory } from '../providers/storage.ts';
import { PromptCancelled, type LocalUi } from '../ui/local.ts';
import { sanitizeTerminalText } from '../text.ts';
import { NoveltyIndexError } from './novelty-index.ts';
import {
  LaunchJournal,
  LaunchJournalError,
  launchJournalRoot,
  type LaunchInvocation,
  type StoredInvocation,
} from './journal.ts';
import { LaunchServiceError, type LaunchService } from './service.ts';
import { verificationJournalStartSchema } from './verification-delivery.ts';

/** The local-development profile's state folder beside a release profile's (both under the same state home). */
export function developmentStateRoot(env: Readonly<NodeJS.ProcessEnv>) {
  return path.dirname(launchJournalRoot(env));
}

export type AdoptionOptions = {
  /** The local-development state folder that is read. */
  source: string;
  /** The release profile's state folder that receives the copies. */
  target: string;
  /** The run indexes' publication receipts: the local-development build's, read, and this profile's, written. */
  receipts: { source: string; target: string };
  accountId: string;
  journal: LaunchJournal;
  service: Pick<LaunchService, 'call'>;
  receipt: string;
  ui: Pick<LocalUi, 'line' | 'confirm'>;
  commandName: string;
  signal: AbortSignal;
  /** Whether private files may be written below these folders (WSL: not on a Windows drive). */
  storageAllowed?: (locations: readonly string[]) => Promise<boolean>;
};

export type AdoptionSummary = {
  adopted: number;
  notFound: number;
  /** Starts with no attempt recorded on this machine: refused, or never answered. */
  noAttempt: number;
  stillOpen: number;
  /** Held by the service but not recordable here as it stands (a saved record this client cannot read back). */
  unreadable: number;
};

const markerName = 'adoption-local-development.json';
// What was declined (asked again only with a new attempt), what was left behind (never offered again), and which
// publication recovery journals were copied (never copied again once this profile has resolved and retired them).
const marker = z.strictObject({
  version: z.literal(1),
  declined: z.array(z.string().uuid()),
  leftBehind: z.array(z.string().uuid()),
  recoveryCopied: z.array(z.string()),
  // The accounts whose run index still owes a refresh: one is added before an attempt is recorded and removed once
  // that account's index has taken the adopted attempts in, so an adoption or refresh that stops partway is finished
  // by a later command of the same account.
  indexPending: z.array(z.string().uuid()),
});
type Marker = z.infer<typeof marker>;
const finishedRecord = z.object({ id: z.string().uuid() });
const maxRecordBytes = 1024 * 1024;
const recoveryName = /^publication-git-[A-Za-z0-9]+$/u;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** A small JSON record, or null when it is absent or not a regular file of the expected shape. */
async function readSmallJson<T>(file: string, schema: z.ZodType<T>, privateOnly = false): Promise<T | null> {
  let info;
  try {
    info = await fs.lstat(file);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  if (!info.isFile() || info.size > maxRecordBytes) return null;
  // The verification reader refuses a record others can read, so such a check is not copied.
  if (privateOnly && info.mode & 0o077) return null;
  const text = await fs.readFile(file, 'utf8');
  try {
    return (await schema.safeParseAsync(JSON.parse(text))).data ?? null;
  } catch {
    return null;
  }
}

/** Whether `directory` is a real folder; an absent one is not, and any other failure to look is an error. */
async function realDirectory(directory: string) {
  try {
    const info = await fs.lstat(directory);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

async function entriesOf(directory: string) {
  try {
    return await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

/**
 * Copies `from` to `to` once: into a private hidden staging folder beside it (outside every reader's `verify-*` or
 * `publication-git-*` names), then renamed into place, so `to` is either absent or whole. A `to` that exists was
 * copied before and is kept as it is.
 */
async function copyOnce(from: string, to: string) {
  if (!(await realDirectory(from))) return false;
  try {
    await fs.lstat(to);
    return false;
  } catch (error) {
    if (!missing(error)) throw error;
  }
  await privateDirectory(path.dirname(to), true);
  const staging = path.join(path.dirname(to), '.adopting-' + randomUUID());
  try {
    // Links (a Lean scratch folder's runtime links) are copied as links: the copy stays on this machine.
    await fs.cp(from, staging, {
      recursive: true,
      errorOnExist: true,
      force: false,
      verbatimSymlinks: true,
      preserveTimestamps: true,
    });
    await fs.chmod(staging, 0o700);
    await fs.rename(staging, to);
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true });
    throw error;
  }
  return true;
}

/** The delivered verification journals of the local-development profile, by the attempt each checked. */
async function deliveredChecks(root: string) {
  const byAttempt = new Map<string, string[]>();
  for (const item of await entriesOf(root)) {
    if (!item.isDirectory() || !item.name.startsWith('verify-')) continue;
    const directory = path.join(root, item.name);
    // Only a check delivered to the service is copied: an unfinished one would be continued here. Its start must be
    // one this client reads back, or the copy would stop every later verification of the account.
    if (!(await readSmallJson(path.join(directory, 'published.json'), finishedRecord, true))) continue;
    const start = await readSmallJson(path.join(directory, 'start.json'), verificationJournalStartSchema, true);
    if (!start) continue;
    byAttempt.set(start.attemptId, [...(byAttempt.get(start.attemptId) ?? []), item.name]);
  }
  return byAttempt;
}

async function readMarker(target: string): Promise<Marker> {
  return (
    (await readSmallJson(path.join(target, markerName), marker)) ?? {
      version: 1,
      declined: [],
      leftBehind: [],
      recoveryCopied: [],
      indexPending: [],
    }
  );
}
async function writeMarker(target: string, value: Marker) {
  await privateDirectory(target, true);
  const file = path.join(target, markerName);
  const staging = file + '.' + randomUUID() + '.tmp';
  await fs.writeFile(staging, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  await fs.rename(staging, file);
}

/** The local-development build's retained publication receipts for one attempt, copied unchanged. */
async function copyReceipts(receipts: AdoptionOptions['receipts'], accountId: string, attemptId: string) {
  const prefix = accountId + '.' + attemptId + '.';
  for (const item of await entriesOf(receipts.source)) {
    if (!item.isFile() || !item.name.startsWith(prefix) || !item.name.endsWith('.json')) continue;
    const file = path.join(receipts.source, item.name);
    const info = await fs.lstat(file);
    if (!info.isFile() || info.size > maxRecordBytes) continue;
    await privateDirectory(receipts.target, true);
    await publishImmutable(receipts.target, item.name, await fs.readFile(file));
  }
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * Offers once to bring the attempts this account solved under the local-development profile into this profile, and
 * does so when accepted. An attempt the service does not hold as this account's, or holds still open, is left behind
 * and counted; a start with no recorded attempt has nothing to bring. A declined offer is not repeated for the same
 * attempts. Returns null when nothing was offered or brought.
 *
 * Every file of an attempt is copied before its journal record, which is the commit: an interrupted adoption leaves
 * the attempt to be offered again, never recorded without its evidence, checks, receipts or recovery files.
 */
export async function offerDevelopmentAdoption(options: AdoptionOptions): Promise<AdoptionSummary | null> {
  const { source, target, accountId, journal, service, receipt, ui, signal } = options;
  if (path.resolve(source) === path.resolve(target)) return null;
  const sourceJournal = new LaunchJournal(path.join(source, 'launch-journals'));
  let invocations: StoredInvocation[];
  try {
    ({ invocations } = await sourceJournal.readOnly(accountId));
  } catch (error) {
    await ui.line(
      error instanceof LaunchJournalError && error.reason === 'busy'
        ? 'The local-development journal on this machine has an unfinished write, so its attempts cannot be brought into this profile.'
        : 'The local-development journal on this machine could not be read, so its attempts cannot be brought into this profile.'
    );
    return null;
  }
  if (!invocations.length) return null;
  // A release profile that has never started anything has no journal folder yet.
  const present = new Set(
    (await realDirectory(journal.root))
      ? (await journal.load(accountId)).invocations.map((entry) => entry.invocationId)
      : []
  );
  const remaining = invocations.filter((entry) => !present.has(entry.invocationId));
  const state = await readMarker(target);
  const candidates = remaining.filter((entry) => entry.workflow && !state.leftBehind.includes(entry.invocationId));
  if (!candidates.length) return null;
  if (!candidates.some((entry) => !state.declined.includes(entry.invocationId))) return null;

  const question = `${plural(candidates.length, 'attempt', 'attempts')} this account started under the local-development profile on this machine ${candidates.length === 1 ? 'is' : 'are'} not in this profile. Bring ${candidates.length === 1 ? 'it' : 'them'} here so ${candidates.length === 1 ? 'it' : 'they'} can be verified here? The local-development files are copied and stay as they are.`;
  const answer = await ui.confirm(question, signal);
  if (answer === null) {
    await ui.line(
      `${plural(candidates.length, 'attempt', 'attempts')} started under the local-development profile can be brought into this profile. Run ${options.commandName} verify in a terminal to do it.`
    );
    return null;
  }
  if (!answer) {
    await writeMarker(target, {
      ...state,
      declined: [...new Set([...state.declined, ...candidates.map((entry) => entry.invocationId)])],
    });
    await ui.line('Nothing was brought over. You will be asked again only for attempts not offered before.');
    return null;
  }

  const verification = path.join(target, 'verification', accountId);
  const destinations = [
    journal.root,
    path.join(target, 'launch-work', accountId),
    verification,
    path.join(target, 'publication', accountId),
    options.receipts.target,
  ];
  if (options.storageAllowed && !(await options.storageAllowed(destinations))) return null;
  await privateDirectory(journal.root, true);

  // Unresolved GitHub publications stay unresolved here: their recovery files come over first and keep blocking.
  // Each is copied once; one this profile has since resolved and retired is not brought back.
  const recovery = path.join(source, 'publication', accountId, 'recovery');
  const recoveryCopied = new Set(state.recoveryCopied);
  for (const item of await entriesOf(recovery)) {
    if (!item.isDirectory() || !recoveryName.test(item.name) || recoveryCopied.has(item.name)) continue;
    await copyOnce(path.join(recovery, item.name), path.join(target, 'publication', accountId, 'recovery', item.name));
    recoveryCopied.add(item.name);
  }
  await writeMarker(target, {
    ...state,
    recoveryCopied: [...recoveryCopied],
    indexPending: [...new Set([...state.indexPending, options.accountId])],
  });

  const checks = await deliveredChecks(path.join(source, 'verification', accountId));
  const summary: AdoptionSummary = {
    adopted: 0,
    notFound: 0,
    noAttempt: remaining.filter((entry) => !entry.workflow).length,
    stillOpen: 0,
    unreadable: 0,
  };
  const leftBehind: string[] = [];
  // Attempts whose archive could not be read this time: named, not brought over, and offered again next time.
  const unarchived: { invocationId: string; file: string }[] = [];
  const leave = (local: StoredInvocation, reason: 'notFound' | 'stillOpen' | 'unreadable') => {
    summary[reason]++;
    leftBehind.push(local.invocationId);
  };
  for (const local of [...candidates].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))) {
    signal.throwIfAborted();
    const attemptId = local.workflow!.id;
    let workflow: NonNullable<LaunchInvocation['workflow']>;
    try {
      ({ workflow } = await service.call('getWorkflow', { workflowId: attemptId }, undefined, receipt, signal));
    } catch (error) {
      // Not this account's attempt on this service, whichever way it refuses to say so.
      if (error instanceof LaunchServiceError && (error.code === 'NOT_FOUND' || error.code === 'FORBIDDEN')) {
        leave(local, 'notFound');
        continue;
      }
      throw error;
    }
    if (workflow.id !== attemptId || workflow.invocationId !== local.invocationId) {
      leave(local, 'notFound');
      continue;
    }
    if (workflow.phase !== 'finished') {
      leave(local, 'stillOpen');
      continue;
    }
    // A compacted attempt comes over whole, read back from its archive. One whose archive fails its checks stays, and
    // is offered again once the archive is put back.
    let whole: LaunchInvocation;
    try {
      whole = await sourceJournal.restore(accountId, local);
    } catch (error) {
      if (!(error instanceof LaunchJournalError) || !error.archive) throw error;
      unarchived.push(error.archive);
      continue;
    }
    // An attempt left unfinished here was closed on the service when its data moved: it comes over as the service
    // holds it, closed, and is never continued.
    const entry: LaunchInvocation = {
      ...structuredClone(whole),
      ...(local.workflow!.phase !== 'finished' && { workflow }),
      adoptedFrom: 'local-development',
    };
    await copyOnce(
      path.join(source, 'launch-work', accountId, local.invocationId, 'evidence'),
      path.join(target, 'launch-work', accountId, local.invocationId, 'evidence')
    );
    for (const name of checks.get(attemptId) ?? [])
      await copyOnce(path.join(source, 'verification', accountId, name), path.join(verification, name));
    // A check run without a results folder keeps its checked Lean files in the attempt's private workspace.
    await copyOnce(
      path.join(source, 'verification', accountId, 'own', attemptId),
      path.join(verification, 'own', attemptId)
    );
    // Its publications, so one already published is not offered as unpublished.
    await copyReceipts(options.receipts, accountId, attemptId);
    try {
      if (await journal.adopt(accountId, entry)) summary.adopted++;
    } catch (error) {
      if (!(error instanceof LaunchJournalError) || error.reason !== 'conflict') throw error;
      leave(local, 'unreadable');
    }
  }
  // What was left behind is said once, here, and not offered again.
  await writeMarker(target, {
    version: 1,
    declined: state.declined.filter((id) => !leftBehind.includes(id)),
    leftBehind: [...new Set([...state.leftBehind, ...leftBehind])],
    recoveryCopied: [...recoveryCopied],
    indexPending: [...new Set([...state.indexPending, options.accountId])],
  });

  const lines = [`Brought ${plural(summary.adopted, 'attempt', 'attempts')} over from the local-development profile.`];
  if (summary.notFound)
    lines.push(
      `${plural(summary.notFound, 'attempt was', 'attempts were')} not found on the service as this account's, left behind.`
    );
  if (summary.stillOpen)
    lines.push(`${plural(summary.stillOpen, 'attempt is', 'attempts are')} still open on the service, left behind.`);
  if (summary.unreadable)
    lines.push(
      `${plural(summary.unreadable, 'attempt', 'attempts')} could not be recorded in this profile as saved, left behind.`
    );
  if (summary.noAttempt)
    lines.push(
      `${plural(summary.noAttempt, 'start has', 'starts have')} no attempt recorded on this machine (refused, or never answered) and ${summary.noAttempt === 1 ? 'is' : 'are'} not brought over.`
    );
  for (const line of lines) await ui.line(line);
  for (const { invocationId, file } of unarchived) {
    await ui.line(
      `Attempt ${invocationId} was not brought over: its archived records on this machine are missing or damaged. It is offered again once they are back.`
    );
    await ui.line(`Archived attempt records: ${sanitizeTerminalText(file, { maxLength: 4096 })}`);
  }
  return summary;
}

/**
 * What `verify` and `publish` run first in a release build: the adoption offer (not under `--yes`, which asks
 * nothing), then the run index's refresh for adopted attempts while one is owed. Adoption is optional: its failure
 * is said and the command goes on, except a cancelled prompt or an aborted command, which stop it.
 */
export async function adoptBeforeCommand(
  options: AdoptionOptions & {
    yes: boolean;
    /** Takes the adopted attempts into the run index, refusing a damaged index. */
    refreshIndex(): Promise<void>;
  }
) {
  const { ui, signal } = options;
  const stopping = (error: unknown) => error instanceof PromptCancelled || signal.aborted;
  if (!options.yes)
    try {
      await offerDevelopmentAdoption(options);
    } catch (error) {
      if (stopping(error)) throw error;
      await ui.line(
        'Bringing the local-development attempts over did not finish; what was copied is kept and the rest is offered again next time. ' +
          (error instanceof Error ? sanitizeTerminalText(error.message) : '')
      );
    }
  const state = await readMarker(options.target).catch(() => null);
  if (!state?.indexPending.includes(options.accountId)) return;
  try {
    await options.refreshIndex();
  } catch (error) {
    if (stopping(error)) throw error;
    await ui.line(
      error instanceof NoveltyIndexError && error.reason === 'corrupt'
        ? `The run index is damaged, so the attempts brought from the local-development profile are not listed yet. Run ${options.commandName} sync to repair it.`
        : 'The run index could not take in the attempts brought from the local-development profile yet; it is tried again next time.'
    );
    return;
  }
  // Read again: the refresh is what is recorded, not the state before it. A record that cannot be written leaves the
  // refresh owed, and it is repeated next time.
  try {
    const current = await readMarker(options.target);
    await writeMarker(options.target, {
      ...current,
      indexPending: current.indexPending.filter((account) => account !== options.accountId),
    });
  } catch (error) {
    if (stopping(error)) throw error;
  }
}
