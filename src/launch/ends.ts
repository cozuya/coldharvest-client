// #67 H02: why a go-v2 attempt ended, in plain words, for every end that is not a research result. The
// service names the end by a key (`closeReason`); an end this client does not know is said by its key.
import { preparationKnownResultSchema } from '@coldharvest/contracts/go-v2';
import type { BuildProfile } from '../profile.ts';
import { sanitizeTerminalText } from '../text.ts';
import type { CardRow } from '../ui/card.ts';
import { exactLine } from '../ui/target.ts';
import { modelUnavailableLine } from './model-access.ts';
import { modelDisplayName } from './model-names.ts';
import type { LaunchWorkflow } from './session.ts';

/** The ends that are research results or a finished collection: the attempt says it is complete. */
const complete = new Set(['research_complete', 'collection_complete']);

/** Admission and selection ends: why the target was not worked on. */
const ends: Readonly<Record<string, string>> = {
  not_solve_ready:
    'this target version is not ready for a solve: its catalog entry lacks a frozen exact statement, assumptions, resolution criteria, success standard or source locator',
  // #67 H08: the catalog admission end for a target whose record holds a proof or refutation.
  catalog_prior_resolved: 'this target already has a proof or refutation on record',
  prior_resolution_found:
    'its prior-resolution screen found that the target, as stated or through a known result that settles it, is already resolved',
  // go-v2.64 (run 50): a known result that settles the target as stated, stated differently.
  known_result: 'its solve preparation found a known result that already settles it, so nothing was solved',
  known_result_unconfirmed:
    'its prior-resolution screen reported a known result that settles it, and no independent screen remained to confirm it',
  check_incomplete:
    'its prior-resolution check is incomplete (a lead stayed unresolved or a source could not be read), so no solve was started',
  inactive_work_type: "the target's work type is not active",
  record_ineligible: 'the proposed record did not meet the standing-record admission requirements',
  record_superseded: 'the screen established a stronger result under the same rules',
  record_disputed: 'the screen found exact source evidence disputing the incumbent',
  admission_hold: 'the catalog holds this target from new attempts',
  duplicate: 'the catalog records this target as a duplicate of, or equivalent to, another target',
  scout_difficulty: 'its selection rating is above the four-star limit',
  already_attempted: 'this target has already been attempted',
  unscreened_catalog_target: 'this catalog target has not been screened yet',
  target_reserved: 'another attempt is working on this target',
  reservation_lost: 'its reservation of the target was lost',
  novelty_head_changed: "the target's prior-resolution record changed while it was being screened",
  preparation_failed: 'its solve preparation failed; its evidence is kept and nothing was repeated',
  attempt_closed: 'you closed it; its evidence is kept and nothing was repeated',
  target_withdrawn: 'you withdrew the target request before a target was confirmed',
  participant_chose_another_candidate: 'you chose another ranked candidate before any work on this one',
  solve_model_declined:
    'Opus 5.6 declined this problem for you earlier, so it was handed to a run on the ordinary route before any work',
};
/**
 * A screen that failed definitely, after its one re-screen where another provider could take it, ends the
 * attempt with the failed task's settlement cause.
 */
const screenCauses: Readonly<Record<string, string>> = {
  output_contract: "the model's answer did not meet the output contract",
  provider_refusal: "the provider's safeguards refused it",
  task_timeout: 'it reached its time limit',
  participant_interrupted: 'you interrupted it',
  capacity_exhausted: "the provider's usage allowance was exhausted",
  retryable_throttle: 'the provider throttled it',
  unsupported_capability: 'the provider route lacks a capability it needs',
  input_too_large: 'its input was too long for the model',
  provider_auth: 'the provider login failed',
  model_rollback: 'the provider ran a different model',
  computation_budget: 'it reached its computation budget',
  local_storage: 'local storage failed',
  provider_failure: 'the provider failed',
  authority_lost_before_start: 'its lease was lost before it started',
};

/**
 * #193: a solve the model's safety check refused, named with its target. Opus 5.6 refusing research as
 * `cryptanalysis` (its category for much of number theory and nearby fields) is said with the fields it currently
 * declines; any other refusal names the model alone.
 */
