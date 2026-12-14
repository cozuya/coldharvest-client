// Local-only command controller: UI, persistence and service operations remain separate modules.
import { targetRecovery } from '../workflow/target.ts';
import path from 'node:path';
import type { CliContext } from '../context.ts';
import type { HttpClient } from '../http.ts';
import { TransportError } from '../http.ts';
import { Accounts, accountFile, type LocalAccount } from '../persistence/accounts.ts';
import { PrivateStoreError } from '../persistence/private-store.ts';
import { ServiceError } from '../service/messages.ts';
import { receiptStatus } from '../ui/receipt-status.ts';
import { DevelopmentService, requireDevelopment } from './service.ts';
import { login, signedIn, startGo, startCollection, startRun, startTarget } from '../workflow/entry.ts';
import type { TargetPrompts } from '../workflow/target.ts';
import type { AttemptClosurePrompts } from '../workflow/closure.ts';
import type { ProblemRef } from '../args.ts';
import { displayToken } from '../text.ts';
import { problemHistory, problemRefText } from '../workflow/selected.ts';
import { problemPreviewLines, recordedWorkspaces, selectedOutcomeLine } from '../ui/selected.ts';
import { configure, type SetupPrompts } from '../workflow/setup.ts';
import { readiness, SetupError } from '../workflow/readiness.ts';
import { LocalUi, PromptCancelled } from '../ui/local.ts';
import { withInterrupt } from '../interrupt.ts';
import { EXIT } from '../exit-codes.ts';
import { resolveResultsPath } from '../paths.ts';
import { Journal, journalRoot, JournalError } from '../persistence/journal.ts';
import { Workspace, WorkspaceError } from '../persistence/workspace.ts';
import { ProviderError } from '../providers/types.ts';
import { syncResearch, SyncRecoveryError } from '../workflow/sync.ts';
import {
  QuarantinedEvidenceError,
  MissingEvidenceError,
  type SyncFailure,
  type ExecutorFactory,
} from '../workflow/execution.ts';
import { ResearchSession } from '../workflow/session.ts';
import { researchGo, providerFactory, ResearchInterrupted } from '../workflow/go.ts';
import { resumeResearch, ResumeError } from '../workflow/resume.ts';
import { collectResearch } from '../workflow/seed.ts';
import { ResearchUi } from '../ui/research.ts';

export interface LocalOptions {
  readonly httpClient?: HttpClient;
  readonly accounts?: Accounts;
  readonly prompts?: SetupPrompts;
  readonly signal?: AbortSignal;
  readonly executorFactory?: ExecutorFactory;
  /** Test seam for the `target` editor and decisions; production uses the interactive terminal. */
  readonly targetPrompts?: TargetPrompts;
  /** #54: scripted closure choices (tests); otherwise the terminal's own prompt. */
  readonly closurePrompts?: AttemptClosurePrompts;
}
export type LocalCommand =
  | { kind: 'login' | 'setup' | 'logout' }
  | { kind: 'resume' }
  | { kind: 'go'; path: string | null }
  | { kind: 'run'; problem: ProblemRef }
  | { kind: 'target' }
  | { kind: 'sync'; path: string | null }
  | { kind: 'seed'; count: number };
