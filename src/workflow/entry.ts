import { clientCapabilities } from '../service/profiles.ts';
import { randomUUID } from 'node:crypto';
import { researchProtocolVersion, providerPreferencesSchema, type StartRunRequest } from '@coldharvest/contracts/go-v1';
import { Accounts, type LocalAccount } from '../persistence/accounts.ts';
import { Journal, newInvocation, type Invocation } from '../persistence/journal.ts';
import { DevelopmentService } from '../development/service.ts';
import { ServiceError, type ServiceResponse } from '../service/messages.ts';
import { readiness, settingsIntent, SetupError } from './readiness.ts';
import { Workspace } from '../persistence/workspace.ts';
import { runBindsProblem, targetStartBinds } from './selected.ts';

export async function login(
  accounts: Accounts,
  service: DevelopmentService,
  version: string,
  signal: AbortSignal
): Promise<LocalAccount> {
  const attempt = await accounts.loginAttempt(version);
  const reply = await service.call('devLogin', {}, { protocol: researchProtocolVersion, ...attempt }, null, signal);
  const account = await accounts.loggedIn(reply);
  // Finish the atomic write, retaining its receipt, then honor cancellation before any setup/work.
  signal.throwIfAborted();
  if (!account.expiresAt || Date.parse(account.expiresAt) <= Date.now()) throw new SetupError('login');
  return account;
}
export async function signedIn(accounts: Accounts): Promise<LocalAccount> {
  const account = await accounts.active();
  if (!account) throw new SetupError('login');
  return account;
}
export function isStartRejection(error: unknown): boolean {
  return (
    error instanceof ServiceError &&
    [
      // These coded admission failures occur before start commits. Transport,
      // storage/internal failures and idempotency conflicts remain uncertain.
      'PROTOCOL_UNSUPPORTED',
      'BAD_REQUEST',
      'BODY_TOO_LARGE',
      'UNSUPPORTED_MEDIA_TYPE',
      'AUTH_REQUIRED',
      'AUTH_EXPIRED',
      'AUTH_REVOKED',
      'DEV_MODE_UNAVAILABLE',
      'WORKFLOW_ACTIVE',
      'REVISION_CONFLICT',
      'SETTINGS_CONFLICT',
      'FORBIDDEN',
      'CAPABILITY_UNAVAILABLE',
      'SETUP_REQUIRED',
      'FUNDED_MODE_UNAVAILABLE',
      'INSUFFICIENT_FUNDS',
      'FUNDING_EXPOSURE_EXCEEDED',
      'POLICY_UNAVAILABLE',
      // go-v1.7: an unknown or hidden problem is refused before anything is stored.
      'NOT_FOUND',
    ].includes(error.code)
  );
}
export async function recordStartRejection(journal: Journal, accountId: string, invocationId: string): Promise<void> {
  await journal.update(accountId, invocationId, (value) => {
    value.startRejected = true;
  });
}
async function rejectStart(journal: Journal, accountId: string, invocationId: string, error: unknown): Promise<never> {
  if (isStartRejection(error)) await recordStartRejection(journal, accountId, invocationId);
  throw error;
}
async function acceptStart(
  accounts: Accounts,
  journal: Journal,
  service: DevelopmentService,
  account: LocalAccount,
  entry: Invocation,
  workflow: ServiceResponse<'startGo'>['workflow'],
  signal: AbortSignal
): Promise<Invocation> {
  // A selected run refused at admission is completed with no lease; nothing runs, so no readiness pause.
  const refused = workflow.selected?.admission === 'refused' && workflow.status === 'completed';
  if (refused ? workflow.lease !== null : workflow.lease?.workerId !== entry.workerId)
    throw new ServiceError('INVALID_RESPONSE');
  // Persist the actual authorization before any cache or readiness failure.
  await journal.update(account.accountId, entry.invocationId, (value) => {
    value.workflow = workflow;
  });
  await accounts.accepted(account.accountId, entry.startRequest!.settings, workflow.plan.settings);
  try {
    if (!refused) readiness(account, providerPreferencesSchema.parse(workflow.plan.settings.preferences));
  } catch (error) {
    // Another client may have enabled a route this machine has not approved or configured.
    // Both go and collection must stop before constructing a provider under that plan.
    const paused = await service.call(
      'pause',
      { workflowId: workflow.id },
      {
        protocol: researchProtocolVersion,
        idempotencyKey: randomUUID(),
        workflowRevision: workflow.revision,
        lease: { workerId: workflow.lease!.workerId, generation: workflow.lease!.generation },
        reason: 'unsupported_capability',
      },
      account.receipt,
      signal
    );
    await journal.update(account.accountId, entry.invocationId, (value) => {
      value.workflow = paused.workflow;
    });
    throw error;
  }
  return (await journal.load(account.accountId)).invocations.find(
    (value) => value.invocationId === entry.invocationId
  )!;
}
// Only this explicit entry creates a new invocation. A lost reply retains this exact first request;
// later recovery must replay it, never call this function to "retry" an earlier start.
export async function startGo(
  accounts: Accounts,
  journal: Journal,
  service: DevelopmentService,
  account: LocalAccount,
  version: string,
  cwd: string | null,
  supplied: string | null,
  signal: AbortSignal,
  retained?: (invocationId: string) => void
): Promise<Invocation> {
  readiness(account);
  const entry = newInvocation({ kind: 'go', path: supplied }, cwd);
  if (entry.destination) await Workspace.checkDestination(entry.destination);
  else if (entry.cwd) await Workspace.checkParent(entry.cwd);
  signal.throwIfAborted();
  const intent = settingsIntent(account);
  entry.startRequest = {
    protocol: researchProtocolVersion,
    idempotencyKey: entry.startKey,
    invocationId: entry.invocationId,
    workerId: entry.workerId,
    client: clientCapabilities(version),
    settings: intent,
  };
  await journal.create(account.accountId, entry);
  retained?.(entry.invocationId);
  const response = await service
    .call('startGo', {}, entry.startRequest, account.receipt, signal)
    .catch((error) => rejectStart(journal, account.accountId, entry.invocationId, error));
  return acceptStart(accounts, journal, service, account, entry, response.workflow, signal);
}

