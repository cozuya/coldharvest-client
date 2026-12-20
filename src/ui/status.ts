// One live region belongs to LocalUi. It never reads stdin or renders provider prose,
// tool arguments, session identities or prompts. Durable Clack output suspends it.
// Rows follow Clack's guide: a running step leads with the spinner frame, every other row with the
// guide bar. Ctrl+C reaches the process as SIGINT because nothing here touches the input.
import { memoryScopeNotice } from '../providers/memory-scope.ts';
import { styleText } from 'node:util';
import { S_BAR, unicode } from '@clack/prompts';
import type { OutputStream } from '../context.ts';
import type { SpinnerEnd } from '../spinner.ts';
import type { ExecutionRequest, ExecutionOutcome, ProviderEvent, ModelPlan } from '../providers/types.ts';
import type { TransferProgress } from '../workflow/transfer.ts';
import { sanitizeTerminalText, textCells, truncateCells, wrapText } from '../text.ts';
import { providerNames } from './names.ts';
import { providerFailure } from './provider-failure.ts';

import { elapsedText } from './stage.ts';

export { providerNames };
export const roleNames = {
  scout: 'scouting',
  novelty: 'prior-resolution screen',
  quick_screen: 'quick screening',
  solve_preparation: 'private prompt preparation',
  solve: 'initial solve',
  critique: 'fresh critique',
  target_resolution: 'target resolution',
};
type Task = ExecutionRequest['task'];
type Row = {
  model: ModelPlan;
  taskId: string | null;
  role: string;
  state: string;
  started: number | null;
  ended: number | null;
  effectiveModel: string | null;
  effectiveEffort: string | null;
};
/** A lane of a live step: one provider's (or one part's) share of the work, with its own timer. */
export type LaneEnd = SpinnerEnd | 'skip';
export type LaneView = {
  readonly name: string;
  readonly state: string;
  /** Null while the lane is untimed (waiting its turn): it shows no symbol and no time. */
  readonly started: number | null;
  readonly ended: number | null;
  readonly end: LaneEnd | null;
  /** Client #41: live progress text, cut to the row when drawn instead of wrapping (so any resize still fits). */
  readonly fit?: boolean;
};
type Step = {
  label: string;
  subject: string;
  started: number;
  lanes: Map<string, LaneView>;
  footer: string | null;
  // Client #41: an optional footer gives way before the live region falls back to durable lines.
  optionalFooter?: boolean;
};
// Text is wrapped before colour is applied; `mark` names the one symbol (at a string index of the
// unwrapped text) that is coloured afterwards, so a colour sequence is never split or counted as cells.
type Line = {
  lead: 'frame' | 'bar';
  text: string;
  indent?: number;
  mark?: { at: number; plain: string; styled: string };
};
const ESC = '\x1b[';
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
export const FRAMES = unicode ? ['◒', '◐', '◓', '◑'] : ['•', 'o', 'O', '0'];
// Redraws often enough to animate the frame; the timers themselves change once a second.
const REDRAW_MS = 250;
const safe = (text: string) => sanitizeTerminalText(text, { maxLength: 256 });
/** Pads to `cells` terminal cells (wide characters count twice). */
const pad = (text: string, cells: number) => text + ' '.repeat(Math.max(0, cells - textCells(text)));
export function laneSymbol(end: LaneEnd): string {
  if (end === 'skip') return unicode ? '–' : '-';
  return end === 'success' ? (unicode ? '✓' : '+') : end === 'cancel' ? (unicode ? '■' : 'x') : unicode ? '✗' : 'x';
}
export function styledLaneSymbol(end: LaneEnd): string {
  if (end === 'skip') return styleText('cyan', laneSymbol(end));
  return styleText(end === 'success' ? 'green' : 'red', laneSymbol(end));
}
// Provider metadata arrives before evidence can be checked for private prompt echoes.
// Only public enum values or the already-pinned requested model may be rendered.
export function reportedEffort(value: string | null): string {
  return value === null
    ? 'unconfirmed'
    : ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(value)
      ? value
      : 'unrecognized (private evidence)';
}
function reportedModel(row: Row): string {
  return row.effectiveModel === null
    ? 'unconfirmed'
    : row.effectiveModel === row.model.modelId
      ? safe(row.model.modelId)
      : 'different (private evidence)';
}
export class StatusBoard {
  private readonly providers = new Map<ModelPlan['provider'], Row>();
  private readonly transfers = new Map<string, TransferProgress>();
  private readonly steps = new Map<number, Step>();
  private nextStep = 1;
  private frameIndex = 0;
  private timer: NodeJS.Timeout | undefined;
  private drawn: number[] = [];
  private closed = false;
  private suspended = true;
  private readonly restore = () => {
    if (this.drawn.length) this.output.write(`${ESC}?25h`);
  };
  private readonly output: OutputStream;
  private readonly now: () => number;
  constructor(output: OutputStream, now = () => performance.now()) {
    this.output = output;
    this.now = now;
  }

