import { setTimeout as delay } from 'node:timers/promises';
import { researchFixture } from './research.mts';
import { ready } from './resume-fixture.mts';
import { CONTRIBUTION_VERSION, BYOK_VERSION } from '../../src/workflow/readiness.ts';
import { startGo } from '../../src/workflow/entry.ts';
import { ResearchSession } from '../../src/workflow/session.ts';

export type Provider = 'openai' | 'anthropic';
export async function start(f: any, fixture: Awaited<ReturnType<typeof researchFixture>>, provider: Provider) {
  const setup = await ready(f, fixture, true);
  await setup.accounts.setup(
    (await setup.accounts.active())!,
    { modes: { openai: 'api_key', anthropic: 'api_key' }, defaultProvider: provider },
    { openai: 'sk-SYNTHETIC-ROUND-abcdef012345', anthropic: 'sk-SYNTHETIC-ROUND-abcdef012345' },
    { contribution: CONTRIBUTION_VERSION, byok: BYOK_VERSION }
  );
  const entry = await startGo(
    setup.accounts,
    setup.journal,
    f.service,
    (await setup.accounts.active())!,
    fixture.context.version,
    f.scratch,
    null,
    f.signal
  );
  const session = new ResearchSession(
    setup.journal,
    f.service,
    setup.account.accountId,
    setup.account.receipt!,
    entry.invocationId,
    entry.workerId
  );
  return { ...setup, session };
}
export async function until(check: () => Promise<boolean>, signal: AbortSignal) {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
  while (!(await check())) await delay(10, undefined, { signal: bounded });
}
