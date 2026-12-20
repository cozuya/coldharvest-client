// #92 B2: the progress of `go`, `run` and `resume` as live steps. Each phase of the workflow is one step:
// its providers are lanes with their own timers, and the step collapses to one durable line once all of its
// lanes have settled and other work has started, or when the command stops. Providers run independently, so
// one provider's critique can run beside the other's solve: each role keeps its own step until its lanes
// settle. The ranked candidates of a search are one step whose rows tick down as they are screened.
// Display only: nothing here decides anything about the run.
import type { LaunchWorkflow } from './session.ts';
import type { LiveStep } from '../ui/local.ts';
import { providerName } from '../ui/names.ts';
import { sanitizeTerminalText, textCells, truncateCells } from '../text.ts';
import { fallbackLine, type ScoutSource } from './target-source.ts';
import type { LiveProgress } from '../providers/live-progress.ts';

export interface ProgressUi {
  step(label: string, subject?: string): Promise<LiveStep>;
  line(text: string): Promise<void>;
  /** Client #41: whether lanes redraw in place; otherwise every lane change is a durable line. */
  animates?(): boolean;
  /** Client #41: the terminal's width in cells, so live text is cut to fit instead of wrapping. */
  width?(): number;
}
/** Cuts text to `cells` terminal cells (wide characters count two), ending with an ellipsis when cut. */
const fit = (text: string, cells: number) => truncateCells(text, cells);
/** Client #41: without a live region, a running lane's counts are written at most this often. */
const durableProgressMs = 5 * 60_000;
/**
 * Client-go H: while a scout runs, a durable "still working" line at most this often, with the elapsed time and what
 * the stream has shown so far. It needs no stream event, so a long silent stretch still shows the scout is working.
 */
