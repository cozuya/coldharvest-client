// #192 (W5): the one machine-readable summary `go --json` ends with, for a run without a terminal. The human progress goes to stderr; this object, on one line, is the only thing written to
// stdout. What the command did not reach (no target selected, nothing ran) is null or empty, never guessed.
import { EXIT } from '../exit-codes.ts';

export const runSummaryFormat = 'coldharvest-run-summary-v1';

/**
 * How the command ended. `completed` and `closed` are the attempt's own ends; `open` is an attempt left to continue
 * (paused at a limit, or stopped part way), `waiting_for_decision` one that needs an answer only a person gives
 * (continue an exhausted search, or decide about uncertain work). `needs_terms`, `needs_provider` and `needs_setup` started
 * nothing: the first two wait for a person's own answer (`action: ask_human`);
 * `refused` is a start the service declined (go-v2.61: runs started without a terminal are closed).
 */
export type RunOutcome =
  | 'completed'
  | 'closed'
  | 'open'
  | 'waiting_for_decision'
  | 'needs_terms'
  | 'needs_provider'
  | 'needs_setup'
  | 'refused'
  | 'interrupted'
  | 'failed'
  | 'ended';

/** One task of the attempt: its stage, state, and the model and route it ran on. */
export interface RunLane {
  readonly role: string;
  readonly state: string;
  readonly provider: string;
  readonly model: string;
  readonly route: string;
  /** Solves only: in the computation sandbox, not authorized to compute, or run without it (sandbox unavailable). */
  readonly computation?: 'sandboxed' | 'none' | 'none:sandbox_unavailable';
}

export interface RunSummary {
  readonly format: typeof runSummaryFormat;
  readonly outcome: RunOutcome;
  readonly exitCode: number;
  readonly identity: 'guest' | 'account' | null;
  readonly target: { readonly id: string | null; readonly title: string } | null;
  /** The end card's headline, as the terminal shows it. */
  readonly headline: string | null;
  readonly closeReason: string | null;
  /** The stages the attempt reached, in order. */
  readonly stages: readonly string[];
  readonly lanes: readonly RunLane[];
  readonly results: readonly {
    readonly outcome: string;
    readonly review: string | null;
    readonly targetMatch: string | null;
  }[];
  /** The target's public page (every attempt on it), when this build has one; not a page for this attempt. */
  readonly targetUrl: string | null;
  readonly resultsFolder: string | null;
  /** The next command to run, when there is one. */
  readonly next: string | null;
  /**
   * `needs_terms` and `needs_provider` are a person's to answer, never a program's: nothing here accepts terms or
   * chooses a provider on their behalf.
   */
  readonly action?: 'ask_human';
  readonly message?: string;
  /** `needs_terms`: what a person accepts (the Terms version and the contribution policy) and what becomes public. */
  readonly terms?: {
    readonly url: string;
    readonly version: string;
    readonly contributionPolicy: string;
    readonly public: string;
  };
  /**
   * `needs_provider`: the providers to choose from (whose harness is installed here, or those this machine is set up
   * to use), and how the person's choice is given (a template: its placeholder is theirs to fill).
   */
  readonly providers?: readonly {
    readonly provider: string;
    readonly label: string;
    /** go-v2.63: with the providers this machine is set up to use, whether its harness is installed here. */
    readonly installedHere?: boolean;
  }[];
  readonly choose?: string;
  /** A guest's research is kept only on this machine until it is claimed by signing in. */
  readonly keepCredit?: { readonly command: string; readonly why: string };
  /** `refused`: the service's code and its own words (go-v2.61: NONINTERACTIVE_CLOSED). */
  readonly refusal?: { readonly code: string; readonly message: string | null };
  /**
   * 0.1.26: the HTTP status of the web page something in front of the service answered with in place of its reply (the
   * command ended on it). Absent otherwise.
   */
  readonly edgeStatus?: number;
  /** `--yes`: the setup answers that were filled in for this machine, each as said on stderr. */
  readonly setupDefaults?: readonly string[];
  /**
   * go-v2.63: the run used only the providers named with `--provider`, some of those this machine is set up to use; the
   * saved choice is unchanged.
   */
  readonly providerSubset?: { readonly used: readonly string[]; readonly savedNotUsed: readonly string[] };
  /**
   * 0.1.25: how many times this `go` started a new GO on its own after one ended on a known result (at most two). The
   * rest of the summary is the last GO's; `skipped` lists each earlier one, in order. Absent when it restarted none.
   */
  readonly restarts?: number;
  readonly skipped?: readonly GoSkipped[];
  /**
   * #193 (go-v2.69): the run Opus 5.6 declined, which this command continued at once on the ordinary route (Mythos 5.2
   * or Fable 5.2), as its own card reported it. The rest of the summary is the continuing run's. Absent otherwise.
   */
  readonly declined?: DeclinedRunSummary;
  /**
   * #193 (go-v2.71): the lanes whose model declined the target in a run that went on with its other lane (Opus 5.6
   * beside Codex): the provider, the exact model ID and the provider's refusal category (null when it named none).
   * Absent when no lane was declined.
   */
  readonly laneRefusals?: readonly LaneRefusal[];
}

/** #193 (go-v2.71): one declined lane of a run that went on with its other lane. */
export interface LaneRefusal {
  readonly provider: string;
  readonly model: string;
  readonly category: string | null;
}

/** #193: what a declined run reported: the parts of a summary that are one run's own. */
export type DeclinedRunSummary = Pick<
  RunSummary,
  'outcome' | 'closeReason' | 'headline' | 'target' | 'stages' | 'lanes' | 'results' | 'targetUrl' | 'resultsFolder'