export async function localCommand(command: LocalCommand, context: CliContext, options: LocalOptions): Promise<number> {
  const ui = new LocalUi(context);
  let activeAccountId: string | undefined;
  const reportJournalError = async (error: JournalError) => {
    await ui.line(error.message);
    if (!activeAccountId) return;
    const file = path.join(journalRoot(context.env), `${activeAccountId}.json`);
    await ui.path(file, 'Account journal:');
    await ui.path(`${file}.lock`, 'Journal lock:');
    await ui.path(`${file}.<UUID>.tmp`, 'Staged journal files:');
    await ui.line(
      'Follow the journal recovery procedure in docs/local-research-development.md. Preserve the journal, staged files and private evidence; never remove a live writer’s lock or repeat an uncertain provider call.'
    );
  };
  const reportSyncFailures = async (failures: SyncFailure[]) => {
    if (failures.length)
      await ui.line(
        `${failures.length} execution recovery issues remain unresolved. No uncertain provider call was repeated.`
      );
    if (failures.some(({ error }) => error instanceof QuarantinedEvidenceError))
      await ui.line(new QuarantinedEvidenceError().message);
    if (failures.some(({ error }) => error instanceof MissingEvidenceError))
      await ui.line(new MissingEvidenceError().message);
    const reported = new Set<string>();
    for (const { error } of failures)
      if (error instanceof ServiceError && !reported.has(error.code)) {
        const status = receiptStatus(error);
        if (status) {
          reported.add(error.code);
          await ui.line(status);
        }
      }
    for (const { error } of failures)
      if (error instanceof JournalError && !reported.has(error.reason)) {
        reported.add(error.reason);
        await reportJournalError(error);
      }
  };
  const work = async (signal: AbortSignal): Promise<number> => {
    let accounts: Accounts | undefined;
    let goAttempted = false;
    let attempted: { accountId: string; invocationId: string } | undefined;
    try {
      signal.throwIfAborted();
      requireDevelopment(context.profile);
      accounts = options.accounts ?? new Accounts(accountFile(context.env));
      if (command.kind === 'logout') {
        await accounts.logout();
        signal.throwIfAborted();
        await ui.line(
          'Local development receipt removed. Provider credentials and retained research remain on this machine.'
        );
        await ui.line(
          'The server has no receipt-revocation endpoint in this contract. Pending uploads require the original account.'
        );
        return EXIT.ok;
      }
      let account: LocalAccount;
      if (command.kind === 'login') {
        account = await ui.request('Connecting to local development account…', 'Development receipt saved.', () =>
          login(accounts!, new DevelopmentService(context.profile, options.httpClient), context.version, signal)
        );
        await ui.line('LOCAL DEVELOPMENT — not a GitHub session');
        await ui.line(`Account: ${account.handle}`);
      } else account = await signedIn(accounts); // Before service construction, any HTTP or provider inspection.
      activeAccountId = account.accountId;
      signal.throwIfAborted();
      if (command.kind === 'sync') {
        if (command.path !== null && context.invocationCwd === null && !path.isAbsolute(command.path)) {
          await ui.line('The current directory no longer exists. Change directory or use an absolute results path.');
          return EXIT.usage;
        }
        const destination =
          command.path === null
            ? undefined
            : path.resolve(context.invocationCwd ?? path.parse(command.path).root, command.path);
        const result = await ui.request('Synchronizing retained research…', 'Research synchronization finished.', () =>
          syncResearch(
            new Journal(journalRoot(context.env)),
            new DevelopmentService(context.profile, options.httpClient),
            account.accountId,
            account.receipt!,
            signal,
            destination,
            ui.progress
          )
        );
        if (result.state !== 'synced') {
          await ui.line(
            result.state === 'empty'
              ? 'No retained invocation to synchronize.'
              : result.state === 'rejected_start'
                ? `The new start was rejected; it authorized no new workflow. Earlier research remains under its own invocation. Use ${context.commandName} sync --path <saved-results-path> for a specific earlier workspace, or resume to check the latest accepted invocation.`
                : `The latest invocation has no acknowledged workflow yet. Its start intent is retained; run ${context.commandName} resume to check whether the server accepted it. An unaccepted start requires an explicit new invocation.`
          );
          return EXIT.ok;
        }
        await ui.line(
          `Transferred ${result.delivered} retained execution receipts; reconstructed ${result.files} public files. No provider calls were made.`
        );
        if (result.workspace) await ui.path(result.workspace);
        if (result.localOnly)
          await ui.line(
            `${result.localOnly} superseded or interrupted preparations remain in local private storage. Their full bytes are not confirmed in the central archive; preserve the local cache.`
          );
        if (result.withheld)
          await ui.line(
            `${result.withheld} artifacts with hidden or control paths remain in the private evidence cache.`
          );
        await reportSyncFailures(result.failures);
        return result.failures.length ? EXIT.internal : EXIT.ok;
      }
      if (command.kind === 'login') {
        // Refreshing a ready account does not repeat setup or alter its stored provider choice.
        let ready = false;
        try {
          readiness(account);
          ready = true;
        } catch (error) {
          if (!(error instanceof SetupError)) throw error;
        }
        if (ready) {
          await ui.line(`Stored setup is ready. Run ${context.commandName} go to start the initial research workflow.`);
          return EXIT.ok;
        }
      }
      if (command.kind === 'login' || command.kind === 'setup') {
        const prompts = options.prompts ?? (await ui.setupPrompts(signal));
        if (!prompts) {
          await ui.line(
            `Run ${context.commandName} setup in an interactive terminal to configure providers and disclosures.`
          );
          return command.kind === 'login' ? EXIT.ok : EXIT.setup;
        }
        const accepted = await configure(accounts, account, prompts);
        signal.throwIfAborted();
        if (!accepted) {
          await ui.line('Login remains available. Research contribution is not enabled by this setup.');
          return EXIT.setup;
        }
        account = await signedIn(accounts);
        signal.throwIfAborted();
        readiness(account);
        await ui.line(
          'Local preferences and disclosures saved. Provider readiness is checked when its assigned task starts.'
        );
        return EXIT.ok;
      }
      if (
        command.kind === 'go' ||
        command.kind === 'seed' ||
        command.kind === 'run' ||
        command.kind === 'target' ||
        command.kind === 'resume'
      ) {
        if (command.kind !== 'resume') readiness(account);
        if (command.kind === 'go' && command.path !== null) {
          const cwd = context.invocationCwd;
          if (cwd === null && !path.isAbsolute(command.path)) {
            await ui.line('The current directory no longer exists. Change directory or use an absolute results path.');
            return EXIT.usage;
          }
          await ui.path(resolveResultsPath(cwd ?? path.parse(command.path).root, command.path));
        }
        if (
          (command.kind === 'run' || command.kind === 'target' || (command.kind === 'go' && command.path === null)) &&
          context.invocationCwd === null
        ) {
          await ui.line(
            command.kind === 'run' || command.kind === 'target'
              ? 'The invocation directory no longer exists. Change directory and run it again.'
              : 'The invocation directory no longer exists. Change directory or use an absolute results path.'
          );
          return EXIT.usage;
        }
        const journal = new Journal(journalRoot(context.env));
        const service = new DevelopmentService(context.profile, options.httpClient);
        const researchUi = new ResearchUi(ui);
        // Resume can return to a target awaiting its Yes/No; without a terminal it waits, unconfirmed.
        researchUi.targetPrompts = options.targetPrompts ?? ui.targetPrompts();
        researchUi.closurePrompts = options.closurePrompts ?? ui.closurePrompts();
        // The description is typed before anything is journaled or sent; cancelling it starts nothing.
        let targetText: string | null = null;
        if (command.kind === 'target') {
          if (!researchUi.targetPrompts) {
            await ui.line(
              `${context.commandName} target needs an interactive terminal to type or paste your description. Nothing was started.`
            );
            return EXIT.usage;
          }
          await ui.line(
            'Describe one problem in your own words. A resolver states it exactly and checks the catalog; nothing is screened or solved until you confirm the exact statement.'
          );
          // Check the invocation directory first, so a typed description is never lost to a local setup problem.
          await Workspace.checkParent(context.invocationCwd!);
          // A description whose start the service refused (it authorized nothing) is offered again for editing.
          const previous = await journal.latest(account.accountId);
          const refusedText =
            previous?.command === 'target' &&
            previous.startRejected &&
            previous.startRequest &&
            'text' in previous.startRequest
              ? previous.startRequest.text
              : undefined;
          if (refusedText)
            await ui.line(
              'The service refused your previous target start, so nothing was started; its description is restored for editing.'
            );
          targetText = await researchUi.targetPrompts.text(refusedText, signal);
          // The editor shows one sliding row; echo exactly what will be sent before anything is journaled or sent.
          await researchUi.submitted(targetText);
        }
        const factory = options.executorFactory ?? providerFactory(account, context.env);
        let result;
        if (command.kind === 'resume') {
          goAttempted = true;
          result = await resumeResearch(journal, service, accounts, account, factory, researchUi, signal);
          if (!result) {
            await ui.line('No latest invocation to resume.');
            return EXIT.ok;
          }
        } else {
          const previous = await journal.latest(account.accountId);
          const retained = (invocationId: string) => {
            goAttempted = true;
            attempted = { accountId: account.accountId, invocationId };
          };
          if (command.kind === 'run') {
            // Read-only preview: an unknown or hidden problem stops here, before anything is journaled or started.
            let history;
            try {
              history = await problemHistory(service, account.receipt!, command.problem, signal);
            } catch (error) {
              if (!(error instanceof ServiceError) || error.code !== 'NOT_FOUND') throw error;
              await ui.line(
                `No catalog problem ${displayToken(problemRefText(command.problem))} is available to this account. Nothing was started.`
              );
              return EXIT.usage;
            }
            // Preview lines are already sanitized; keep the statement's own line breaks.
            // Name each earlier attempt's results by the created workspace this account journal recorded for its run.
            const workspaces = recordedWorkspaces((await journal.load(account.accountId)).invocations);
            for (const line of problemPreviewLines(history, workspaces)) {
              await ui.line(line.text, 2000, true);
              // Paths are shown exactly (never word-wrapped or truncated), as for every other results path.
              if (line.path) await ui.path(line.path, '  Results:');
            }
          }
          const entry =
            command.kind === 'target'
              ? await startTarget(
                  accounts,
                  journal,
                  service,
                  account,
                  context.version,
                  context.invocationCwd,
                  targetText!,
                  signal,
                  retained
                )
              : command.kind === 'run'
                ? await startRun(
                    accounts,
                    journal,
                    service,
                    account,
                    context.version,
                    context.invocationCwd,
                    command.problem,
                    signal,
                    retained
                  )
                : command.kind === 'go'
                  ? await startGo(
                      accounts,
                      journal,
                      service,
                      account,
                      context.version,
                      context.invocationCwd,
                      command.path,
                      signal,
                      retained
                    )
                  : await startCollection(
                      accounts,
                      journal,
                      service,
                      account,
                      context.version,
                      context.invocationCwd,
                      command.count,
                      signal,
                      retained
                    );
          if (previous)
            await ui.line('A new invocation is now latest. Earlier research and pending transfers remain saved.');
          const session = new ResearchSession(
            journal,
            service,
            account.accountId,
            account.receipt!,
            entry.invocationId,
            entry.workerId
          );
          const refused = entry.workflow?.selected?.admission === 'refused';
          result = refused
            ? { workflow: entry.workflow!, workspace: null, files: 0, withheld: 0 }
            : command.kind === 'go' || command.kind === 'run' || command.kind === 'target'
              ? await researchGo(session, factory, researchUi, signal)
              : await collectResearch(session, factory, researchUi, signal);
        }
        if (result.recoveryIssues) await reportSyncFailures(result.recoveryIssues);
        const outcome = selectedOutcomeLine(result.workflow);
        // Only a `run` refused at its start did no research (its archive is complete by contract). A screened-out,
        // withdrawn or refused-at-Yes target still reports the archive state of its screen or resolver evidence.
        if (
          !(
            result.workflow.command === 'run' &&
            result.workflow.selected?.admission === 'refused' &&
            result.workflow.archive === 'complete'
          )
        )
          await researchUi.handoff(result);
        if (outcome) await ui.line(outcome);
        if (result.workflow.status === 'stopped' && targetRecovery(result.workflow))
          // #54: a target stopped by a model rollback is not a hard stop.
          await ui.line(
            `This target stopped after a model rollback. Run ${context.commandName} resume in an interactive terminal to withdraw it, or to restart it with the same text where allowed. Sync can transfer retained evidence.`
          );
        else if (result.workflow.status === 'stopped')
          await ui.line(
            'This invocation is stopped. Sync can transfer retained evidence; a new go, run or target starts a separate invocation.'
          );
        else if (['capacity_exhausted', 'billing_exhausted'].includes(result.workflow.pauseReason ?? ''))
          await ui.line(`Run ${context.commandName} resume when you have capacity or funds.`);
        else if (
          result.workflow.command === 'target' &&
          result.workflow.phase === 'resolving' &&
          result.workflow.selected?.proposal
        )
          await ui.line(
            `Nothing has been confirmed or screened. Run ${context.commandName} resume in an interactive terminal to confirm, edit or decline this proposal.`
          );
        else if (result.workflow.status !== 'completed')
          await ui.line(
            `Run ${context.commandName} resume to reconcile the latest invocation. Sync transfers retained evidence without provider calls.`
          );
        return ['completed', 'stopped'].includes(result.workflow.status) ? EXIT.ok : EXIT.connectivity;
      }
      await ui.line(
        `The ${command.kind} execution handler is not available in this build yet. No research was started.`
      );
      return EXIT.unimplemented;
    } catch (error) {
      if (error instanceof ResearchInterrupted) {
        await reportSyncFailures(error.failures);
        error = error.cause;
      }
      if (goAttempted && command.kind !== 'resume' && !signal.aborted && !(error instanceof PromptCancelled)) {
        const rejected =
          attempted &&
          (await new Journal(journalRoot(context.env))
            .load(attempted.accountId)
            .then(
              (value) =>
                value.invocations.find((entry) => entry.invocationId === attempted!.invocationId)?.startRejected
            )
            .catch(() => false));
        await ui.line(
          rejected
            ? 'The new start was rejected; it authorized no new workflow. Earlier research remains under its own invocation.'
            : `The invocation was retained. Run ${context.commandName} resume to check server acceptance and reconcile retained work. If the start was never accepted, starting the original command again creates a new invocation.`
        );
      }
      if (error instanceof SyncRecoveryError) {
        await reportSyncFailures(error.failures);
        error = error.cause;
      }
      if (
        error instanceof PromptCancelled ||
        signal.aborted ||
        (error instanceof TransportError && error.failure === 'aborted')
      ) {
        await ui.line(
          goAttempted
            ? `Cancelled. No new provider work will start. Run ${context.commandName} resume to reconcile retained work.`
            : 'Cancelled. No further requests were made.'
        );
        return EXIT.interrupted;
      }
      if (error instanceof SetupError) {
        const messages = {
          login: `Run ${context.commandName} login to begin.`,
          consent: `Run ${context.commandName} setup to acknowledge the contribution policy and any funding advisory.`,
          providers: `No providers are enabled. Run ${context.commandName} setup.`,
          default: `Choose an enabled default provider with ${context.commandName} setup.`,
          key: `An enabled provider has no local API key. Run ${context.commandName} setup; account preferences were preserved.`,
          credits:
            'CH credits are unavailable until the funded gateway is implemented. Change the mode explicitly in setup to use another route.',
          conflict: `Settings changed concurrently. Run ${context.commandName} login, then setup to reconcile your intended changes.`,
          interactive: `Run ${context.commandName} setup in an interactive terminal.`,
        };
        await ui.line(messages[error.reason]);
        return EXIT.setup;
      }
      if (error instanceof PrivateStoreError) {
        if (error.reason === 'conflict') {
          await ui.line(
            `Settings changed concurrently. Run ${context.commandName} login, then setup to reconcile your intended changes.`
          );
        } else {
          await ui.line(
            error.reason === 'busy'
              ? 'Local credentials/settings are busy. Wait for the other command to finish, then retry.'
              : error.message
          );
          if (accounts) {
            await ui.path(accounts.location, 'Credential file:');
            await ui.path(`${accounts.location}.lock`, 'Lock file:');
          }
          await ui.line(
            'If still blocked after all commands stop, follow the credential recovery procedure in docs/local-research-development.md. Preserve temporary files; never remove a live writer’s lock.'
          );
        }
        return EXIT.setup;
      }
      if (error instanceof ResumeError) {
        await ui.line(error.message);
        return EXIT.connectivity;
      }
      if (error instanceof JournalError || error instanceof WorkspaceError || error instanceof ProviderError) {
        if (error instanceof JournalError) await reportJournalError(error);
        else await ui.line(error.message);
        if (error instanceof ProviderError && error.kind === 'unknown')
          await ui.line(
            `A provider outcome is unknown and will not be repeated automatically. Preserve the private execution cache and run ${context.commandName} resume to reconcile it. An unknown solve or critique may need an interactive abandonment confirmation; the original work may still be running or may have been billed.`
          );
        if (
          error instanceof WorkspaceError &&
          (command.kind === 'go' || command.kind === 'run' || command.kind === 'target') &&
          !goAttempted
        )
          await ui.line(
            command.kind === 'run'
              ? `No invocation was started. Resolve the invocation directory, then run ${context.commandName} run ${problemRefText(command.problem)} again.`
              : command.kind === 'target'
                ? `No invocation was started. Resolve the invocation directory, then run ${context.commandName} target again.`
                : `No invocation was started. Resolve the destination, then run ${context.commandName} go again.`
          );
        return goAttempted ? EXIT.connectivity : EXIT.setup;
      }
      if (error instanceof QuarantinedEvidenceError || error instanceof MissingEvidenceError) {
        await ui.line(error.message);
        return EXIT.connectivity;
      }
      if (error instanceof ServiceError) {
        if (error.code === 'DEV_MODE_UNAVAILABLE') {
          await ui.line(
            'The local backend has not enabled development login. Enable its explicit development mode before retrying login.'
          );
          return EXIT.connectivity;
        }
        if (['AUTH_REQUIRED', 'AUTH_EXPIRED', 'AUTH_REVOKED'].includes(error.code)) {
          await ui.line(`Run ${context.commandName} login to begin. The service rejected this development session.`);
          return EXIT.setup;
        }
        if (error.code === 'SETTINGS_CONFLICT') {
          await ui.line(
            `Account settings changed elsewhere. Run ${context.commandName} login, then setup to reconcile; your changes were preserved.`
          );
          return EXIT.setup;
        }
        await ui.line(
          error.code === 'WORKFLOW_ACTIVE'
            ? 'The latest invocation still has a live worker lease. Wait for that command to stop or its lease to expire before resuming.'
            : error.code === 'FORBIDDEN'
              ? command.kind === 'seed'
                ? 'The service did not authorize this admin operation.'
                : 'The service did not authorize this local request.'
              : `Local service error: ${error.code}.`
        );
        if (error.requestId) await ui.line(`Request ID: ${error.requestId}`);
        return EXIT.connectivity;
      }
      if (error instanceof TransportError) {
        await ui.line(
          error.failure === 'refused'
            ? 'Could not connect to the local backend.'
            : `Local service request failed: ${error.failure}.`
        );
        await ui.line('Endpoint: http://127.0.0.1:3030');
        await ui.line(
          `Start the local backend, then ${goAttempted ? `run ${context.commandName} resume to reconcile retained work` : `retry ${context.commandName} ${command.kind}${command.kind === 'run' ? ` ${problemRefText(command.problem)}` : ''}`}. No automatic retry was made.`
        );
        return EXIT.connectivity;
      }
      await ui.line('ColdHarvest failed unexpectedly.');
      return EXIT.internal;
    }
  };
  try {
    return await (options.signal ? work(options.signal) : withInterrupt(work));
  } finally {
    await ui.close();
  }
}