  plan(models: readonly ModelPlan[]) {
    for (const model of models)
      if (!this.providers.has(model.provider))
        this.providers.set(model.provider, {
          model,
          taskId: null,
          role: 'waiting',
          state: 'waiting',
          started: null,
          ended: null,
          effectiveModel: null,
          effectiveEffort: null,
        });
  }
  task(task: Task): string {
    this.providers.set(task.model.provider, {
      model: task.model,
      taskId: task.id,
      role: roleNames[task.kind],
      state: 'preparing',
      started: this.now(),
      ended: null,
      effectiveModel: null,
      effectiveEffort: null,
    });
    return `${providerNames[task.model.provider]}: ${roleNames[task.kind]}; requested ${safe(task.model.modelId)}, effort ${safe(task.model.effort)}; effective identity unconfirmed.`;
  }
  event(task: Task, event: ProviderEvent): string | null {
    const row = this.providers.get(task.model.provider);
    // Client #41: live progress is shown only by the go-v2 progress lanes.
    if (!row || row.taskId !== task.id || event.kind === 'harness' || event.kind === 'progress') return null;
    if (event.kind === 'identity') {
      if (
        row.effectiveModel === event.identity.effectiveModel &&
        row.effectiveEffort === event.identity.effectiveEffort
      )
        return null;
      row.effectiveModel = event.identity.effectiveModel;
      row.effectiveEffort = event.identity.effectiveEffort;
      return `${providerNames[task.model.provider]}: effective model ${reportedModel(row)}, effort ${reportedEffort(row.effectiveEffort)}.`;
    }
    // #179 W8o: a computing session without its memory limit says so, with why.
    if (event.kind === 'memory')
      return `${providerNames[task.model.provider]}: ${row.role} ${memoryScopeNotice(event.failure)}`;
    const state =
      event.kind === 'stop'
        ? `stopped (${providerFailure(event.reason, undefined, task.profile)})`
        : event.activity === 'retrieval'
          ? 'retrieving sources'
          : event.activity;
    if (state === row.state) return null;
    row.state = state;
    if (event.kind === 'stop') row.ended = this.now();
    return `${providerNames[task.model.provider]}: ${row.role} — ${state}.`;
  }
  received(task: Task, outcome: ExecutionOutcome) {
    const row = this.providers.get(task.model.provider);
    if (!row || row.taskId !== task.id) return;
    row.state = outcome.failure
      ? `stopped (${providerFailure(outcome.failure, outcome.profile?.control, task.profile)})`
      : outcome.state === 'returned'
        ? 'received locally'
        : 'outcome uncertain';
    row.effectiveModel = outcome.identity.effectiveModel;
    row.effectiveEffort = outcome.identity.effectiveEffort;
    row.ended = this.now();
    return row.started === null ? null : Math.max(0, Math.floor((row.ended - row.started) / 1000));
  }
  interrupted(task: Task) {
    const row = this.providers.get(task.model.provider);
    if (!row || row.taskId !== task.id) return;
    row.state = 'needs recovery';
    row.ended ??= this.now();
  }
  transfer(event: TransferProgress): string | null {
    const key = `${event.direction}:${event.artifactId}`;
    const previous = this.transfers.get(key);
    this.transfers.set(key, event);
    // Plain output reports each file only at its actual finalization/verification.
    return event.complete && !previous?.complete ? this.transferLine(event.direction) : null;
  }
  /** Opens a live step; its row shows the label and a growing timer until it is closed. */
  openStep(label: string, subject = ''): number {
    const id = this.nextStep++;
    this.steps.set(id, { label, subject, started: this.now(), lanes: new Map(), footer: null });
    return id;
  }
  /**
   * Adds or updates a lane. Its timer starts when it is first timed (by default on first sight); an end
   * freezes it with the end's symbol. An untimed lane that ends shows its symbol but no time.
   */
  lane(id: number, name: string, state: string, end: LaneEnd | null = null, timed = true, fit = false) {
    const step = this.steps.get(id);
    if (!step) return;
    const previous = step.lanes.get(name);
    // A lane that ended and runs again (a retry by the same provider) starts a new timer.
    const restarted = previous?.ended != null && end === null && timed;
    // Client-go F: a lane made untimed again (waiting for an answer) loses its timer; timed again, it starts anew.
    const started =
      !timed && end === null
        ? null
        : restarted
          ? this.now()
          : (previous?.started ?? (timed && end === null ? this.now() : null));
    step.lanes.set(name, {
      name,
      state,
      started,
      ended: end === null || started === null ? null : (previous?.ended ?? this.now()),
      end,
      ...(fit && end === null ? { fit: true } : {}),
    });
  }
  /** Client #41: the footer a step shows now (an optional one may have given way). */
  /** Client-go F: a wait (for the participant's answer) leaves the step's own timer. */
  excludeTime(id: number, ms: number): void {
    const step = this.steps.get(id);
    if (step && ms > 0) step.started = Math.min(this.now(), step.started + ms);
  }
  footerOf(id: number): string | null {
    return this.steps.get(id)?.footer ?? null;
  }
  /** #92: the step's lanes as they stand (for a durable fallback when the live region stops fitting). */
  stepLanes(id: number): readonly LaneView[] {
    return [...(this.steps.get(id)?.lanes.values() ?? [])];
  }
  /** One line under the step's lanes (a meter or a note), or null to remove it. */
  footer(id: number, text: string | null, optional = false) {
    const step = this.steps.get(id);
    if (!step) return;
    step.footer = text;
    step.optionalFooter = optional;
  }
  /** Client #41: removes every optional footer; true when one was removed. */
  dropOptionalFooters(): boolean {
    let dropped = false;
    for (const step of this.steps.values())
      if (step.footer !== null && step.optionalFooter) {
        step.footer = null;
        dropped = true;
      }
    return dropped;
  }
  /** #179: a live step's work grew (the critique's step through the run's wrap-up): its row reads `label` from now. */
  relabel(id: number, label: string): void {
    const step = this.steps.get(id);
    if (step) step.label = label;
  }
  /** Closes a step and returns its elapsed time and lanes (every running lane ends with the step). */
  closeStep(id: number): { elapsed: number; lanes: LaneView[] } | null {
    const step = this.steps.get(id);
    if (!step) return null;
    this.steps.delete(id);
    const now = this.now();
    return {
      elapsed: now - step.started,
      lanes: [...step.lanes.values()].map((lane) =>
        lane.ended === null && lane.started !== null ? { ...lane, ended: now } : lane
      ),
    };
  }
  private transferLine(direction: TransferProgress['direction']) {
    const values = [...this.transfers.values()].filter((event) => event.direction === direction);
    const bytes = values.reduce((sum, event) => sum + event.bytes, 0);
    const total = values.reduce((sum, event) => sum + event.total, 0);
    const files = values.filter((event) => event.complete).length;
    return direction === 'upload'
      ? `Upload: ${bytes}/${total} known bytes acknowledged; ${files}/${values.length} artifacts finalized.`
      : `Download: ${bytes}/${total} known bytes read; ${files}/${values.length} files verified.`;
  }
  private stepLines(step: Step, frame: string): Line[] {
    const now = this.now();
    const lines: Line[] = [{ lead: 'frame', text: `${safe(step.label)} · ${elapsedText(now - step.started)}` }];
    const nameCells = Math.max(0, ...[...step.lanes.values()].map((lane) => textCells(safe(lane.name))));
    // Client #41: a live progress lane is cut to its row (lead, name, symbol, timer) rather than wrapped.
    const columns = Math.max(1, this.output.columns ?? 80);
    // States are padded to one width, so the room for each is set by the step's widest timer.
    const widestTime = Math.max(
      0,
      ...[...step.lanes.values()].map((lane) =>
        lane.started === null ? 0 : textCells(`  ${elapsedText((lane.ended ?? now) - lane.started)}`)
      )
    );
    const room = columns - 4 - 2 - nameCells - 2 - 2 - widestTime - 1;
    const lanes = [...step.lanes.values()].map((lane) =>
      lane.fit && textCells(safe(lane.state)) > room ? { ...lane, state: truncateCells(safe(lane.state), room) } : lane
    );
    // Padding never takes a row past the width; a longer settled state keeps its own length.
    const stateCells = Math.min(Math.max(0, room), Math.max(0, ...lanes.map((lane) => textCells(safe(lane.state)))));
    for (const lane of lanes) {
      const lead = `${pad(safe(lane.name), nameCells)}  `;
      const plain = lane.end !== null ? laneSymbol(lane.end) : lane.started === null ? ' ' : frame;
      const time = lane.started === null ? '' : `  ${elapsedText((lane.ended ?? now) - lane.started)}`;
      lines.push({
        lead: 'bar',
        indent: 2,
        text: `${lead}${plain} ${lane.started === null ? safe(lane.state) : pad(safe(lane.state), stateCells)}${time}`,
        mark: {
          at: lead.length,
          plain,
          styled: lane.end !== null ? styledLaneSymbol(lane.end) : styleText('magenta', plain),
        },
      });
    }
    if (step.footer !== null) lines.push({ lead: 'bar', text: safe(step.footer) });
    return lines;
  }
  private lines(frame = FRAMES[this.frameIndex % FRAMES.length] ?? ''): Line[] {
    const lines: Line[] = [];
    for (const step of this.steps.values()) lines.push(...this.stepLines(step, frame));
    for (const [provider, row] of this.providers) {
      const elapsed = row.started === null ? null : (row.ended ?? this.now()) - row.started;
      lines.push({
        lead: 'bar',
        text: `${providerNames[provider]}: ${row.role} | ${row.state}${elapsed === null ? '' : ` | ${elapsedText(elapsed)}`}`,
      });
      lines.push({
        lead: 'bar',
        text: `Requested ${safe(row.model.modelId)} / ${safe(row.model.effort)}; effective ${reportedModel(row)} / ${reportedEffort(row.effectiveEffort)}`,
      });
    }
    for (const direction of ['upload', 'download'] as const)
      if ([...this.transfers.values()].some((event) => event.direction === direction))
        lines.push({ lead: 'bar', text: this.transferLine(direction) });
    return lines;
  }
  private visibleDrawnRows() {
    const columns = Math.max(1, this.output.columns ?? 80);
    const rows = this.drawn.reduce((sum, cells) => sum + Math.max(1, Math.ceil(cells / columns)), 0);
    // A resize can already have moved part of the old region above the viewport.
    return Math.min(rows, Math.max(0, (this.output.rows ?? 24) - 1));
  }
  private clear() {
    if (!this.drawn.length) return;
    const reachable = this.visibleDrawnRows();
    this.output.write(`\r${reachable ? `${ESC}${reachable}A` : ''}${ESC}J${ESC}?25h`);
    this.drawn = [];
  }
  private frame(): string[] | null {
    const columns = Math.max(1, this.output.columns ?? 80);
    const frame = FRAMES[this.frameIndex % FRAMES.length] ?? '';
    const lines = this.lines(frame);
    // Every row needs its lead, its indent and the wrapper's ten-cell minimum, with the last column free.
    if (!lines.length || lines.some(({ indent = 0 }) => columns - 4 - indent < 10)) return null;
    const bar = `${styleText('gray', unicode ? S_BAR : '|')}  `;
    const colour = (part: string, mark: Line['mark']) =>
      mark && part.slice(mark.at, mark.at + mark.plain.length) === mark.plain
        ? part.slice(0, mark.at) + mark.styled + part.slice(mark.at + mark.plain.length)
        : part;
    // Three cells of lead, and the last column stays free so a full row never wraps by itself.
    const rendered = lines.flatMap(({ lead, text, mark, indent = 0 }) =>
      wrapText(text, columns - 4 - indent).map((part, index) =>
        lead === 'frame' && index === 0
          ? `${styleText('magenta', frame)}  ${part}`
          : bar + ' '.repeat(indent) + (index === 0 ? colour(part, mark) : part)
      )
    );
    // A solve and its critique can overlap. Pin the selected problem only once. On short terminals
    // the lanes and their timers take priority over this reminder of the durable target card.
    const subject = [...this.steps.values()].find((step) => step.subject)?.subject;
    if (subject && rendered.length + 2 < (this.output.rows ?? 24))
      rendered.unshift(bar + styleText('cyan', truncateCells(safe(subject), columns - 4)));
    // A guide line separates the region from the durable output above it, as Clack's spinner does.
    rendered.unshift(styleText('gray', unicode ? S_BAR : '|'));
    // Reserve the final blank line. Oversized live regions cannot be erased once
    // they scroll above the viewport; LocalUi uses durable transitions instead.
    return rendered.length < (this.output.rows ?? 24) ? rendered : null;
  }
  canRender(): boolean {
    return this.frame() !== null;
  }
  /** Client #41: whether the live region would still render with this footer under the step. */
  fitsFooter(id: number, text: string | null): boolean {
    const step = this.steps.get(id);
    if (!step) return false;
    const previous = step.footer;
    step.footer = text;
    try {
      return this.frame() !== null;
    } finally {
      step.footer = previous;
    }
  }
  private draw = () => {
    if (this.closed || this.suspended) return;
    // Client #41: an optional footer gives way when the region would not otherwise fit (a resize, a new step).
    let rendered = this.frame();
    if (!rendered && this.dropOptionalFooters()) rendered = this.frame();
    this.frameIndex++;
    if (!rendered) {
      this.clear();
      return;
    }
    const previous = this.visibleDrawnRows();
    const hide = this.drawn.length ? '' : `${ESC}?25l`;
    const up = previous ? `${ESC}${previous}A` : '';
    const rows = rendered.map((line) => `${ESC}2K${line}\r\n`).join('');
    const eraseTail = previous > rendered.length ? `${ESC}J` : `${ESC}2K`;
    this.output.write(`${ESC}?2026h${hide}\r${up}${rows}${eraseTail}${ESC}?2026l`);
    // Only visible cells occupy the terminal; colour sequences must not count as rows to erase.
    this.drawn = rendered.map((line) => textCells(line.replace(ANSI, '')));
  };
  suspend() {
    this.suspended = true;
    clearInterval(this.timer);
    this.timer = undefined;
    this.clear();
  }
  resume() {
    if (this.closed) return;
    this.suspended = false;
    this.draw();
    if (!this.timer) {
      process.removeListener('exit', this.restore);
      process.once('exit', this.restore);
      this.timer = setInterval(this.draw, REDRAW_MS);
      this.timer.unref();
    }
  }
  close() {
    this.suspend();
    this.closed = true;
    process.removeListener('exit', this.restore);
  }
}
