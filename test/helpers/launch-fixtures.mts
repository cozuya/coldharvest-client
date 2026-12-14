// Synthetic go-v2 values for unit tests. No research content.
import { randomUUID } from 'node:crypto';
import { workflowSchema } from '@coldharvest/contracts/go-v2';
import type { z } from 'zod';

export const sha = (digit: string) => digit.repeat(64);
export function workflowFixture(patch: Partial<z.input<typeof workflowSchema>> = {}) {
  return workflowSchema.parse({
    id: randomUUID(),
    invocationId: randomUUID(),
    revision: 1,
    command: 'go',
    plan: { id: randomUUID(), sha256: sha('a'), byteLength: 10 },
    phase: 'searching',
    status: 'active',
    lease: { workerId: randomUUID(), generation: 1, expiresAt: '2026-11-10T00:01:30.000Z' },
    pauseReason: null,
    cycles: { consumed: 1, allowed: 3 },
    selection: null,
    ranked: null,
    calls: {
      dispatches: 0,
      byRole: {
        scout: 0,
        quick_screen: 0,
        novelty: 0,
        target_resolution: 0,
        solve_preparation: 0,
        solve: 0,
        critique: 0,
      },
    },
    proposal: null,
    targetCard: null,
    runId: null,
    tasks: [],
    results: [],
    recovery: 'none',
    archive: 'pending',
    closeReason: null,
    ...patch,
  });
}
