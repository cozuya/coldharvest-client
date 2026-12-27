import type { StoredInvocation } from './journal.ts';
import type { LaunchWorkflow } from './session.ts';

export interface OpenRun {
  slot: number;
  workflow: LaunchWorkflow;
}

export function slotQuery(slot: number) {
  return slot === 1 ? {} : { slot: String(slot) };
}

/** The server can only replace a terminal workflow once its archive is complete. */
export async function runSlots(
  limit: number,
  latest: (slot: number) => Promise<LaunchWorkflow | null>,
  readable = limit
): Promise<{ open: OpenRun[]; finished: OpenRun[]; free: number | null }> {
  const open: OpenRun[] = [];
  const finished: OpenRun[] = [];
  let free: number | null = null;
  const scan = async (first: number, last: number) => {
    // Bound network concurrency while keeping slot order independent of reply order.
    for (let from = first; from <= last; from += 3) {
      const slots = Array.from({ length: Math.min(3, last - from + 1) }, (_, i) => from + i);
      const rows = await Promise.all(slots.map(async (slot) => ({ slot, workflow: await latest(slot) })));
      for (const { slot, workflow } of rows) {
        if (!workflow || (['closed', 'completed'].includes(workflow.status) && workflow.archive === 'complete')) {
          if (slot <= limit) free ??= slot;
          if (workflow) finished.push({ slot, workflow });
        } else open.push({ slot, workflow });
      }
    }
  };
  await scan(1, limit);
  // A demoted account may still have open runs above today's start limit.
  if (free !== null && readable > limit) await scan(limit + 1, readable);
  return { open, finished, free: open.length >= limit ? null : free };
}

export function resumeRuns(
  { open, finished }: Awaited<ReturnType<typeof runSlots>>,
  invocations: readonly StoredInvocation[],
  serverTime: string
) {
  const local = new Map(invocations.map((entry) => [entry.invocationId, entry]));
  const runs = open.filter(({ workflow }) => {
    if (open.length === 1 || !workflow.lease || Date.parse(workflow.lease.expiresAt) <= Date.parse(serverTime))
      return true;
    // An accepted start can still hold its original lease when its reply was lost.
    return local.get(workflow.invocationId)?.workflow === null;
  });
  for (const run of finished) {
    // A lost final reply leaves the local attempt unfinished even after the server archived it.
    const entry = local.get(run.workflow.invocationId);
    if (
      entry &&
      !('archived' in entry) &&
      (entry.workflow?.archive !== 'complete' ||
        (entry.checksHandled === false && run.workflow.closeReason === 'research_complete') ||
        entry.operations.some((op) => op.state === 'pending') ||
        entry.executions.some((execution) => execution.dispatch && !execution.delivered) ||
        entry.uploads.some((upload) => !upload.finalized))
    )
      runs.push(run);
  }
  return runs.sort((a, b) => a.slot - b.slot);
}

export function runLabel({ slot, workflow }: OpenRun) {
  return `Slot ${slot} · ${workflow.command} · ${workflow.status} · ${workflow.runId ?? workflow.id}`;
}