export function solveRefusedLine(modelId: string, category: string | null, targetNo: number | null): string {
  const target = targetNo === null ? 'this problem' : `CH-${targetNo}`;
  return (
    `${sanitizeTerminalText(modelDisplayName(modelId), { maxLength: 60 })}'s safety check refused ${target}` +
    (modelId === 'claude-opus-5-6' && category === 'cryptanalysis'
      ? ': it currently declines some research in number theory, complexity theory, cryptography and quantum algorithms.'
      : '.')
  );
}

/**
 * Plain words for an end key; an unknown key is said as it is, made safe for the terminal. `openLeads`: how many leads
 * the last screen of an incomplete check left open, when it could be read (the card then names them).
 */
export function endReason(reason: string, openLeads = 0): string {
  if (reason === 'check_incomplete' && openLeads)
    return `its prior-resolution check left ${openLeads === 1 ? 'a lead' : `${openLeads} leads`} open, so no solve was started`;
  if (Object.hasOwn(ends, reason)) return ends[reason]!;
  if (Object.hasOwn(screenCauses, reason)) return `its prior-resolution screen failed: ${screenCauses[reason]}`;
  return `it ended for the reason "${sanitizeTerminalText(reason, { maxLength: 100 })}"`;
}

/**
 * #157: a GO that ranks the seed inventory and finds nothing to rank ends without searching instead. It is said
 * plainly, with the step that can help (`name` is the command to type; `slot`, go-v2.78, the GO's ` --slot N`).
 */
const nothingLeft: Readonly<Record<string, (name: string, slot: string) => string>> = {
  inventory_exhausted: (name, slot) =>
    `Nothing left to research: no eligible open problem in your fields is left in the seed inventory for this attempt. Widen your fields with \`${name} setup\`, then run \`${name} go${slot}\` again.`,
  inventory_work_types: (name, slot) =>
    `Nothing to research: the selected work type has no seed inventory. Choose open problems with \`${name} setup\` (or \`${name} go${slot} --work-type open_problem\`), then run \`${name} go${slot}\` again.`,
  inventory_unreadable: (name, slot) =>
    `Attempt ended without a research result: the seed inventory for your fields could not be read. Try \`${name} go${slot}\` again later.`,
};
/** The parts of a workflow its end is said from; `tasks` (in creation order, as the service lists them) is optional. */
type Ended = Pick<LaunchWorkflow, 'command' | 'status' | 'closeReason'> & {
  readonly tasks?: readonly Pick<LaunchWorkflow['tasks'][number], 'role' | 'state'>[];
  /** How many open leads the card names, for a run its incomplete check stopped. */
  readonly openLeads?: number;
};
/**
 * C3: a menu whose scout fails is counted as offered, so after failed scouts the next cycle's menu is empty and the
 * service ends the GO as `inventory_exhausted`, the same as a selection with nothing left. When the attempt's last
 * scout failed, both facts are said, without the advice to widen fields: the failure, not the fields, is likely why.
 */
const scoutFailed = (workflow: Pick<Ended, 'status' | 'closeReason' | 'tasks'>) => {
  if (workflow.status !== 'completed' || workflow.closeReason !== 'inventory_exhausted') return false;
  const last = workflow.tasks?.filter((task) => task.role === 'scout').at(-1);
  return last !== undefined && ['failed', 'unknown', 'closed'].includes(last.state);
};
/** Whether the attempt ended because the seed inventory had nothing for its selection (#157), which is no failure. */
export const nothingLeftToRank = (workflow: Pick<Ended, 'status' | 'closeReason' | 'tasks'>) =>
  workflow.status === 'completed' &&
  (workflow.closeReason === 'inventory_exhausted' || workflow.closeReason === 'inventory_work_types') &&
  !scoutFailed(workflow);

/**
 * The line that ends an attempt's report: complete, or why it ended without a research result. `again` is the `go` to
 * type again with the options it was given (a work type, fields, subfields, `--choose`, providers), when it had any
 * and they can be spelled out (#179); without it a one-off selection is told to repeat its selection, since a bare
 * `go` would scout the saved fields instead.
 */
