// Ctrl+C (SIGINT) and SIGTERM handling for cancellable work. Only while such work runs does the first
// signal become an abort of its AbortSignal, letting the command stop its request and finish its
// screen with exit status 130. A second signal exits immediately. Outside cancellable work Node's
// default applies, so every other command stops at once as usual.
import { EXIT } from './exit-codes.ts';

// A forced exit may interrupt research immediately, but must let a journal transaction release
// its on-disk lock first. The normal first interrupt still aborts requests immediately.
const journalWrites = new Set<Promise<unknown>>();
export async function protectJournalWrite<T>(work: () => Promise<T>): Promise<T> {
  const write = work();
  journalWrites.add(write);
  try {
    return await write;
  } finally {
    journalWrites.delete(write);
  }
}
async function drainJournalWrites() {
  while (journalWrites.size) await Promise.allSettled([...journalWrites]);
}
let forcing = 0;
/**
 * 0.1.29: a forced exit is waiting for journal writes. A save still waiting for another command's lock gives up
 * (it has written nothing), so the second interrupt never waits out the journal's long lock wait.
 */
export const forcedExitPending = () => forcing > 0;
let interrupted: number | null = null;
/** 0.1.29: when the running cancellable work was first interrupted (`performance.now()`), or null. */
export const interruptedSince = () => interrupted;

export async function withInterrupt<T>(
  work: (signal: AbortSignal) => Promise<T>,
  { exit = (code: number): never => process.exit(code) }: { exit?: (code: number) => never } = {}
): Promise<T> {
  const controller = new AbortController();
  let exiting = false;
  const onSignal = () => {
    if (controller.signal.aborted) {
      if (!journalWrites.size) return exit(EXIT.interrupted);
      if (!exiting) {
        exiting = true;
        forcing++;
        void drainJournalWrites()
          .then(() => exit(EXIT.interrupted))
          .finally(() => forcing--);
      }
      return;
    }
    interrupted ??= performance.now();
    controller.abort();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    return await work(controller.signal);
  } finally {
    if (controller.signal.aborted) await drainJournalWrites();
    interrupted = null;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}
