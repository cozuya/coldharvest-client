import type { AttemptClosureChoice, AttemptClosurePrompts } from '../workflow/closure.ts';
import type { Readable, Writable } from 'node:stream';
import { providerModeSchema } from '@coldharvest/contracts/go-v1';
import type { CliContext } from '../context.ts';
import { usesClack } from '../presenter.ts';
import { styleText } from 'node:util';
import { wrapText, wrapExact, displayPath, sanitizeTerminalText, textCells } from '../text.ts';
import type { SpinnerEnd } from '../spinner.ts';
import { StatusBoard, providerNames, roleNames, type LaneEnd } from './status.ts';
import { elapsedText, type StageOutcome } from './stage.ts';
import { renderCard, renderOutro, type Card, type NextAction } from './card.ts';
import { profileObservation } from './profile-observation.ts';
import { readUsageReport, spendLines } from '../providers/usage-report.ts';
import type { ExecutionRequest, ExecutionOutcome, ProviderEvent, ModelPlan } from '../providers/types.ts';
import type { TransferProgress } from '../workflow/transfer.ts';
import { TransportError } from '../http.ts';
import { providerKeySchema } from '../persistence/accounts.ts';
import { harnesses } from '../launch/harness-setup.ts';
import type { SetupPrompts } from '../workflow/setup.ts';
import { targetTextBytes, targetTextSchema } from '@coldharvest/contracts/go-v1';
import type { TargetDecision, TargetPrompts, TargetRecoveryChoice } from '../workflow/target.ts';
import { readMultiline, type MultilineInput, type MultilineOutput } from './multiline.ts';
import { decisionLabels, recoveryLabels } from './target.ts';
import { fileBudgetLine } from '../workflow/file-budget-guidance.ts';
import { profileTitle } from '../profile.ts';

export class PromptCancelled extends Error {
  constructor() {
    super('Prompt cancelled.');
    this.name = 'AbortError';
  }
}
/**
 * A live step: one row with a growing timer, optional lane rows and a footer while it runs, collapsing
 * to one durable line when it is done. Without a terminal it prints its label when it starts, each lane
 * when it ends, and the `done` text when one is given, with no timers.
 */
export interface LiveStep {
  /**
   * Adds or updates a lane (a provider's share of the step, or one item of a list). An end freezes its timer.
   * An untimed lane (`timed: false`) waits its turn: no symbol and no time until it is updated as timed.
   */
  lane(
    name: string,
    state: string,
    end?: LaneEnd,
    options?: { readonly timed?: boolean; readonly fit?: boolean }
  ): Promise<void>;
  /** One line under the lanes, such as a spend meter; null removes it. Terminal only. */
  footer(text: string | null, options?: { readonly optional?: boolean }): Promise<void>;
  /** Client #41: whether the live region would still render with this footer (checked before setting it). */
  footerFits?(text: string | null): boolean;
  /** Client #41: the footer the step shows now (an optional footer may have given way to fit the region). */
  currentFooter?(): string | null;
  /** Client-go F: leaves `ms` of waiting (for the participant's answer) out of the step's own timer. */
  exclude?(ms: number): Promise<void>;
  /**
   * #179: the step's work grew, and its label says so from now (without a live region, as a line). Its timer goes on
   * from when it opened.
   */
  relabel?(label: string): Promise<void>;
  /**
   * Collapses the step to one durable line: `text` (by default the label without its ellipsis), then the
   * time of each lane, or else the step's own time. A step that did not succeed says it stopped.
   */
  done(text?: string, end?: SpinnerEnd, options?: StepDoneOptions): Promise<void>;
}
export interface StepDoneOptions {
  /** False: no times at all. */
  readonly elapsed?: boolean;
  /** Only these lanes' times; a single named lane is shown by its time alone. */
  readonly lanes?: readonly string[];
  /** The step leaves no line; where its label was already printed, one line says it was restored. */
  readonly hidden?: boolean;
  /** Remove a routine success only when its live label never became a durable line. */
  readonly transient?: boolean;
  /** #179: the step's own time (from when it opened) instead of its lanes' times. */
  readonly total?: boolean;
}
const cancellation = (error: unknown) =>
  (error instanceof TransportError && error.failure === 'aborted') ||
  (error instanceof Error && error.name === 'AbortError');