const heartbeatMs = 5 * 60_000;
const heartbeatCheckMs = 15_000;
const elapsedWords = (ms: number) => {
  const m = Math.floor(ms / 60_000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
};
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const tokens = (n: number) =>
  n < 1000 ? `${n}` : n < 999_500 ? `${Math.round(n / 1000)}k` : `${(n / 1_000_000).toFixed(1)}M`;
/**
 * A running lane's counts: searches, pages read, commands, files and output tokens, only those seen. Within `cells`
 * the least telling parts (files, then pages, then searches) are left out first.
 */
export function progressCounts(progress: LiveProgress, cells = Number.POSITIVE_INFINITY): string {
  const parts: Array<[number, string]> = [];
  if (progress.searches) parts.push([2, count(progress.searches, 'search', 'searches')]);
  if (progress.reads) parts.push([1, count(progress.reads, 'page')]);
  if (progress.commands) parts.push([4, count(progress.commands, 'command')]);
  if (progress.files) parts.push([0, count(progress.files, 'file')]);
  if (progress.outputTokens)
    parts.push([3, `${tokens(progress.outputTokens)} ${progress.outputTokens === 1 ? 'token' : 'tokens'}`]);
  const text = () => parts.map(([, part]) => part).join(' · ');
  while (parts.length && textCells(text()) > cells) {
    const least = parts.reduce((low, part, i) => (part[0] < parts[low]![0] ? i : low), 0);
    parts.splice(least, 1);
  }
  return text();
}
/** The line under the lanes: the latest action of the provider that last reported. */
export function progressDetail(name: string, progress: LiveProgress): string | null {
  return progress.action ? `↳ ${name}: ${progress.action}` : null;
}
type Ranked = NonNullable<LaunchWorkflow['ranked']>;
type Candidate = Ranked['candidates'][number];

/** The live label of each role's step and the line it collapses to. */
const phases: Record<string, { readonly live: string; readonly done: string }> = {
  scout: { live: 'Scouting for open problems', done: 'Scouted' },
  quick_screen: { live: 'Quick screening', done: 'Quick screen finished' },
  novelty: { live: 'Screening for earlier resolution', done: 'Screened for earlier resolution' },
  target_resolution: { live: 'Resolving the target', done: 'Target resolved' },
  solve_preparation: { live: 'Preparing the solve brief', done: 'Solve brief prepared' },
  solve: { live: 'Solving', done: 'Solver finished' },
  critique: { live: 'Critiquing', done: 'Critiqued' },
  // #179: the run's wrap-up (a subfield helper refresh) after it is saved, where no critique step is open to hold it.
  wrap_up: { live: 'Wrapping up', done: 'Wrapped up' },
};
/** #179 (the owner's call): the critique's step while the run's wrap-up runs in it, and its line once both are done. */
export const critiqueWrapUp = 'Critique and wrap-up';
// The ranked candidates' screens show in their list instead of a step of their own.
const screens = new Set(['novelty', 'quick_screen']);
const words = (value: string) => value.replaceAll('_', ' ');
const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;

interface Phase {
  readonly role: string;
  readonly step: LiveStep;
  // The step's live label, without its ellipsis.
  live: string;
  // #179: the step holds the run's wrap-up too; its line is its label with the step's own time.
  wrapping?: boolean;
  // Lanes by provider name: true returned, false stopped, null still running (not settled).
  readonly lanes: Map<string, boolean | null>;
  // Lanes whose delivery was kept only as evidence: their outcome is said in the collapsed line too.
  readonly evidenceOnly: Set<string>;
  // Client #41: each running lane's base state ('working' or a correction), when its counts were last written, and
  // its latest action line.
  readonly base: Map<string, string>;
  readonly written: Map<string, number>;
  readonly details: Map<string, string>;
  // The lane state each running lane last showed, so an unchanged state is not set again.
  readonly shown: Map<string, string>;
  // Client-go H: when each running lane started, its latest progress, and when it last had a durable line.
  readonly started: Map<string, number>;
  readonly latest: Map<string, LiveProgress>;
  readonly beaten: Map<string, number>;
  // #156 F–I 3: lanes whose work is done and whose results are being delivered (an evidence upload can be slow).
  readonly delivering: Set<string>;
  // The footer text as last set, so an unchanged footer is not set again.
  footerText: string | null;
  // The provider whose action the footer shows.
  footer: string | null;
}
interface List {
  status?: string;
  screeningRank?: number;
  /** Client-go F: the candidate whose screen waits for the participant's answer, untimed until it is given. */
  waiting?: number;
  /** When that wait began, so it is left out of the list's own timer too. */
  waitingSince?: number;
  readonly scoutTaskId: string;
  readonly step: LiveStep;
  readonly states: Map<number, string>;
  // Whether a candidate is still waiting or being screened, as of the latest workflow.
  open: boolean;
  // Ranks whose screen was seen running in this command, so a selection replayed by `resume` claims no time.
  readonly timed: Set<number>;
  // Each row's name, fixed when the row first appears: its rank and, from go-v2.13, catalog number and title.
  readonly names: Map<number, string>;
  readonly numbers: Map<number, number>;
  closed: boolean;
}

export class GoProgress {
  /** The catalog label already shown by the controller when this target was revealed. */
  subject = '';
  private readonly phases = new Map<string, Phase>();
  // #179: the step kept open through the run's wrap-up, after the drive has stopped.
  private held: Phase | null = null;
  private list: List | null = null;
  // The number of candidates the latest scout returned, for its collapsed line.
  private scouted: number | null = null;
  // go-v2.14 (#93): what the next scout step ranks or why it searches, until that step opens.
  private nextSource: ScoutSource | null = null;
  private readonly ui: ProgressUi;
  private readonly now: () => number;
  private beat: ReturnType<typeof setInterval> | null = null;
  constructor(ui: ProgressUi, now: () => number = Date.now) {
    this.ui = ui;
    this.now = now;
  }

  /**
   * Client-go H: each running scout lane that has had no durable line for five minutes gets one, saying how long it
   * has worked and what it has done. Display only; the interval that calls it never keeps the process alive.
   */
  async heartbeat(now: number = this.now()): Promise<void> {
    const phase = this.phases.get('scout');
    const running = phase ? [...phase.lanes].filter(([, state]) => state === null).map(([name]) => name) : [];
    if (!phase || !running.length) {
      this.stopBeat();
      return;
    }
    const width = this.ui.width?.() ?? 80;
    const animates = this.ui.animates?.() ?? false;
    const lines: string[] = [];
    for (const name of running) {
      const started = phase.started.get(name),
        last = phase.beaten.get(name);
      if (started === undefined || last === undefined || now - last < heartbeatMs) continue;
      phase.beaten.set(name, now);
      phase.written.set(name, now);
      // On a terminal the step's own label is the live line just below, so the heartbeat leaves it out for the counts.
      const lead = animates ? `${name}` : `${phase.live} · ${name}`;
      const delivering = phase.delivering.has(name);
      const head = delivering
        ? `${lead}: still delivering its results, ${elapsedWords(now - started)} after it started`
        : `${lead}: still working after ${elapsedWords(now - started)}`;
      const latest = delivering ? undefined : phase.latest.get(name);
      const counts = latest ? progressCounts(latest, width - 4 - textCells(head) - 3) : '';
      lines.push(fit(counts ? `${head} · ${counts}` : head, width - 4));
    }
    // Decided at once, then written in order: a step that closes meanwhile is never described afterwards.
    for (const line of lines) await this.ui.line(line);
  }
  private startBeat(): void {
    if (this.beat) return;
    this.beat = setInterval(() => {
      this.heartbeat().catch(() => {});
    }, heartbeatCheckMs);
    this.beat.unref?.();
  }
  private stopBeat(): void {
    if (this.beat) clearInterval(this.beat);
    this.beat = null;
  }

  /** go-v2.53 (#162): the roles whose usual duration has been said (once per command). */
  private readonly estimated = new Set<string>();

  /**
   * A task started running, or was sent back for a correction. go-v2.53 (#162): `estimate`, the part's usual duration,
   * is said once, just before the step it is for opens.
   */
  async running(role: string, provider: string, repairing = false, estimate: string | null = null): Promise<void> {
    const name = providerName(provider);
    if (screens.has(role) && this.list && !this.list.closed) return;
    // Work of another role has started: the phases whose lanes have all settled are over.
    for (const [other, phase] of [...this.phases]) if (other !== role && settled(phase)) await this.close(phase);
    const phase = this.phases.get(role) ?? (await this.open(role, estimate));
    phase.lanes.set(name, null);
    phase.delivering.delete(name);
    const base = repairing ? 'correcting refused output' : 'working';
    phase.base.set(name, base);
    // Client #41: a new session (a correction) reports its own progress; the last one's is no longer current.
    phase.details.delete(name);
    phase.written.delete(name);
    phase.shown.set(name, base);
    // Client-go H: a scout lane's heartbeat counts from its own start; a correction starts again.
    phase.latest.delete(name);
    if (role === 'scout') {
      const now = this.now();
      phase.started.set(name, now);
      phase.beaten.set(name, now);
      this.startBeat();
    }
    if (phase.footer === name) await this.handFooter(phase, name);
    await phase.step.lane(name, base);
  }

  /** #156 F–I 3: a lane's work is done and its results are being delivered; its line and heartbeat say so. */
  async delivering(role: string, provider: string): Promise<void> {
    const name = providerName(provider);
    if (screens.has(role) && this.list && !this.list.closed) return;
    const phase = this.phases.get(role);
    if (!phase || phase.lanes.get(name) !== null || phase.delivering.has(name)) return;
    phase.delivering.add(name);
    const state = 'delivering results';
    phase.base.set(name, state);
    phase.details.delete(name);
    // Its last action no longer describes it: the footer goes to a lane still working, or is cleared.
    if (phase.footer === name) await this.handFooter(phase, name);
    // On a live terminal the lane says so at once; without one its five-minute line does (see `heartbeat`), so a
    // delivery adds no durable line of its own.
    if (!(this.ui.animates?.() ?? false)) return;
    phase.shown.set(name, state);
    await phase.step.lane(name, state, undefined, { fit: true });
  }

  /**
   * Client #41: what a running provider is doing. Its lane shows counts and the line under the lanes its latest
   * action (never free text from the model). Without a live region the counts are a durable line at most every few minutes.
   * Display only, and only for a lane that is still running.
   */
  async live(role: string, provider: string, progress: LiveProgress, now: number = Date.now()): Promise<void> {
    const declared =
      progress.declaredStatus && sanitizeTerminalText(progress.declaredStatus, { maxLength: 100 }).trim();
    if (screens.has(role) && this.list && !this.list.closed) {
      if (declared && declared !== this.list.status) {
        const rank = this.list.screeningRank;
        if (rank !== undefined) {
          this.list.status = declared;
          await this.list.step.lane(this.list.names.get(rank)!, `${providerName(provider)} · ${declared}`, undefined, {
            fit: true,
          });
        }
      }
      return;
    }
    const phase = this.phases.get(role);
    const name = providerName(provider);
    if (!phase || phase.lanes.get(name) !== null || phase.delivering.has(name)) return;
    const animates = this.ui.animates?.() ?? false;
    const width = this.ui.width?.() ?? 80;
    phase.latest.set(name, progress);
    const base = declared || phase.base.get(name) || 'working';
    const newStatus = Boolean(declared && base !== phase.base.get(name));
    if (declared) phase.base.set(name, declared);
    // Counts are chosen for the width now; the status board also cuts the lane to its row whenever it draws, so a
    // terminal that narrows later still fits without another update.
    const counts = progressCounts(progress, width - 27 - textCells(name) - textCells(base) - 3);
    const state = counts ? `${base} · ${counts}` : base;
    if (!animates) {
      const last = phase.written.get(name);
      if (newStatus || (!(last !== undefined && now - last < durableProgressMs) && counts)) {
        phase.written.set(name, now);
        // A line the step leaves out (unchanged from the last one) does not count as the heartbeat's line.
        if (phase.beaten.has(name) && state !== phase.shown.get(name)) phase.beaten.set(name, now);
        phase.shown.set(name, state);
        await phase.step.lane(name, state, undefined, { fit: true });
      }
      // Without a live region a footer is never seen, and one left in place keeps the region from fitting again.
      if (phase.footer !== null) {
        phase.footer = null;
        phase.footerText = null;
        await phase.step.footer(null);
      }
      return;
    }
    if (state !== phase.shown.get(name)) {
      phase.written.set(name, now);
      phase.shown.set(name, state);
      await phase.step.lane(name, state, undefined, { fit: true });
    }
    const detail = progressDetail(name, progress);
    const fitted = detail === null ? null : fit(detail, width - 6);
    const previous = phase.details.get(name);
    if (fitted === null) phase.details.delete(name);
    else phase.details.set(name, fitted);
    // A footer that gave way to fit the region (dropped while drawing) is no longer anyone's.
    if (phase.footer !== null && phase.step.currentFooter && phase.step.currentFooter() === null) {
      phase.footer = null;
      phase.footerText = null;
    }
    // Only a provider whose own action changed takes a footer another provider holds; counts alone do not.
    if (phase.footer !== name && (fitted === null || (fitted === previous && phase.footer !== null))) return;
    // Unchanged and still shown: nothing to do. (An optional footer that gave way to fit the region is set again.)
    const shown = phase.step.currentFooter ? phase.step.currentFooter() : phase.footerText;
    if (phase.footer === name && fitted === phase.footerText && shown === fitted) return;
    // A footer that would not fit now is left off; it is tried again with the next update.
    if (fitted !== null && phase.step.footerFits && !phase.step.footerFits(fitted)) {
      if (phase.footer !== null) {
        phase.footer = null;
        phase.footerText = null;
        await phase.step.footer(null);
      }
      return;
    }
    phase.footer = fitted === null ? null : name;
    phase.footerText = fitted;
    await phase.step.footer(fitted, { optional: true });
  }

  /** Client #41: the footer passes from a lane that settled or restarted to another running lane's latest action. */
  private async handFooter(phase: Phase, from: string): Promise<void> {
    const other = [...phase.details].find(([lane]) => lane !== from && phase.lanes.get(lane) === null);
    const fits = !other || !phase.step.footerFits || phase.step.footerFits(other[1]);
    phase.footer = other && fits ? other[0] : null;
    phase.footerText = other && fits ? other[1] : null;
    await phase.step.footer(phase.footerText, { optional: true });
  }

  /**
   * A task was delivered: complete (returned) or not (stopped). No event is dropped: a delivery with no running
   * phase of its own (a receipt `resume` recovers without running the task again) opens its phase to report it.
   */
  async delivered(role: string, provider: string, complete: boolean, evidenceOnly = false): Promise<void> {
    if (screens.has(role) && this.list && !this.list.closed) return;
    const phase = this.phases.get(role) ?? (await this.open(role));
    const name = providerName(provider);
    phase.lanes.set(name, complete);
    // Client #41: a settled provider's action is no longer current; another running provider's latest takes its place.
    phase.details.delete(name);
    if (phase.footer === name) await this.handFooter(phase, name);
    if (complete && evidenceOnly) phase.evidenceOnly.add(name);
    else phase.evidenceOnly.delete(name);
    await phase.step.lane(
      name,
      complete ? (evidenceOnly ? 'returned (evidence only)' : 'returned') : 'stopped',
      complete ? 'success' : 'error'
    );
  }

  /**
   * go-v2.14 (#93): a scout's pinned source, read before it runs. Its step is named for it, and a scout that searches
   * although the inventory was asked for says why, once, when the step opens. A new cycle's scout can follow the last
   * one with no candidates between them (it found nothing): the settled step closes first. A source read while a
   * scout is still running changes nothing.
   */
  async source(source: ScoutSource): Promise<void> {
    const scout = this.phases.get('scout');
    if (scout && !settled(scout)) return;
    if (scout) await this.close(scout);
    this.nextSource = source;
  }

  /** The workflow moved: the ranked candidates and which one is being screened. */
  async workflow(workflow: LaunchWorkflow): Promise<void> {
    const ranked = workflow.ranked;
    if (!ranked) return;
    if (this.list?.scoutTaskId !== ranked.scoutTaskId) {
      await this.closeList('No candidate passed the screen', 'error');
      this.scouted = ranked.candidates.length;
      // The scout's phase ends with its candidates, once its lane has settled.
      const scout = this.phases.get('scout');
      if (scout && settled(scout)) await this.close(scout);
      this.list = {
        scoutTaskId: ranked.scoutTaskId,
        step: await this.ui.step(`Screening ${plural(ranked.candidates.length, 'candidate')}…`),
        states: new Map(),
        timed: new Set(),
        names: new Map(),
        numbers: new Map(),
        open: true,
        closed: false,
      };
    }
    const list = this.list;
    if (list.closed) return;
    const active = ranked.candidates.find((candidate) => candidate.state === 'screening');
    if (active) list.screeningRank = active.rank;
    else delete list.screeningRank;
    for (const candidate of ranked.candidates) {
      if (!list.names.has(candidate.rank)) {
        const titled = workflow.candidateTitles?.find((entry) => entry.rank === candidate.rank);
        list.names.set(
          candidate.rank,
          titled
            ? `${candidate.rank}  CH-${titled.targetNo}  ${sanitizeTerminalText(titled.title, { maxLength: 48 })}`
            : String(candidate.rank)
        );
        if (titled) list.numbers.set(candidate.rank, titled.targetNo);
      }
      const key = `${candidate.state}\0${candidate.reason ?? ''}`;
      if (list.states.get(candidate.rank) === key) continue;
      list.states.set(candidate.rank, key);
      if (candidate.state === 'screening') {
        list.timed.add(candidate.rank);
        delete list.status;
      }
      await this.row(list.step, candidate, list.names.get(candidate.rank)!);
    }
    list.open = ranked.candidates.some((candidate) => candidate.state === 'pending' || candidate.state === 'screening');
    const passed = ranked.candidates.find((candidate) => candidate.state === 'passed');
    if (passed) {
      list.closed = true;
      // A record proposal promoted to a catalog target is titled only from then on: read the current titles.
      const number =
        workflow.candidateTitles?.find((entry) => entry.rank === passed.rank)?.targetNo ??
        list.numbers.get(passed.rank);
      await list.step.done(
        `Selected ${number === undefined ? '' : `CH-${number} · `}candidate ${passed.rank} of ${ranked.candidates.length}`,
        'success',
        list.timed.has(passed.rank) ? { lanes: [list.names.get(passed.rank)!] } : { elapsed: false }
      );
    }
  }

  /** Client-go F: the answer is in; the candidate that waited for it is timed again from now. */
  async answered(start: boolean): Promise<void> {
    const list = this.list;
    if (!list || list.closed || list.waiting === undefined) return;
    const rank = list.waiting;
    const since = list.waitingSince;
    delete list.waiting;
    delete list.waitingSince;
    if (since !== undefined) await list.step.exclude?.(this.now() - since);
    // Another choice releases this candidate: its row follows the next workflow instead of timing a screen that
    // will not run.
    if (!start) return;
    list.timed.add(rank);
    list.states.set(rank, 'screening\0');
    await list.step.lane(list.names.get(rank)!, 'screening');
  }

  /**
   * The drive paused for a decision: phases whose lanes have all settled collapse, and so does a candidate list
   * with nothing left to screen; work still running stays live.
   */
  async pause(asks = false): Promise<void> {
    // Client-go F: a timer measures work, never the wait for an answer. When a question is asked (`go --choose`),
    // the candidate being screened stops timing until `answered`.
    const list = this.list;
    if (asks && list && !list.closed && list.screeningRank !== undefined && list.timed.has(list.screeningRank)) {
      const rank = list.screeningRank;
      list.timed.delete(rank);
      list.states.delete(rank);
      list.waiting = rank;
      list.waitingSince = this.now();
      await list.step.lane(list.names.get(rank)!, 'waiting for your answer', undefined, { timed: false });
    }
    for (const phase of [...this.phases.values()]) if (settled(phase)) await this.close(phase);
    if (this.list && !this.list.open) await this.closeList('No candidate passed the screen', 'error');
  }

  /**
   * The drive has stopped: whatever is still open collapses. Work still running is never shown as returned: it was
   * interrupted (by the participant), or else it stopped before it was delivered (a block, a lost session or lease).
   */
  async finish(cause: 'interrupted' | 'undelivered' = 'interrupted'): Promise<void> {
    this.stopBeat();
    for (const phase of [...this.phases.values()]) await this.close(phase, cause);
    if (this.list)
      await this.closeList(this.list.open ? 'Screening stopped' : 'No candidate passed the screen', 'error');
  }

  /**
   * #179 (the owner's call): a finished run whose wrap-up (a subfield helper refresh) may follow keeps its settled
   * critique's step open while the run is saved. A critique whose lanes have not all settled is not held (the drive
   * closes it). Call before `finish`, which then leaves the held step open.
   */
  async hold(): Promise<void> {
    if (this.held) return;
    const critique = this.phases.get('critique');
    if (!critique || !settled(critique)) return;
    this.phases.delete('critique');
    this.held = critique;
  }

  /**
   * #179: the run is saved and its wrap-up starts. The held critique's step reads "Critique and wrap-up", and its line,
   * once `wrapped`, shows the combined time; with no critique held, the wrap-up is a step of its own.
   */
  async wrapUp(): Promise<void> {
    if (this.held?.wrapping) return;
    if (this.held) {
      const critique = this.held;
      critique.live = critiqueWrapUp;
      critique.wrapping = true;
      await critique.step.relabel?.(`${critiqueWrapUp}…`);
      return;
    }
    this.held = await this.open('wrap_up');
    this.phases.delete('wrap_up');
    this.held.wrapping = true;
  }

  /**
   * #179: the wrap-up is over (or an interrupt stopped it), or none ran: the held step collapses, with the combined time
   * only when it held a wrap-up. A critique held for a wrap-up that never started closes as it would have.
   */
  async wrapped(interrupted = false): Promise<void> {
    const phase = this.held;
    if (!phase) return;
    this.held = null;
    await this.close(phase, 'interrupted', interrupted && phase.wrapping === true);
  }

  private async open(role: string, estimate: string | null = null): Promise<Phase> {
    // A new search cycle: the candidates of the last one are over.
    let labels = phases[role] ?? { live: words(role), done: words(role) };
    if (role === 'scout') {
      await this.closeList('No candidate passed the screen', 'error');
      this.scouted = null;
      this.subject = '';
      const source = this.nextSource;
      this.nextSource = null;
      const fallback = source && fallbackLine(source);
      if (fallback) await this.ui.line(fallback);
      if (source?.mode === 'inventory')
        labels = { live: `Ranking ${plural(source.entries, 'candidate')}`, done: labels.done };
    }
    if (estimate && !this.estimated.has(role)) {
      this.estimated.add(role);
      await this.ui.line(`${labels.live}: ${estimate}`);
    }
    const phase = {
      role,
      live: labels.live,
      step: await this.ui.step(`${labels.live}…`, this.subject),
      lanes: new Map<string, boolean | null>(),
      evidenceOnly: new Set<string>(),
      base: new Map<string, string>(),
      written: new Map<string, number>(),
      details: new Map<string, string>(),
      shown: new Map<string, string>(),
      started: new Map<string, number>(),
      latest: new Map<string, LiveProgress>(),
      beaten: new Map<string, number>(),
      delivering: new Set<string>(),
      footerText: null,
      footer: null,
    };
    this.phases.set(role, phase);
    return phase;
  }

  private async row(step: LiveStep, candidate: Candidate, name: string): Promise<void> {
    switch (candidate.state) {
      case 'pending':
        return step.lane(name, 'waiting', undefined, { timed: false });
      case 'screening':
        return step.lane(name, 'screening');
      case 'passed':
        return step.lane(name, 'selected', 'success');
      case 'used':
        return step.lane(name, `passed over (${words(candidate.reason ?? 'screened')})`, 'skip');
      case 'unscreened':
        return step.lane(name, 'not screened', undefined, { timed: false });
    }
  }

  /**
   * Collapses a phase. It succeeded only when every lane returned; a lane still running when it closes was not
   * delivered here (an interrupt, or a receipt kept for later), and is never counted as returned.
   */
  private async close(
    phase: Phase,
    cause: 'interrupted' | 'undelivered' = 'interrupted',
    /** #179: an interrupt stopped the wrap-up the step held; its lanes had all settled. */
    wrapUpInterrupted = false
  ): Promise<void> {
    this.phases.delete(phase.role);
    const labels = {
      ...(phases[phase.role] ?? { live: words(phase.role), done: words(phase.role) }),
      live: phase.live,
    };
    const outcomes = [...phase.lanes];
    const unsettled = outcomes.filter(([, value]) => value === null).map(([name]) => name);
    const stopped = outcomes.filter(([, value]) => value === false).map(([name]) => name);
    // #179: a step held through the wrap-up shows its own time, the critique's and the wrap-up's together.
    const shown = phase.wrapping ? { total: true } : undefined;
    for (const name of unsettled) await phase.step.lane(name, 'not delivered', 'cancel');
    if (unsettled.length)
      return phase.step.done(
        `${labels.live} · ${cause === 'interrupted' ? 'interrupted' : 'not delivered'}`,
        'cancel',
        shown
      );
    if (outcomes.length && stopped.length === outcomes.length)
      return phase.step.done(
        `${labels.live} · stopped${wrapUpInterrupted ? ' · wrap-up interrupted' : ''}`,
        wrapUpInterrupted ? 'cancel' : 'error',
        shown
      );
    // A wrap-up step of its own that an interrupt stopped did not finish.
    if (wrapUpInterrupted && phase.role !== 'critique')
      return phase.step.done(`${labels.live} · interrupted`, 'cancel', shown);
    const done =
      phase.role === 'scout' && this.scouted !== null
        ? `Scouted ${plural(this.scouted, 'candidate')}`
        : phase.wrapping && phase.role === 'critique'
          ? critiqueWrapUp
          : labels.done;
    // Every lane outcome other than an ordinary return stays in the durable line.
    const notes = [
      ...(stopped.length ? [`${stopped.join(', ')} stopped`] : []),
      ...(phase.evidenceOnly.size ? [`${[...phase.evidenceOnly].join(', ')} kept as evidence only`] : []),
    ];
    const line = notes.length ? `${done} (${notes.join('; ')})` : done;
    if (wrapUpInterrupted) return phase.step.done(`${line} · wrap-up interrupted`, 'cancel', shown);
    await phase.step.done(line, 'success', shown);
  }

  private async closeList(text: string, end: 'success' | 'error'): Promise<void> {
    const list = this.list;
    if (!list || list.closed) return;
    list.closed = true;
    await list.step.done(text, end, { elapsed: false });
  }
}

const settled = (phase: Phase) => [...phase.lanes.values()].every((value) => value !== null);
