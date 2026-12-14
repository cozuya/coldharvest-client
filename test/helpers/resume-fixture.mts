import { ArchivedQuotaResponse } from './legacy-capture.mts';
import { researchFixture } from '../helpers/research.mts';
import { Accounts, accountFile } from '../../src/persistence/accounts.ts';
import { login, startGo } from '../../src/workflow/entry.ts';
import { CONTRIBUTION_VERSION, BYOK_VERSION } from '../../src/workflow/readiness.ts';
import { Journal, journalRoot } from '../../src/persistence/journal.ts';
import { ResearchSession } from '../../src/workflow/session.ts';

export async function ready(f: any, fixture: Awaited<ReturnType<typeof researchFixture>>, both = false) {
  const accounts = new Accounts(accountFile(fixture.context.env));
  const account = await login(accounts, f.service, fixture.context.version, f.signal);
  await accounts.setup(
    account,
    { modes: { openai: both ? 'api_key' : 'disabled', anthropic: 'api_key' }, defaultProvider: 'anthropic' },
    { openai: both ? 'sk-SYNTHETIC-ROUND-abcdef012345' : null, anthropic: 'sk-SYNTHETIC-ROUND-abcdef012345' },
    { contribution: CONTRIBUTION_VERSION, byok: BYOK_VERSION }
  );
  return {
    accounts,
    account,
    journal: new Journal(journalRoot(fixture.context.env)),
    options: { accounts, httpClient: f.http, executorFactory: fixture.factory, signal: f.signal },
  };
}
// These fixtures deliberately represent a local/acknowledged pre-call capacity stop;
// submitted quota uses the second argument false and remains uncertain.
export const exhausted = (status: 402 | 429 = 429, beforeExecution = true) =>
  new ArchivedQuotaResponse(status, beforeExecution);

export async function acknowledgeSettingsWithoutResearch(
  f: any,
  fixture: Awaited<ReturnType<typeof researchFixture>>,
  setup: Awaited<ReturnType<typeof ready>>
) {
  const { accounts, account, journal } = setup;
  const entry = await startGo(
    accounts,
    journal,
    f.service,
    (await accounts.active())!,
    fixture.context.version,
    f.scratch,
    null,
    f.signal
  );
  await pause(
    f,
    new ResearchSession(journal, f.service, account.accountId, account.receipt!, entry.invocationId, entry.workerId)
  );
}
export async function pause(f: any, session: ResearchSession) {
  const authority = await session.authority(f.signal);
  await session.mutate(
    'fixture:pause',
    'pause',
    { workflowId: (await session.entry()).workflow!.id },
    (key) => ({
      ...session.mutation(key),
      workflowRevision: authority.workflowRevision,
      lease: authority.lease,
      reason: 'participant_interrupted',
    }),
    f.signal
  );
  await session.refresh(f.signal);
}