export function endLine(
  workflow: Ended,
  name = 'coldharvest',
  oneOff = false,
  again?: string,
  /** go-v2.78: a GO in a numbered slot is named again in it (` --slot N`). */
  slot = ''
): string {
  const what =
    workflow.command === 'seed' ? 'Collection' : workflow.command === 'recritique' ? 'Re-critique' : 'Attempt';
  const reason = workflow.closeReason;
  const goAgain = goAgainText(name, oneOff, again, slot);
  if (scoutFailed(workflow))
    return `${what} ended without a research result: the menu scout failed, and no eligible problem was left to offer this attempt. Run ${goAgain} again to start a new attempt.`;
  // #189: a one-off selection is never broadened, and its own options, not the settings, are what to change.
  if (oneOff && workflow.status === 'completed' && reason === 'inventory_exhausted')
    return `Nothing eligible matches your selection: no open problem in the selected fields and subfields is left in the seed inventory for this attempt. Nothing else was searched. Run \`${name} go${slot}\` with a wider selection.`;
  if ((oneOff || again) && workflow.status === 'completed' && reason === 'inventory_unreadable')
    return `Attempt ended without a research result: the seed inventory for ${oneOff ? 'the selected' : 'your'} fields could not be read. Try ${goAgain} again later.`;
  if (workflow.status === 'completed' && reason !== null && Object.hasOwn(nothingLeft, reason))
    return nothingLeft[reason]!(name, slot);
  // go-v2.55: the plan refused the run's model (Mythos 5.2); this client has recorded it, so the same command again is
  // staged on the fallback.
  if (reason === 'model_unavailable') return modelUnavailableLine('claude-mythos-5-2');
  if (workflow.status === 'completed' && (reason === null || complete.has(reason))) return `${what} complete.`;
  const said = reason === null ? 'it was closed' : endReason(reason, workflow.openLeads);
  return workflow.status === 'closed'
    ? `${what} closed: ${said}.`
    : `${what} ended without a research result: ${said}.`;
}

/** Whether the attempt has already ended for a reason that is not a research result (nothing is attempted). */
export function endedWithoutResearch(workflow: Pick<LaunchWorkflow, 'status' | 'closeReason'>): boolean {
  return (
    workflow.status === 'closed' ||
    (workflow.status === 'completed' && workflow.closeReason !== null && !complete.has(workflow.closeReason))
  );
}

/** A release build can link the target regardless of the run's current visibility. */
export function publicPageRows(
  profile: Pick<BuildProfile, 'kind' | 'backendOrigin'>,
  targetNo: number | null
): CardRow[] {
  if (profile.kind !== 'release' || targetNo === null) return [];
  return [{ label: 'Public page', value: new URL(`/catalog/${targetNo}`, profile.backendOrigin).href, exact: true }];
}

/** What an incomplete check left open: a paper or page it could not settle, or its own note where it lists none. */
export type OpenLead =
  | {
      readonly title: string | null;
      readonly url: string;
      readonly access: 'full_text' | 'abstract_only' | 'unavailable';
    }
  | { readonly note: string };