>;

/** 0.1.25: a GO the command moved on from: its target's catalog number (null without one), and why. */
export interface GoSkipped {
  readonly number: number | null;
  readonly reason: 'known_result';
}

export type RunSummaryPart = Partial<Omit<RunSummary, 'format' | 'exitCode'>> & {
  /** #193: the command goes on to continue the run reported so far (see `continuedParts`). */
  readonly continuing?: true;
};

/**
 * #193: the summary parts a run that continues a declined one keeps: what holds for the whole command, and the declined
 * run's own report. The rest is the continuing run's to report.
 */
export function continuedParts(parts: RunSummaryPart): RunSummaryPart {
  return {
    ...(parts.identity !== undefined ? { identity: parts.identity } : {}),
    ...(parts.setupDefaults ? { setupDefaults: parts.setupDefaults } : {}),
    ...(parts.providerSubset ? { providerSubset: parts.providerSubset } : {}),
    ...(parts.restarts ? { restarts: parts.restarts, skipped: parts.skipped ?? [] } : {}),
    declined: {
      outcome: parts.outcome ?? 'ended',
      closeReason: parts.closeReason ?? null,
      headline: parts.headline ?? null,
      target: parts.target ?? null,
      stages: parts.stages ?? [],
      lanes: parts.lanes ?? [],
      results: parts.results ?? [],
      targetUrl: parts.targetUrl ?? null,
      resultsFolder: parts.resultsFolder ?? null,
    },
  };
}

/**
 * 0.1.25: the summary parts a restarted `go` keeps: what holds for the whole command (who it ran as, the setup answers
 * filled in, the providers it was narrowed to), and the GOs it moved on from. The rest is the next GO's to report.
 */
export function restartedParts(parts: RunSummaryPart, skipped: readonly GoSkipped[]): RunSummaryPart {
  return {
    ...(parts.identity !== undefined ? { identity: parts.identity } : {}),
    ...(parts.setupDefaults ? { setupDefaults: parts.setupDefaults } : {}),
    ...(parts.providerSubset ? { providerSubset: parts.providerSubset } : {}),
    restarts: skipped.length,
    skipped: [...skipped],
  };
}

/** The summary from what the command reported along the way, and its exit code. */
export function finalSummary(parts: RunSummaryPart, exitCode: number, loginCommand: string): RunSummary {
  const outcome: RunOutcome =
    parts.outcome ??
    (exitCode === EXIT.interrupted
      ? 'interrupted'
      : exitCode === EXIT.setup
        ? 'needs_setup'
        : exitCode === EXIT.ok
          ? 'ended'
          : 'failed');
  const identity = parts.identity ?? null;
  return {
    format: runSummaryFormat,
    outcome,
    exitCode,
    identity,
    target: parts.target ?? null,
    headline: parts.headline ?? null,
    closeReason: parts.closeReason ?? null,
    stages: parts.stages ?? [],
    lanes: parts.lanes ?? [],
    results: parts.results ?? [],
    targetUrl: parts.targetUrl ?? null,
    resultsFolder: parts.resultsFolder ?? null,
    next: parts.next ?? null,
    ...(parts.action ? { action: parts.action } : {}),
    ...(parts.message ? { message: parts.message } : {}),
    ...(parts.terms ? { terms: parts.terms } : {}),
    ...(parts.providers ? { providers: parts.providers } : {}),
    ...(parts.choose ? { choose: parts.choose } : {}),
    ...(identity === 'guest'
      ? {
          keepCredit: {
            command: loginCommand,
            why: 'This research belongs to a guest kept only on this machine. Sign in here to attach it to your account before this machine’s ColdHarvest state is gone.',
          },
        }
      : {}),
    ...(parts.refusal ? { refusal: parts.refusal } : {}),
    ...(parts.edgeStatus !== undefined ? { edgeStatus: parts.edgeStatus } : {}),
    ...(parts.setupDefaults?.length ? { setupDefaults: parts.setupDefaults } : {}),
    ...(parts.providerSubset ? { providerSubset: parts.providerSubset } : {}),
    ...(parts.restarts ? { restarts: parts.restarts, skipped: parts.skipped ?? [] } : {}),
    ...(parts.declined ? { declined: parts.declined } : {}),
    ...(parts.laneRefusals?.length ? { laneRefusals: parts.laneRefusals } : {}),
  };
}

/**
 * #179: what a stop of a started attempt reports, as its end card would: open (or ended) by its status, with its target
 * (when its card could be read), the stages it reached and its lanes. A stop that exits as setup is then never said
 * to have started nothing.
 */
export function startedParts(
  workflow: {
    readonly status: string;
    readonly closeReason?: string | null;
    readonly tasks: readonly { readonly role: string }[];
  },
  card: { readonly targetNo?: number | null; readonly title: string } | null,
  lanes: readonly RunLane[]
): RunSummaryPart {
  return {
    outcome: workflowOutcome(workflow.status),
    closeReason: workflow.closeReason ?? null,
    target: card ? { id: card.targetNo ? `CH-${card.targetNo}` : null, title: card.title } : null,
    stages: [...new Set(workflow.tasks.map((task) => task.role))],
    lanes,
  };
}

/** The attempt's status as a summary outcome. */
export function workflowOutcome(status: string): RunOutcome {
  if (status === 'completed' || status === 'closed') return status;
  if (status === 'awaiting_confirmation' || status === 'awaiting_search_continue') return 'waiting_for_decision';
  return 'open';
}