export class LocalUi {
  private started = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly status: StatusBoard;
  // Consecutive step lines sit together; anything else in between is separated by a guide line.
  private stepLine = false;
  context: CliContext;
  constructor(context: CliContext, now = () => performance.now()) {
    this.context = context;
    this.status = new StatusBoard(context.stdout, now);
  }
  /** 0.1.25: this command already introduced itself (a GO it follows on from): its title is not said again. */
  continued(): this {
    this.started = true;
    return this;
  }
  /** #192 W8: from here on nothing is asked, as outside a terminal; what is shown still renders for one. */
  stopAsking(): void {
    const { stdin: _unasked, ...unasked } = this.context;
    this.context = unasked;
  }
  /** Client #41: whether steps redraw in place; otherwise each lane change is a durable line. */
  animates(): boolean {
    return usesClack(this.context) && this.status.canRender();
  }
  /** Client #41: the terminal width in cells; unbounded without a terminal, where lines are plain output. */
  width(): number {
    return usesClack(this.context) ? Math.max(20, this.context.stdout.columns ?? 80) : Number.POSITIVE_INFINITY;
  }
  private async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const title = profileTitle(this.context.profile);
    if (usesClack(this.context)) {
      const prompts = await import('@clack/prompts');
      prompts.intro(title, { output: this.context.stdout as Writable });
    } else this.context.stdout.write(`${title}\n`);
  }
  // All asynchronous Clack writes/prompts and live-region changes share this queue.
  // Network/provider work stays outside it so its progress callbacks cannot deadlock.
  private own<T>(work: () => Promise<T>, output: 'durable' | 'live' = 'durable'): Promise<T> {
    const next = this.queue.then(async () => {
      if (output === 'durable') this.status.suspend();
      try {
        return await work();
      } finally {
        if (usesClack(this.context)) this.status.resume();
      }
    });
    this.queue = next.catch(() => {});
    return next;
  }
  private async writeLine(text: string, maxLength = 2000, multiline = false): Promise<void> {
    // A live update can fall back to durable text when the region stops fitting.
    this.status.suspend();
    text = sanitizeTerminalText(text, { maxLength, multiline }).replaceAll('\t', ' ');
    await this.start();
    this.stepLine = false;
    if (usesClack(this.context)) {
      const prompts = await import('@clack/prompts');
      prompts.log.message(wrapText(text, (this.context.stdout.columns ?? 80) - 3), {
        output: this.context.stdout as Writable,
      });
    } else this.context.stdout.write(`${text}\n`);
  }
  line(text: string, maxLength = 2000, multiline = false): Promise<void> {
    return this.own(() => this.writeLine(text, maxLength, multiline));
  }
  /**
   * Already-sanitized text shown exactly: its own line breaks, leading indentation and repeated spaces are kept and
   * long lines break without reflowing. Tabs expand to the terminal's 8-column stops.
   */
  exact(text: string): Promise<void> {
    return this.own(async () => {
      await this.start();
      this.stepLine = false;
      // Exact text is shown whole: callers pass contract-bounded content that a confirmation binds.
      const safe = sanitizeTerminalText(text, { maxLength: Number.MAX_SAFE_INTEGER, multiline: true });
      // Linear: the display column is tracked per tab-free run, never recomputed from the whole line so far.
      const expand = (line: string) => {
        let out = '',
          column = 0;
        line.split('\t').forEach((part, index) => {
          if (index) {
            const pad = 8 - (column % 8);
            out += ' '.repeat(pad);
            column += pad;
          }
          out += part;
          column += textCells(part);
        });
        return out;
      };
      const clack = usesClack(this.context);
      const width = clack ? (this.context.stdout.columns ?? 80) - 3 : Number.POSITIVE_INFINITY;
      const rows = safe.split('\n').flatMap((line) => (clack ? wrapExact(expand(line), width) : [expand(line)]));
      if (clack) {
        const prompts = await import('@clack/prompts');
        prompts.log.message(rows, { output: this.context.stdout as Writable });
      } else this.context.stdout.write(`${rows.join('\n')}\n`);
    });
  }
  copyable(text: string): Promise<void> {
    return this.own(async () => {
      await this.start();
      this.stepLine = false;
      const safe = sanitizeTerminalText(text, { maxLength: Number.MAX_SAFE_INTEGER, multiline: true });
      this.context.stdout.write('\n' + safe + '\n\n');
    });
  }
  path(value: string, label = 'Results path:'): Promise<void> {
    return this.own(async () => {
      await this.start();
      this.stepLine = false;
      const shown = displayPath(value);
      if (usesClack(this.context)) {
        const prompts = await import('@clack/prompts');
        prompts.log.message([label, ...wrapExact(shown, (this.context.stdout.columns ?? 80) - 3)], {
          output: this.context.stdout as Writable,
        });
      } else this.context.stdout.write(`${label} ${shown}\n`);
    });
  }
  plan(models: readonly ModelPlan[]) {
    return this.own(async () => {
      await this.start();
      this.status.plan(models);
    });
  }
  task(task: ExecutionRequest['task']) {
    return this.own(async () => {
      await this.writeLine(this.status.task(task));
      const budget = fileBudgetLine(task);
      if (budget) await this.writeLine(budget, 2000, true);
    });
  }
  activity(task: ExecutionRequest['task'], event: ProviderEvent) {
    return this.own(async () => {
      const message = this.status.event(task, event);
      if (message && (!usesClack(this.context) || !this.status.canRender())) await this.writeLine(message);
    });
  }
  received(task: ExecutionRequest['task'], outcome: ExecutionOutcome) {
    return this.own(async () => {
      const elapsed = this.status.received(task, outcome);
      const observation = profileObservation(outcome, task.profile);
      if (observation) await this.writeLine(observation, 2000, true);
      // Client #32: the private spend-so-far view of a native execution, from its retained report (when one exists).
      // An outcome settled silently by resume reconciliation keeps its retained report as the record; only received
      // executions are presented here.
      const spend = await readUsageReport(outcome.directory);
      let text: string | null = null;
      try {
        // Lanes finish concurrently: each block names its own provider and role in the same write.
        text = spend
          ? spendLines(spend, `${providerNames[task.model.provider]} ${roleNames[task.kind]}`).join('\n')
          : null;
      } catch {
        // Optional telemetry never interrupts result delivery.
      }
      if (text) await this.writeLine(text, 2000, true);
      // Fixed client text naming the missing control/capability and observed harness version.
      if (outcome.failure === 'unsupported_capability' && outcome.detail)
        await this.writeLine(`Capability check: ${outcome.detail}.`, 2000, true);
      return elapsed;
    });
  }
  laneInterrupted(task: ExecutionRequest['task']) {
    return this.own(async () => {
      this.status.interrupted(task);
      await this.writeLine(
        `${providerNames[task.model.provider]}: ${roleNames[task.kind]} needs recovery. Other in-flight provider work is allowed to finish.`
      );
    });
  }
  progress = (event: TransferProgress): Promise<void> =>
    this.own(async () => {
      await this.start();
      const message = this.status.transfer(event);
      if (message && (!usesClack(this.context) || !this.status.canRender())) await this.writeLine(message);
    });
  private prompt<T>(work: () => Promise<T>) {
    return this.own(async () => {
      await this.start();
      this.stepLine = false;
      return work();
    });
  }
  async close(): Promise<void> {
    await this.queue;
    this.status.close();
  }
  /** A durable step line: `◇` when it succeeded, `■` when it stopped or was cancelled. */
  private async writeStep(text: string, end: SpinnerEnd): Promise<void> {
    text = sanitizeTerminalText(text, { maxLength: 2000 });
    await this.start();
    if (!usesClack(this.context)) {
      this.context.stdout.write(`${text}\n`);
      return;
    }
    const prompts = await import('@clack/prompts');
    const symbol =
      end === 'success' ? styleText('green', prompts.S_STEP_SUBMIT) : styleText('red', prompts.S_STEP_CANCEL);
    prompts.log.message(wrapText(text, (this.context.stdout.columns ?? 80) - 3), {
      output: this.context.stdout as Writable,
      symbol,
      spacing: this.stepLine ? 0 : 1,
    });
    this.stepLine = true;
  }
  /** Starts a live step (see LiveStep). */
  async step(label: string, subject = ''): Promise<LiveStep> {
    let id = 0;
    let labelled = false;
    await this.own(async () => {
      await this.start();
      id = this.status.openStep(label, subject);
      // Client #41: optional footers of other steps give way before this step is printed as a line.
      if (usesClack(this.context) && !this.status.canRender()) this.status.dropOptionalFooters();
      // Without room for the live region the label is printed, as it is without a terminal.
      if (!usesClack(this.context) || !this.status.canRender()) {
        labelled = true;
        await this.writeLine(label);
      }
    }, 'live');
    const printedLanes = new Map<string, string>();
    const laneLine = (name: string, state: string) => `${label.replace(/(?:…|\.\.\.)$/u, '')} · ${name}: ${state}`;
    // #92: when a live step stops fitting the terminal (more lanes, a footer or a resize), its label and the lanes
    // already working are written once as durable lines, so the work in progress stays visible; later changes
    // are lines as without a terminal.
    let fellBack = false;
    const fallBack = async () => {
      if (fellBack || labelled || !usesClack(this.context) || this.status.canRender()) return;
      // Client #41: an optional footer (live progress) gives way before the step falls back to durable lines.
      if (this.status.dropOptionalFooters() && this.status.canRender()) return;
      fellBack = true;
      await this.writeLine(label);
      for (const lane of this.status.stepLanes(id)) {
        if (lane.started === null && lane.end === null) continue;
        const line = laneLine(lane.name, lane.state);
        printedLanes.set(lane.name, line);
        await this.writeLine(line);
      }
    };
    return {
      currentFooter: () => this.status.footerOf(id),
      exclude: (ms) => this.own(async () => this.status.excludeTime(id, ms), 'live'),
      relabel: (next) =>
        this.own(async () => {
          if (next === label) return;
          const printed = labelled || fellBack;
          label = next;
          this.status.relabel(id, next);
          // A label already printed as a line is followed by the new one, so the record says what the step became. A
          // longer label that no longer fits the live region falls back to lines, as more lanes would.
          if (printed) await this.writeLine(next);
          else await fallBack();
        }, 'live'),
      lane: (name, state, end, options = {}) =>
        this.own(async () => {
          const timed = options.timed ?? true;
          this.status.lane(id, name, state, end ?? null, timed, options.fit ?? false);
          await fallBack();
          // Without the live region (no terminal, or no room: checked now, not when the step opened, since more
          // lanes, a footer or a resize can leave it unable to render) each change of a lane is a line: what is
          // being worked on as well as how it ended. A lane waiting its turn is not. The step is named too, since
          // lanes of steps that run side by side would otherwise be ambiguous.
          const line = laneLine(name, state);
          if (
            (end !== undefined || timed) &&
            printedLanes.get(name) !== line &&
            (!usesClack(this.context) || !this.status.canRender())
          ) {
            printedLanes.set(name, line);
            await this.writeLine(line);
          }
        }, 'live'),
      footer: (text, options = {}) =>
        this.own(async () => {
          this.status.footer(id, text, options.optional ?? false);
          await fallBack();
        }, 'live'),
      footerFits: (text) => usesClack(this.context) && this.status.fitsFooter(id, text),
      done: (text, end = 'success', options = {}) =>
        this.own(async () => {
          const result = this.status.closeStep(id);
          if (!result || (options.transient && !labelled && !fellBack)) return;
          if (options.hidden) {
            // A printed label is not left looking like work that started and never ended.
            if (labelled) await this.writeLine(`${label.replace(/(?:…|\.\.\.)$/u, '')} · restored from the saved run`);
            return;
          }
          if (!usesClack(this.context)) {
            if (text !== undefined) await this.writeLine(text);
            return;
          }
          const subject = text ?? label.replace(/(?:…|\.\.\.)$/u, '');
          const timed = result.lanes.filter(
            (lane) => lane.started !== null && (options.lanes === undefined || options.lanes.includes(lane.name))
          );
          const time = (lane: (typeof timed)[number]) => elapsedText((lane.ended ?? 0) - (lane.started ?? 0));
          const times =
            options.elapsed === false || (options.lanes !== undefined && !timed.length)
              ? ''
              : options.total
                ? ` · ${elapsedText(result.elapsed)}`
                : options.lanes?.length === 1 && timed.length === 1
                  ? ` · ${time(timed[0]!)}`
                  : timed.length
                    ? timed.map((lane) => ` · ${lane.name} ${time(lane)}`).join('')
                    : ` · ${elapsedText(result.elapsed)}`;
          await this.writeStep(
            end === 'success' || text !== undefined
              ? subject + times
              : `${subject} · ${end === 'cancel' ? 'interrupted' : 'stopped'} after ${elapsedText(result.elapsed)}`,
            end
          );
        }),
    };
  }
  /**
   * Runs work as a live step that collapses to its label (or what `describe` says of its value) and elapsed time.
   * A `footer` shows under the live row while it runs.
   */
  async stage<T>(
    label: string,
    work: () => Promise<T>,
    describe?: (value: T) => StageOutcome,
    footer?: string
  ): Promise<T> {
    const step = await this.step(label);
    if (footer) await step.footer(footer);
    try {
      const value = await work();
      const outcome = describe?.(value);
      if (typeof outcome !== 'object') await step.done(outcome);
      else if ('hidden' in outcome) await step.done(undefined, 'success', { hidden: true });
      else await step.done(outcome.text, outcome.end);
      return value;
    } catch (error) {
      await step.done(undefined, cancellation(error) ? 'cancel' : 'error');
      throw error;
    }
  }
  async request<T>(
    label: string,
    success: string | ((value: T) => string),
    work: () => Promise<T>,
    options: { transient?: boolean } = {}
  ): Promise<T> {
    const step = await this.step(label);
    try {
      const value = await work();
      await step.done(typeof success === 'function' ? success(value) : success, 'success', {
        elapsed: false,
        ...options,
      });
      return value;
    } catch (error) {
      const cancelled = cancellation(error);
      const outcome = cancelled ? 'Request cancelled.' : 'Request did not finish.';
      // On a terminal the label was only in the erased live row, so the durable line names the request.
      await step.done(
        usesClack(this.context)
          ? `${label.replace(/(?:…|\.\.\.)$/u, '')} · ${outcome.toLowerCase().slice(0, -1)}`
          : outcome,
        cancelled ? 'cancel' : 'error',
        { elapsed: false }
      );
      throw error;
    }
  }
  /** A result card: the outcome as its title, then labelled rows. Plain lines without a terminal. */
  card(card: Card): Promise<void> {
    return this.own(async () => {
      await this.start();
      this.context.stdout.write(
        `${renderCard(card, usesClack(this.context) ? (this.context.stdout.columns ?? 80) : null).join('\n')}\n`
      );
      // The card's closed bottom is the separation: the next step line adds no empty rail line of its own.
      this.stepLine = !card.compact;
    });
  }
  /** The closing line, usually the next command. Nothing else should be written after it. */
  outro(next: string | NextAction): Promise<void> {
    return this.own(async () => {
      await this.start();
      this.stepLine = false;
      this.context.stdout.write(
        renderOutro(next, usesClack(this.context) ? (this.context.stdout.columns ?? 80) : null)
      );
    });
  }
  async setupPrompts(signal: AbortSignal): Promise<SetupPrompts | null> {
    if (!usesClack(this.context) || !this.context.stdin?.isTTY) return null;
    const prompts = await import('@clack/prompts');
    const p = {
      confirm: (args: Parameters<typeof prompts.confirm>[0]) => this.prompt(() => prompts.confirm(args)),
      select: <T>(args: Parameters<typeof prompts.select<T>>[0]) => this.prompt(() => prompts.select<T>(args)),
      password: (args: Parameters<typeof prompts.password>[0]) => this.prompt(() => prompts.password(args)),
    };
    const opts = { input: this.context.stdin as Readable, output: this.context.stdout as Writable, signal };
    const result = <T>(value: T): Exclude<T, symbol> => {
      if (typeof value === 'symbol') throw new PromptCancelled();
      return value as Exclude<T, symbol>;
    };
    return {
      notice: (text) => this.line(text),
      consent: async () =>
        result(await p.confirm({ ...opts, message: 'Contribute under this policy?', initialValue: false })),
      mode: async (provider, initial) =>
        result(
          await p.select({
            ...opts,
            message: `${providerNames[provider]} access`,
            initialValue: initial,
            options: providerModeSchema.options.map((value) => ({
              value,
              label: {
                disabled: 'Disabled',
                subscription: 'Own native CLI subscription',
                api_key: 'Local API key',
                credits: 'CH credits (unavailable)',
              }[value],
            })),
          })
        ),
      defaultProvider: async (enabled, initial) => {
        await this.line(
          `This provider solves problems for ${this.context.commandName} go and is preselected for verify and novelty.`
        );
        return result(
          await p.select({
            ...opts,
            message: 'Which provider should be the default?',
            ...(initial && enabled.includes(initial) ? { initialValue: initial } : {}),
            options: enabled.map((value) => ({ value, label: providerNames[value] })),
          })
        );
      },
      key: async (provider, hasStoredKey) => {
        if (
          hasStoredKey &&
          result(
            await p.confirm({ ...opts, message: `Keep the saved ${providerNames[provider]} key?`, initialValue: true })
          )
        )
          return null;
        await this.line('This key stays on this machine and is never sent to ColdHarvest.');
        return result(
          await p.password({
            ...opts,
            message: `Enter your ${providerNames[provider]} API key.`,
            clearOnError: true,
            validate: (value) =>
              providerKeySchema.safeParse(value).success
                ? undefined
                : 'Enter a key without whitespace or control characters.',
          })
        );
      },
      acknowledgeByok: async () =>
        result(await p.confirm({ ...opts, message: 'Acknowledge this advisory?', initialValue: false })),
      afterSolve: async (question, help, initial) =>
        result(await p.confirm({ ...opts, message: question + '\n' + help, initialValue: initial })),
      openAlexKey: async (saved) => {
        const change = result(
          await p.confirm({
            ...opts,
            message: saved
              ? 'Change or remove the saved OpenAlex key?'
              : 'Add your own OpenAlex key? Optional: novelty checks search OpenAlex, and a free key has its own daily limit.',
            initialValue: false,
          })
        );
        if (!change) return null;
        await this.line(
          'This key stays on this machine and is sent only to OpenAlex, never to ColdHarvest or a model.'
        );
        return (
          result(
            await p.password({
              ...opts,
              message: 'Enter your OpenAlex key' + (saved ? ', or nothing to remove the saved one.' : '.'),
              clearOnError: true,
              validate: (value) =>
                (saved && !value) || providerKeySchema.safeParse(value).success
                  ? undefined
                  : 'Enter a key without whitespace or control characters.',
            })
          ) ?? ''
        );
      },
      refusalFallback: async (question, help, initial) =>
        result(await p.confirm({ ...opts, message: `${question}\n${help}`, initialValue: initial })),
      // #157: provider access is one row per provider and mode, at most one per provider, and needs one. Fields are
      // an "All fields" checkbox over the list. A work type is one choice.
      select: async (question, options, initial) => {
        if (question === 'workTypes') {
          const first = initial.find((value) => options.some((option) => option.value === value));
          return [
            result(
              await p.select({
                ...opts,
                message: 'Work type to research',
                ...(first ? { initialValue: first } : {}),
                options: options.map(({ value, label }) => ({ value, label })),
              })
            ),
          ];
        }
        return result(
          await this.prompt(async () => {
            const { accessPrompt, fieldsPrompt } = await import('./choice-prompts.ts');
            return question === 'access'
              ? accessPrompt({
                  ...opts,
                  message: 'Which providers do you want to use?',
                  options,
                  initial,
                })
              : fieldsPrompt({
                  ...opts,
                  message: 'Where should we look by default?',
                  // #179: the fields are the scout's default; a named target is researched whatever they are.
                  hint: `Used by ${this.context.commandName} go when it picks a problem. ${this.context.commandName} run CH-N is unaffected.`,
                  options,
                  initial,
                });
          })
        );
      },
      solverSeed: async () =>
        result(
          await p.confirm({
            ...opts,
            message: 'Use standing research instructions (solver seed) for solves?',
            initialValue: true,
          })
        ),
      harness: {
        install: async (provider, _found, command) =>
          result(
            await p.confirm({
              ...opts,
              message: `Install ${harnesses[provider].name} now? This runs: ${command}`,
              initialValue: false,
            })
          ),
        afterFailure: async (provider, _command, step) =>
          result(
            await p.select({
              ...opts,
              message:
                step === 'install'
                  ? `The ${harnesses[provider].name} install did not finish`
                  : `${harnesses[provider].name} sign-in did not finish`,
              initialValue: 'retry' as const,
              options: [
                { value: 'retry' as const, label: step === 'install' ? 'Retry the install' : 'Retry the sign-in' },
                { value: 'skip' as const, label: `Set ${providerNames[provider]} aside for this setup` },
              ],
            })
          ),
        signIn: async (provider, command) =>
          result(
            await p.confirm({
              ...opts,
              message:
                provider === 'anthropic'
                  ? `Sign in to ${harnesses[provider].name} now? This opens ${command}: sign in with /login, then leave with /exit.`
                  : `Sign in to ${harnesses[provider].name} now? This runs: ${command}`,
              initialValue: true,
            })
          ),
      },
    };
  }
  /**
   * One choice from a short list, or null when this is not an interactive terminal (nothing is then chosen
   * on the participant's behalf). Cancelling throws PromptCancelled.
   */
  async choose<T extends string>(
    message: string,
    options: readonly { value: T; label: string; hint?: string }[],
    initialValue: T,
    signal: AbortSignal
  ): Promise<T | null> {
    signal.throwIfAborted();
    if (!usesClack(this.context) || !this.context.stdin?.isTTY) return null;
    const prompts = await import('@clack/prompts');
    const io = {
      input: this.context.stdin as Readable,
      output: this.context.stdout as Writable,
      signal,
      message,
      initialValue,
      options: options.map(({ value, label, hint }) => ({
        value,
        label,
        ...(hint ? { hint: sanitizeTerminalText(hint) } : {}),
      })),
    };
    const result = await this.prompt(async () => {
      if (io.options.some((row) => row.hint)) {
        const { isAccessible, getRows, getColumns } = await import('@clack/core');
        // On very small screens or in screen-reader mode keep Clack's built-in select with inline hints.
        if (!isAccessible() && getRows(io.output) >= 10 && getColumns(io.output) >= 40) {
          const { attemptPrompt } = await import('./choice-prompts.ts');
          return attemptPrompt(io);
        }
      }
      return prompts.select<T>({ ...io, options: io.options as Parameters<typeof prompts.select<T>>[0]['options'] });
    });
    if (typeof result === 'symbol') throw new PromptCancelled();
    signal.throwIfAborted();
    return result;
  }
  /** Whether questions can be asked here: an interactive terminal. */
  interactive(): boolean {
    return usesClack(this.context) && !!this.context.stdin?.isTTY;
  }
  /**
   * #157: once a search has ranked its candidates, one question before the next is screened: Start (enter) or Show
   * other candidates, which lists the ranked candidates with the next one first. Returns `start`, or the catalog
   * number of another candidate. Escape or Ctrl+C throws PromptCancelled.
   */
  async nextCandidate(
    candidates: readonly {
      readonly rank: number;
      readonly targetNo: number | null;
      readonly title: string | null;
      /** E2 (go-v2.30): earlier runs tried its exact statement. */
      readonly triedBefore?: boolean;
    }[],
    nextRank: number,
    signal: AbortSignal
  ): Promise<'start' | number> {
    const prompts = await import('@clack/prompts');
    const opts = { input: this.context.stdin as Readable, output: this.context.stdout as Writable, signal };
    const name = (candidate: (typeof candidates)[number]) =>
      candidate.targetNo === null
        ? `candidate ${candidate.rank}`
        : `CH-${candidate.targetNo}${candidate.title ? ` ${sanitizeTerminalText(candidate.title, { maxLength: 80 })}` : ''}`;
    const next = candidates.find((candidate) => candidate.rank === nextRank)!;
    const others = candidates.filter((candidate) => candidate.rank !== nextRank && candidate.targetNo !== null);
    const first = await this.prompt(() =>
      prompts.select<'start' | 'other'>({
        ...opts,
        message: `Next: ${name(next)}`,
        initialValue: 'start',
        options: [
          { value: 'start', label: 'Start' },
          ...(others.length ? [{ value: 'other' as const, label: 'Show other candidates' }] : []),
        ],
      })
    );
    // A lease lost while the participant decides ends the question with the lease's own error.
    signal.throwIfAborted();
    if (typeof first === 'symbol') throw new PromptCancelled();
    if (first === 'start') return 'start';
    const chosen = await this.prompt(() =>
      prompts.select<number>({
        ...opts,
        message: 'Ranked candidates',
        initialValue: next.rank,
        options: [next, ...others].map((candidate) => ({
          value: candidate.rank,
          label: `${name(candidate)}${candidate.rank === nextRank ? ' (next)' : ''}${candidate.triedBefore ? ' (tried before)' : ''}`,
        })),
      })
    );
    // A lease lost while the participant decides ends the question with the lease's own error.
    signal.throwIfAborted();
    if (typeof chosen === 'symbol') throw new PromptCancelled();
    return chosen === nextRank ? 'start' : others.find((candidate) => candidate.rank === chosen)!.targetNo!;
  }
  /**
   * #157: a notice to read and accept before anything is done: enter continues and choosing Cancel declines;
   * escape or Ctrl+C interrupts. Null when this is not an interactive terminal.
   */
  async acknowledge(notice: string, signal: AbortSignal, message = 'Continue?'): Promise<boolean | null> {
    signal.throwIfAborted();
    if (!usesClack(this.context) || !this.context.stdin?.isTTY) return null;
    await this.line(notice, Number.MAX_SAFE_INTEGER, true);
    const prompts = await import('@clack/prompts');
    const result = await this.prompt(() =>
      prompts.confirm({
        input: this.context.stdin as Readable,
        output: this.context.stdout as Writable,
        signal,
        message,
        active: 'Continue',
        inactive: 'Cancel',
        initialValue: true,
      })
    );
    signal.throwIfAborted();
    // Escape or Ctrl+C interrupts, as at every other prompt; choosing Cancel declines.
    if (typeof result === 'symbol') throw new PromptCancelled();
    return result;
  }
  /** Enter answers `initial`: No, unless the caller's question is only whether to go on. */
  async confirm(message: string, signal: AbortSignal, initial = false): Promise<boolean | null> {
    signal.throwIfAborted();
    if (!usesClack(this.context) || !this.context.stdin?.isTTY) return null;
    const prompts = await import('@clack/prompts');
    const result = await this.prompt(() =>
      prompts.confirm({
        input: this.context.stdin as Readable,
        output: this.context.stdout as Writable,
        signal,
        message,
        initialValue: initial,
      })
    );
    if (typeof result === 'symbol') throw new PromptCancelled();
    signal.throwIfAborted();
    return result;
  }
  async inputText(
    message: string,
    initialValue: string,
    validate: (value: string) => string | undefined,
    signal: AbortSignal
  ): Promise<string | null> {
    signal.throwIfAborted();
    if (!usesClack(this.context) || !this.context.stdin?.isTTY) return null;
    const prompts = await import('@clack/prompts');
    const result = await this.prompt(() =>
      prompts.text({
        input: this.context.stdin as Readable,
        output: this.context.stdout as Writable,
        signal,
        message,
        initialValue,
        validate: (value) => validate(value ?? ''),
      })
    );
    if (typeof result === 'symbol') throw new PromptCancelled();
    signal.throwIfAborted();
    return result;
  }
  /** #54: close an interrupted non-laned step, or null when this is not an interactive terminal. */
  closurePrompts(): AttemptClosurePrompts | null {
    const stdin = this.context.stdin as MultilineInput | undefined;
    if (!usesClack(this.context) || !stdin?.isTTY || typeof stdin.setRawMode !== 'function') return null;
    return {
      close: async (step, signal) => {
        signal.throwIfAborted();
        const prompts = await import('@clack/prompts');
        const result = await this.prompt(() =>
          prompts.select<AttemptClosureChoice>({
            input: this.context.stdin as Readable,
            output: this.context.stdout as Writable,
            signal,
            message: 'Close this interrupted attempt?',
            // Never preselect closing: it ends this step for good.
            initialValue: 'later',
            options: [
              {
                value: 'close',
                // Closing itself sends nothing; a search then runs its next authorized cycle, which may call a provider.
                label:
                  step.next === 'search'
                    ? 'Close this attempt (sends nothing to a provider) and continue the search'
                    : 'Close this attempt (sends nothing to a provider)',
              },
              { value: 'later', label: 'Leave it as it is for now' },
            ],
          })
        );
        if (typeof result === 'symbol') throw new PromptCancelled();
        signal.throwIfAborted();
        return result;
      },
    };
  }
  /** The `target` editor and decisions, or null when this is not an interactive terminal. */
  targetPrompts(): TargetPrompts | null {
    const stdin = this.context.stdin as MultilineInput | undefined;
    if (!usesClack(this.context) || !stdin?.isTTY || typeof stdin.setRawMode !== 'function') return null;
    return {
      text: (initialValue, signal) =>
        this.prompt(() =>
          readMultiline({
            input: stdin,
            output: this.context.stdout as unknown as MultilineOutput,
            signal,
            message: initialValue
              ? 'Edit your description of the problem.'
              : 'Describe the problem you want to attempt: its exact statement, where it appears, and any scope.',
            ...(initialValue === undefined ? {} : { initialValue }),
            maxBytes: targetTextBytes,
            color: this.context.env.NO_COLOR === undefined,
            validate: (value) =>
              targetTextSchema.safeParse(value).success
                ? undefined
                : 'Enter nonblank text of well-formed characters (at most 32 KiB).',
          })
        ),
      decision: async (_proposal, options, signal) => {
        signal.throwIfAborted();
        const prompts = await import('@clack/prompts');
        const result = await this.prompt(() =>
          prompts.select<TargetDecision>({
            input: this.context.stdin as Readable,
            output: this.context.stdout as Writable,
            signal,
            message: options.includes('confirm') ? 'Attempt exactly this problem?' : 'How do you want to continue?',
            // Never preselect Yes: confirming authorizes a screen and paid solves.
            initialValue: options.includes('revise') ? 'revise' : 'decline',
            options: options.map((value) => ({ value, label: decisionLabels[value] })),
          })
        );
        if (typeof result === 'symbol') throw new PromptCancelled();
        signal.throwIfAborted();
        return result;
      },
      recovery: async (state, options, signal) => {
        signal.throwIfAborted();
        const prompts = await import('@clack/prompts');
        const result = await this.prompt(() =>
          prompts.select<TargetRecoveryChoice>({
            input: this.context.stdin as Readable,
            output: this.context.stdout as Writable,
            signal,
            message:
              state === 'failed'
                ? 'The resolver failed. How do you want to continue?'
                : 'The resolver outcome is uncertain. How do you want to continue?',
            // Never preselect a choice that sends work or ends the target.
            initialValue: 'later',
            options: options.map((value) => ({ value, label: recoveryLabels[value] })),
          })
        );
        if (typeof result === 'symbol') throw new PromptCancelled();
        signal.throwIfAborted();
        return result;
      },
    };
  }
  async continueSearch(signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    if (!usesClack(this.context) || !this.context.stdin?.isTTY) return false;
    const prompts = await import('@clack/prompts');
    const p = {
      confirm: (args: Parameters<typeof prompts.confirm>[0]) => this.prompt(() => prompts.confirm(args)),
      select: <T>(args: Parameters<typeof prompts.select<T>>[0]) => this.prompt(() => prompts.select<T>(args)),
      password: (args: Parameters<typeof prompts.password>[0]) => this.prompt(() => prompts.password(args)),
    };
    const result = await p.select({
      input: this.context.stdin as Readable,
      output: this.context.stdout as Writable,
      signal,
      message: 'Search up to three more candidates?',
      initialValue: 'stop',
      options: [
        { value: 'stop', label: 'Stop' },
        { value: 'continue', label: 'Continue' },
      ],
    });
    if (typeof result === 'symbol') throw new PromptCancelled();
    signal.throwIfAborted();
    return result === 'continue';
  }
  async abandonUnknown(task: ExecutionRequest['task'], signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    await this.line(
      `${providerNames[task.model.provider]}: ${roleNames[task.kind]} has an unknown outcome. It may still be running or may have been billed without a visible result. Abandoning stops waiting for this execution; it does not cancel or repeat the remote call. Later evidence is retained but cannot reopen this slot.`
    );
    if (!usesClack(this.context) || !this.context.stdin?.isTTY) {
      await this.line(
        `No abandonment was confirmed. Run ${this.context.commandName} resume in an interactive terminal to decide.`
      );
      return false;
    }
    const prompts = await import('@clack/prompts');
    const result = await this.prompt(() =>
      prompts.confirm({
        input: this.context.stdin as Readable,
        output: this.context.stdout as Writable,
        signal,
        message: `Abandon the unknown ${providerNames[task.model.provider]} ${roleNames[task.kind]}?`,
        initialValue: false,
      })
    );
    if (typeof result === 'symbol') throw new PromptCancelled();
    signal.throwIfAborted();
    return result;
  }
}