/** An address in a note, with or without its scheme (`math.example.org/q/1`). */
const noteAddress = /(?:https?:\/\/|(?<![\w@.-])(?:[a-z0-9-]+\.)+[a-z]{2,}\/)[^\s<>"'`{}|\\^]*/giu;
// Only a host reads the same in any case: a path may name another page in another.
const bareAddress = (address: string) =>
  address
    .replace(/^https?:\/\//iu, '')
    .replace(/[).,;:\]/]+$/u, '')
    .replace(/^[^/?#]+/u, (host) => host.toLowerCase());
/**
 * The leads that stopped a run whose check is incomplete, from the last screen it had: the unresolved papers and pages,
 * with what the screen could open of each, then the notes that name another address (a page that would not open may
 * appear only there). A screen that lists no such paper is quoted: its notes are all it says. A screen that passed on
 * its own terms was refused for a source no provider could open: a target that disputes a claim or a record needs it.
 */
export function openLeads({
  verdict,
  retrieval,
}: {
  readonly verdict: string;
  readonly retrieval: {
    readonly materialLeads: readonly {
      readonly source: { readonly title: string | null; readonly url: string };
      readonly access: 'full_text' | 'abstract_only' | 'unavailable';
      readonly disposition: string;
    }[];
    readonly unresolvedLeads: readonly string[];
  };
}): OpenLead[] {
  const listed = (disposition: string) =>
    retrieval.materialLeads
      .filter((lead) => lead.disposition === disposition)
      .map(({ source, access }) => ({ title: source.title, url: source.url, access }));
  if (verdict === 'check_passed') return listed('blocked_everywhere');
  if (verdict !== 'check_incomplete') return [];
  const leads = listed('unresolved');
  const named = new Set(leads.map((lead) => bareAddress(lead.url)));
  const notes = retrieval.unresolvedLeads.filter(
    (note) => !leads.length || (note.match(noteAddress) ?? []).some((address) => !named.has(bareAddress(address)))
  );
  return [...leads, ...notes.map((note) => ({ note }))];
}
/** The most open leads a card names; the rest are counted. */
export const openLeadsShown = 6;
const leadAccess = {
  full_text: 'read, but not settled',
  abstract_only: 'only its abstract could be read',
  unavailable: 'could not be opened',
} as const;
/** The card's rows for them. An address is never shortened: a cut one cannot be followed. */
export function openLeadRows(leads: readonly OpenLead[]): CardRow[] {
  const rows: CardRow[] = leads.slice(0, openLeadsShown).map((lead) => ({
    label: 'Open lead',
    value:
      'note' in lead
        ? exactLine(lead.note)
        : `${exactLine(lead.title ?? 'Untitled source')} — ${exactLine(lead.url)} · ${leadAccess[lead.access]}`,
    exact: true,
  }));
  const more = leads.length - rows.length;
  if (more > 0) rows.push(`${more} more open lead${more === 1 ? '' : 's'} not shown.`);
  return rows;
}
/** What a person can do about them. `run` is the command that screens the problem again, where it can be named. */
export const openLeadAdvice = (count: number, run: string | null) =>
  `You can read ${count === 1 ? 'it' : 'them'} yourself to see whether the problem is already settled.` +
  (run ? ` Run ${run} for a new check.` : '');

/** go-v2.64: a known result's source and where in it, as a preparation or a screen reported it. */
export interface KnownResultCitation {
  readonly title: string | null;
  readonly url: string;
  readonly locator: string;
}
/** go-v2.64: the known result a delivered preparation output reports, if any. */
export function preparationKnownResult(output: unknown): KnownResultCitation | undefined {
  const known = (output as { kind?: unknown; knownResult?: unknown } | null)?.knownResult;
  const parsed = preparationKnownResultSchema.safeParse(known);
  if ((output as { kind?: unknown } | null)?.kind !== 'solve_preparation' || !parsed.success) return undefined;
  return {
    title: parsed.data.source.title ?? null,
    url: parsed.data.source.url,
    locator: parsed.data.reformulation.locator,
  };
}
/**
 * The `go` to type again, quoted: with the options it was given when they can be spelled out (`again`), else with its
 * one-off selection kept, since a bare `go` would scout the saved fields instead.
 */
export const goAgainText = (name: string, oneOff: boolean, again?: string, slot = '') =>
  again ? `\`${again}\`` : oneOff ? `\`${name} go${slot}\` with the same selection` : `\`${name} go${slot}\``;
/**
 * go-v2.64 (run 50): a GO's run that its preparation found already settled: the target, what settles it (the source's
 * title, else its address, and where in it), and that nothing was solved. `name` is the command to type. 0.1.25: a GO
 * this command restarts on its own (`restarting`) names no command to type.
 */
export function settledLine(
  targetNo: number | null,
  known: KnownResultCitation,
  name = 'coldharvest',
  oneOff = false,
  again?: string,
  restarting = false,
  /** go-v2.78: the GO's ` --slot N`. */
  slot = ''
): string {
  const what = sanitizeTerminalText(known.title ?? known.url, { maxLength: 300 });
  const where = sanitizeTerminalText(known.locator, { maxLength: 200 });
  const settled = `${targetNo ? `CH-${targetNo}` : 'This target'} is already settled: ${what}, ${where}. Nothing was solved`;
  // The GO is named again as `endLine` names it: with its own options, or its one-off selection kept.
  return restarting
    ? `${settled}.`
    : `${settled}; run ${goAgainText(name, oneOff, again, slot)} again for another pick.`;
}
/** 0.1.25: how many times one `go` command starts a new GO on its own after one ended on a known result. */
export const maxGoRestarts = 2;
/** 0.1.25: the one line said, below a known result's card, when the same `go` command starts a new GO on its own. */
export const goRestartLine = (targetNo: number | null) =>
  `${targetNo ? `CH-${targetNo}` : 'This problem'} is already settled (known result). Looking for another problem…`;
