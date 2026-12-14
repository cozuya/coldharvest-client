import type { ExecutionRequest, ProviderEvent, ExecutionOutcome } from '../providers/types.ts';
import type { SelectionEvent, SelectionView, ResearchWorkflow } from '../workflow/selection.ts';
import { LocalUi } from './local.ts';
import { noveltyTimingLines } from './novelty.ts';
import { providerNames as names } from './names.ts';

export class SelectionUi implements SelectionView {
  readonly ui: LocalUi;
  constructor(ui: LocalUi) {
    this.ui = ui;
  }
  async plan(plan: ResearchWorkflow['plan']) {
    const models =
      plan.authorization.command === 'seed'
        ? plan.models.filter((model) => model.provider === plan.settings.preferences.defaultProvider)
        : plan.models;
    await this.ui.plan(models);
    if (plan.authorization.command !== 'seed') {
      // Show the invocation's pin, including on resume after setup has changed.
      const seed = plan.solveInput?.seed.preference;
      await this.ui.line(
        `Solver seed: ${seed === 'on' ? 'on' : 'off'}${seed === 'unset' ? ' (never answered)' : seed === undefined ? ' (legacy plan)' : ''}.`
      );
    }
  }
  task(task: ExecutionRequest['task']) {
    return this.ui.task(task);
  }
  activity(task: ExecutionRequest['task'], event: ProviderEvent) {
    return this.ui.activity(task, event);
  }
  async received(task: ExecutionRequest['task'], outcome: ExecutionOutcome) {
    await this.ui.received(task, outcome);
  }
  continueSearch(signal: AbortSignal) {
    return this.ui.continueSearch(signal);
  }
  async event(event: SelectionEvent): Promise<void> {
    switch (event.kind) {
      case 'task':
        await this.ui.line(
          event.selected
            ? `${names[event.provider]}: running a fresh prior-resolution screen on the selected problem.`
            : `${names[event.provider]}: ${event.role === 'scout' ? 'scouting a candidate' : 'running a prior-resolution screen'} (search cycle ${event.cycle}/${event.allowed}).`
        );
        break;
      case 'activity':
        // Structured provider status owns activity, including duplicate suppression.
        break;
      case 'outcome':
        await this.ui.line(
          {
            no_target: 'No candidate returned in this cycle.',
            not_selected: 'The server did not select this candidate for a prior-resolution screen.',
            prior_resolution_found: 'An earlier resolution was found in this check.',
            check_incomplete: 'The prior-resolution screen was incomplete; this candidate will not proceed to solving.',
          }[event.outcome]
        );
        break;
      case 'limit':
        await this.ui.line(`Search paused after ${event.consumed} of ${event.allowed} authorized cycles.`);
        break;
      case 'halted':
        // A selected attempt's completion is reported with its exact admission outcome by the command.
        if (!(event.selected && event.status === 'completed'))
          await this.ui.line(
            `${event.selected ? 'Attempt' : 'Search'} ${event.status}${event.reason ? ` (${event.reason.replaceAll('_', ' ')})` : ''}.`
          );
        break;
      case 'resuming':
        for (const line of noveltyTimingLines(event.noveltyStanding)) await this.ui.line(line);
        await this.ui.line(
          event.noveltyStanding && event.noveltyStanding.verdict !== 'check_passed'
            ? 'Recovering issued work and required critiques. New solving waits for a fresh novelty pass.'
            : event.phase === 'reviewing'
              ? 'Continuing required critiques. Completed solves remain retained.'
              : 'Continuing the authorized initial round. Completed solves remain retained.'
        );
        break;
      case 'novelty_blocked':
        for (const line of noveltyTimingLines(event.noveltyStanding)) await this.ui.line(line);
        await this.ui.line(
          'New solving is paused for an authorized novelty reassessment. Retained research is unchanged.'
        );
        break;
      case 'replacement_workspace':
        await this.ui.line(
          'The earlier target was retired. Its workspace is preserved; the new target uses a separate sibling directory.'
        );
        await this.ui.path(event.previous, 'Preserved workspace:');
        await this.ui.path(event.next, 'New results path:');
        break;
      case 'selected': {
        const candidate = event.card.candidate;
        await this.ui.line(`Problem ${event.card.problemNo}: ${candidate.title}`);
        await this.ui.line(`Discipline: ${candidate.discipline}`);
        await this.ui.line(
          `First posed: ${candidate.firstPosed.value ?? 'Unknown'} (${candidate.firstPosed.precision}).`
        );
        await this.ui.line(`In plain language: ${candidate.layExplanation}`, 32768, true);
        await this.ui.line(`Technical statement: ${candidate.statement}`, 32768, true);
        await this.ui.line(`Assumptions: ${candidate.assumptions}`, 32768, true);
        await this.ui.line(`Resolution criterion: ${candidate.resolutionCriteria}`, 32768, true);
        await this.ui.line(`Difficulty: ${candidate.difficulty ?? 'Not assessed'}`);
        for (const source of candidate.sources)
          await this.ui.line(
            `Source: ${source.title ?? 'Untitled source'} — ${source.url}${source.locator ? ` (${source.locator})` : ''}`,
            4096
          );
        for (const line of noveltyTimingLines(event.noveltyStanding)) await this.ui.line(line);
        await this.ui.line(
          event.noveltyStanding && event.noveltyStanding.verdict !== 'check_passed'
            ? 'Recovering issued work and required critiques. New solving waits for a fresh novelty pass.'
            : `No credible exact-scope resolution found in the bounded checked sources. This permits an attempt; it does not certify novelty or open status. Starting the initial solve with ${event.providers.map((provider) => names[provider]).join(' and ')} now.`
        );
      }
    }
  }
}