/**
 * go-v1.7 `run <problem>`: one explicit new attempt. Like go, the exact first request is journaled before the
 * call, so a lost reply is recovered by replaying it with the same key, never by starting another attempt.
 */
export async function startRun(
  accounts: Accounts,
  journal: Journal,
  service: DevelopmentService,
  account: LocalAccount,
  version: string,
  cwd: string | null,
  problem: StartRunRequest['problem'],
  signal: AbortSignal,
  retained?: (invocationId: string) => void
): Promise<Invocation> {
  readiness(account);
  const entry = newInvocation({ kind: 'run' }, cwd);
  if (entry.cwd) await Workspace.checkParent(entry.cwd);
  signal.throwIfAborted();
  entry.startRequest = {
    protocol: researchProtocolVersion,
    idempotencyKey: entry.startKey,
    invocationId: entry.invocationId,
    workerId: entry.workerId,
    client: clientCapabilities(version),
    settings: settingsIntent(account),
    problem,
  };
  await journal.create(account.accountId, entry);
  retained?.(entry.invocationId);
  const response = await service
    .call('startRun', {}, entry.startRequest, account.receipt, signal)
    .catch((error) => rejectStart(journal, account.accountId, entry.invocationId, error));
  // Shape-valid is not enough: the accepted attempt must be on exactly the problem that was named.
  if (!runBindsProblem(problem, response.workflow)) throw new ServiceError('INVALID_RESPONSE');
  return acceptStart(accounts, journal, service, account, entry, response.workflow, signal);
}

/**
 * go-v1.7 `target`: journal the participant's exact text with the first request, then ask the server to resolve
 * it. The accepted workflow authorizes only resolver work until the participant confirms a proposal.
 */
export async function startTarget(
  accounts: Accounts,
  journal: Journal,
  service: DevelopmentService,
  account: LocalAccount,
  version: string,
  cwd: string | null,
  text: string,
  signal: AbortSignal,
  retained?: (invocationId: string) => void
): Promise<Invocation> {
  readiness(account);
  const entry = newInvocation({ kind: 'target' }, cwd);
  if (entry.cwd) await Workspace.checkParent(entry.cwd);
  signal.throwIfAborted();
  entry.startRequest = {
    protocol: researchProtocolVersion,
    idempotencyKey: entry.startKey,
    invocationId: entry.invocationId,
    workerId: entry.workerId,
    client: clientCapabilities(version),
    settings: settingsIntent(account),
    text,
  };
  await journal.create(account.accountId, entry);
  retained?.(entry.invocationId);
  const response = await service
    .call('startTarget', {}, entry.startRequest, account.receipt, signal)
    .catch((error) => rejectStart(journal, account.accountId, entry.invocationId, error));
  if (!targetStartBinds(response.workflow)) throw new ServiceError('INVALID_RESPONSE');
  return acceptStart(accounts, journal, service, account, entry, response.workflow, signal);
}

export async function startCollection(
  accounts: Accounts,
  journal: Journal,
  service: DevelopmentService,
  account: LocalAccount,
  version: string,
  cwd: string | null,
  count: number,
  signal: AbortSignal,
  retained?: (invocationId: string) => void
): Promise<Invocation> {
  readiness(account);
  // Cached capabilities are informational; only the service can grant this authorization.
  const entry = newInvocation({ kind: 'seed', count }, cwd);
  const intent = settingsIntent(account);
  entry.startRequest = {
    protocol: researchProtocolVersion,
    idempotencyKey: entry.startKey,
    invocationId: entry.invocationId,
    workerId: entry.workerId,
    client: clientCapabilities(version),
    settings: intent,
    count,
  };
  signal.throwIfAborted();
  await journal.create(account.accountId, entry);
  retained?.(entry.invocationId);
  const response = await service
    .call('startCollection', {}, entry.startRequest, account.receipt, signal)
    .catch((error) => rejectStart(journal, account.accountId, entry.invocationId, error));
  return acceptStart(accounts, journal, service, account, entry, response.workflow, signal);
}
