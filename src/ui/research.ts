import type { AttemptClosurePrompts } from '../workflow/closure.ts';
import type { ExecutionRequest, ExecutionOutcome } from '../providers/types.ts';
import type { ResearchResult, ResearchView } from '../workflow/go.ts';
import { SelectionUi } from './selection.ts';
import { providerNames as providers, roleNames as roles, reportedEffort } from './status.ts';
import type { TransferProgress } from '../workflow/transfer.ts';
import { providerFailure } from './provider-failure.ts';
import { noveltyTimingLines } from './novelty.ts';
import { proposalLines, submittedLines } from './target.ts';
import type { TargetPrompts } from '../workflow/target.ts';
import type { TargetProposal } from '@coldharvest/contracts/go-v1';

export class ResearchUi extends SelectionUi implements ResearchView {
  /** Interactive Yes/No/edit prompts for `target`; null outside an interactive terminal. */
  targetPrompts: TargetPrompts | null = null;
  async proposal(proposal: TargetProposal, remaining: number) {
    for (const line of proposalLines(proposal, remaining))
      await (line.exact ? this.ui.exact(line.text) : this.ui.line(line.text, Number.MAX_SAFE_INTEGER));
  }
  async submitted(text: string) {
    for (const line of submittedLines(text))
      await (line.exact ? this.ui.exact(line.text) : this.ui.line(line.text, Number.MAX_SAFE_INTEGER));
  }
  targetNotice(message: string) {
    return this.ui.line(message);
  }
  /** #54: interactive choice to close an interrupted non-laned step; null outside an interactive terminal. */
  closurePrompts: AttemptClosurePrompts | null = null;
  closureNotice(message: string) {
    return this.ui.line(message);
  }
  path(value: string) {
    return this.ui.path(value);
  }
  async collectionCycle(consumed: number, allowed: number) {
    await this.ui.line(`Collection cycle ${consumed}/${allowed}.`);
  }
  progress = (event: TransferProgress) => this.ui.progress(event);
  abandonUnknown(task: ExecutionRequest['task'], signal: AbortSignal) {
    return this.ui.abandonUnknown(task, signal);
  }
  laneInterrupted(task: ExecutionRequest['task']) {
    return this.ui.laneInterrupted(task);
  }
  async received(task: ExecutionRequest['task'], outcome: ExecutionOutcome) {
    const elapsed = await this.ui.received(task, outcome);
    const name = providers[task.model.provider];
    // Parsed result text can still contain a private prompt echo rejected at delivery.
    // Before acknowledgment show only state/enum metadata, never arbitrary returned text.
    if (outcome.failure) {
      await this.ui.line(
        `${name}: ${roles[task.kind]} stopped (${providerFailure(outcome.failure, outcome.profile?.control, task.profile)}). Available work was retained locally. Central failure acknowledgment is pending.`
      );
      // A policy rejection is not a network fault: it ends this attempt and is never resent.
      if (outcome.failure === 'refusal')
        await this.ui.line(
          `${name}: the provider rejected the request under its usage or content policy. This attempt will not be repeated.`
        );
      // The failed contract rule is fixed contract text; the returned output itself stays private.
      else if (outcome.failure === 'invalid_output' && outcome.detail)
        await this.ui.line(
          `${name}: the returned output failed a contract check: ${outcome.detail.replace(/\.$/, '')}. The output stays private, and this attempt is not repeated automatically.`
        );
    } else if (outcome.state !== 'returned')
      await this.ui.line(`${name}: the execution outcome is uncertain. It will not be repeated automatically.`);
    else {
      const result = outcome.research?.result;
      const kind =
        result?.kind === 'solve' ? result.resultKind : result?.kind === 'critique' ? result.verdict : 'response';
      await this.ui.line(`${name}: received ${kind.replaceAll('_', ' ')} locally; central acknowledgment is pending.`);
    }
    if (outcome.profile?.control) {
      if (outcome.state === 'interrupted')
        await this.ui.line(`${name}: a bound native terminal event was observed. This attempt will not be repeated.`);
      else if (outcome.state === 'unknown')
        await this.ui.line(
          `${name}: ${outcome.profile.control.localProcess === 'stopped' ? 'The local process stopped' : 'Local process termination is unconfirmed'}; the provider outcome remains uncertain. Recovery will not repeat it automatically.`
        );
    }
    await this.ui.line(
      `${name}: requested ${task.model.modelId}; effective model ${outcome.identity.effectiveModel === task.model.modelId ? 'matches the request' : 'is different or unconfirmed'}. Effective effort ${reportedEffort(outcome.identity.effectiveEffort)}; elapsed ${elapsed ?? 'unconfirmed'}${elapsed == null ? '' : 's'}. Execution identity is retained in private evidence.`
    );
  }
  async handoff(result: ResearchResult) {
    const workflow = result.workflow;
    if (result.localOnly)
      await this.ui.line(
        `${result.localOnly} superseded or interrupted preparations remain in local private storage. Their full bytes are not confirmed in the central archive; preserve the local cache.`
      );
    if (workflow.command === 'seed') {
      const tally = workflow.collection!;
      await this.ui.line(
        `Collection ${workflow.status}: ${tally.saved} saved, ${tally.duplicate} duplicate, ${tally.rejected} rejected, ${tally.deferred} deferred; ${workflow.cycles.consumed}/${workflow.cycles.allowed} cycles entered.`
      );
      await this.ui.line(
        `Central archive: ${workflow.archive}. These provisional screens do not authorize solving or establish full novelty.`
      );
      return;
    }
    // A selected attempt that stopped before any run (screened out, withdrawn) never entered a solve round, but
    // its screen or resolver research still has an archive state that must be reported.
    const preRun = !!workflow.selected && !workflow.runId;
    if (preRun) {
      for (const line of noveltyTimingLines(workflow.noveltyStanding)) await this.ui.line(line);
      await this.ui.line(`Central archive: ${workflow.archive}. Local public files available: ${result.files}.`);
      if (result.withheld)
        await this.ui.line(
          `${result.withheld} artifacts remain in private storage because their paths are not safe for public reconstruction.`
        );
      if (workflow.archive !== 'complete')
        await this.ui.line('Sync transfers the retained evidence to the central archive without provider calls.');
      return;
    }
    await this.ui.line(
      workflow.status === 'completed'
        ? 'Initial round completed.'
        : `Initial round is ${workflow.status.replaceAll('_', ' ')}${workflow.pauseReason ? ` (${workflow.pauseReason.replaceAll('_', ' ')})` : ''}.`
    );
    for (const line of noveltyTimingLines(workflow.noveltyStanding)) await this.ui.line(line);
    for (const receipt of workflow.results) {
      const task = workflow.tasks.find((value) => value.id === receipt.taskId);
      await this.ui.line(
        `${task ? providers[task.model.provider] : 'Retained result'}: ${receipt.kind.replaceAll('_', ' ')}; review ${receipt.review.replaceAll('_', ' ')}.`
      );
    }
    if (workflow.closure) {
      for (const [label, values] of [
        ['Contributing providers', workflow.closure.contributingProviders],
        ['Failed providers', workflow.closure.failedProviders],
        ['Abandoned providers', workflow.closure.abandonedProviders],
      ] as const)
        await this.ui.line(
          `${label}: ${values.length ? values.map((provider) => providers[provider]).join(', ') : 'none'}.`
        );
    }
    await this.ui.line(`Central archive: ${workflow.archive}. Local public files available: ${result.files}.`);
    if (result.withheld)
      await this.ui.line(
        `${result.withheld} artifacts remain in private storage because their paths are not safe for public reconstruction.`
      );
    if (result.workspace) await this.ui.path(result.workspace);
    await this.ui.line(
      'These are research findings, not a proof certification or a priority claim. No Lean check, second solve round or repository creation was performed.'
    );
  }
}
