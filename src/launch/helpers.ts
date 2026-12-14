import { TransportError } from '../http.ts';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { privateDirectory, writeExclusive } from '../providers/storage.ts';
import { canonicalTransportJson, transportDigest } from '@coldharvest/contracts/go-v2';
import { launchRequestSchema, type LaunchExecutor } from '../providers/types.ts';
import { helperOutput, modelGrammar } from './output.ts';
import { executionSpend } from './route-check.ts';
import { LaunchServiceError, launchMutation, type LaunchResponse, type LaunchService } from './service.ts';

// A terminal read or a participant closure cannot authorize another subscription call.
export function mayWriteAfterResearch(status: string, completedHere: boolean) {
  return status === 'completed' && completedHere;
}
export class HelperRouteError extends Error {}
type Inputs = LaunchResponse<'helperInputs'>;
type Lesson = { lesson: string; runNumbers: number[] };

/** A publish the service refused or that never arrived: the model's output and the service's error, kept for a capture. */
export class HelperPublishError extends Error {
  readonly lessons: readonly Lesson[];
  readonly published: readonly Lesson[];
  constructor(lessons: readonly Lesson[], published: readonly Lesson[], cause: unknown) {
    super('The helper was not published.', { cause });
    this.lessons = lessons;
    this.published = published;
  }
}

// The service's own publication rules (coldharvest helper-service `writeHelper`), applied before publishing so that
// one lesson it would refuse does not cost the whole helper. Keep these in step with the service.
const helperTextLimit = 32000;
const helperWordLimit = 1500;
const identifier = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;
const namesRun = (lesson: string) => /\bruns?\s*#?\s*\d/i.test(lesson.normalize('NFKC').replace(/[*_`~\[\]\\]/g, ''));
/** The note text the service assembles from the lessons. */
export function helperText(lessons: readonly Lesson[]) {
  return lessons
    .map(
      ({ lesson, runNumbers }) =>
        '- ' + lesson + ' (' + [...new Set(runNumbers)].map((n) => 'Run ' + n).join(', ') + ')'
    )
    .join('\n');
}
const fits = (text: string) =>
  text.length <= helperTextLimit && text.replace(/^- /gm, '').split(/\s+/u).length <= helperWordLimit;
/** A run the service lets a lesson cite: an accepted result, or a counterexample or refutation. */
const citable = (row: Inputs['runs'][number]) =>
  row.results.some((x) => x.accepted) || row.approaches.some((x) => ['counterexample', 'refutation'].includes(x.kind));
/**
 * The runs this refresh may cite: the citable runs on its pages, and those the previous version cites (its lessons
 * carry over, and their runs are not on the pages unless the service rebuilt the note). The service re-checks a
 * carried citation against current evidence, so a refusal is retried once without them (see `refreshHelper`).
 */
export function citableRuns(runs: Inputs['runs'], previous: Inputs['previous']) {
  const numbers = new Set(runs.filter(citable).map((row) => row.runNumber));
  for (const line of previous?.text.split('\n') ?? []) {
    const cited = /\((Run \d+(?:, Run \d+)*)\)$/.exec(line)?.[1];
    for (const n of cited?.split(', ') ?? []) numbers.add(Number(n.slice(4)));
  }
  return numbers;
}
export type DroppedLessons = { uncited: number; namesRun: number; identifier: number; length: number };
/**
 * The lessons the service will accept, in the writer's order: each keeps only its citable runs, and a lesson left with
 * none, or whose text names a run or carries an identifier, is dropped. Past the length limit the lowest-ranked go.
 */
export function publishableLessons(lessons: readonly Lesson[], cite: ReadonlySet<number>) {
  const dropped: DroppedLessons = { uncited: 0, namesRun: 0, identifier: 0, length: 0 };
  const kept: Lesson[] = [];
  for (const { lesson, runNumbers } of lessons) {
    const cited = [...new Set(runNumbers)].filter((n) => cite.has(n));
    if (identifier.test(lesson)) dropped.identifier++;
    else if (namesRun(lesson)) dropped.namesRun++;
    else if (!cited.length) dropped.uncited++;
    else kept.push({ lesson, runNumbers: cited });
  }
  // A lesson too long to publish on its own would otherwise push out every shorter one ranked below it.
  for (let i = kept.length - 1; i >= 0; i--)
    if (!fits(helperText([kept[i]!]))) {
      kept.splice(i, 1);
      dropped.length++;
    }
  while (kept.length && !fits(helperText(kept))) {
    kept.pop();
    dropped.length++;
  }
  return { lessons: kept, dropped };
}
/** Keep a refused publication for diagnosis: the model's lessons, what was sent and the service's error. Private. */
export async function saveHelperFailure(directory: string, subfieldKey: string, failure: HelperPublishError) {
  await privateDirectory(directory, true);
  const cause = failure.cause as {
    name?: string;
    message?: string;
    code?: unknown;
    requestId?: unknown;
    serverMessage?: unknown;
  };
  const name = new Date().toISOString().replace(/[:.]/g, '-') + '-' + subfieldKey + '.json';
  await writeExclusive(
    directory,
    name,
    JSON.stringify(
      {
        subfieldKey,
        lessons: failure.lessons,
        published: failure.published,
        error: {
          name: cause?.name ?? null,
          message: cause?.message ?? String(failure.cause),
          code: cause?.code ?? null,
          requestId: cause?.requestId ?? null,
          serverMessage: cause?.serverMessage ?? null,
        },
      },
      null,
      2
    ) + '\n'
  );
  return path.join(directory, name);
}
// Preserve the previous note, run identities, reasons, verdicts and snapshot.
// A large rebuild can exceed the native turn limit even when every page fits.
// Shorten excerpts together and mark truncation explicitly. Never infer a
// negative result from omitted material.
function writerInput(page: Inputs, subfieldKey: string, runs: Inputs['runs']) {
  const { previous, snapshot } = page;
  const limit = 512 * 1024;
  const encode = (rows: Inputs['runs'], abridged: boolean) =>
    canonicalTransportJson({ subfieldKey, previous, runs: rows, snapshot, abridged });
  const full = encode(runs, false);
  if (Buffer.byteLength(full) <= limit) return full;
  for (let width = 2048; width >= 8; width /= 2) {
    const excerpt = (s: string) => (s.length <= width ? s : s.slice(0, width).replace(/[\uD800-\uDBFF]$/u, '') + '…');
    const short = encode(
      runs.map((row) => ({
        ...row,
        results: row.results.map((x) => ({ ...x, summary: excerpt(x.summary), objections: x.objections.map(excerpt) })),
        approaches: row.approaches.map((x) => ({
          ...x,
          statement: excerpt(x.statement),
          explanation: excerpt(x.explanation),
        })),
      })),
      true
    );
    if (Buffer.byteLength(short) <= limit) return short;
  }
  throw new Error('Helper evidence exceeds the writer budget.');
}

export async function helperRequest(page: Inputs, subfieldKey: string, runs: Inputs['runs']) {
  const { provider, model: modelId, effort, instructions } = page;
  if ((provider !== 'openai' && provider !== 'anthropic') || !effort) throw new Error('Unsupported helper route.');
  const model = {
    provider,
    modelId,
    effort,
    mode: 'subscription',
    capabilities: ['isolated_context', 'structured_output'],
  };
  const grammar = modelGrammar('helper', provider, 'subscription');
  const id = randomUUID();
  // The adapter's preparation profile is a text-only native session. The
  // output and ledger role are independent of all research executions.
  const profile = {
    format: 'execution-profile-v7',
    revision: 'helper-v1',
    role: 'solve_preparation',
    model,
    modelPolicy: { id, sha256: await transportDigest(model) },
    promptPolicy: { id, sha256: await transportDigest(instructions) },
    thinking: 'provider_default',
    computation: null,
    limits: {
      deadlineMs: 600000,
      maxToolCalls: 1,
      maxSearchCalls: null,
      maxFetchCalls: null,
      maxOutputTokens: null,
      maxReasoningTokens: null,
      tokenEnforcement: 'none',
    },
  };
  return launchRequestSchema.parse({
    executionId: randomUUID(),
    system:
      instructions +
      '\nWhen abridged, excerpts may be incomplete. Omit lessons that depend on missing text.\n' +
      grammar.instructions,
    user: writerInput(page, subfieldKey, runs),
    task: {
      id,
      kind: profile.role,
      model,
      profile,
      problemVersionId: null,
      critiqueTarget: null,
      acceptedInput: null,
      launch: {
        outputRole: 'helper',
        profileSha256: await transportDigest(profile),
        grammar: grammar.schema,
        repairs: 0,
        requests: 1,
        context: {
          targetVersionId: null,
          resultRevisionId: null,
          snapshotId: null,
          findingIds: [],
          artifactIds: [],
          offeredTargetIds: [],
          selectedFieldKeys: [],
          producedPaths: [],
        },
      },
    },
  });
}

export async function writeNote(
  executor: LaunchExecutor,
  page: Inputs,
  key: string,
  runs: Inputs['runs'],
  signal: AbortSignal
) {
  const request = await helperRequest(page, key, runs);
  try {
    const prepared = await executor.prepareLaunch(request, signal);
    const outcome = await executor.dispatchLaunch(prepared, signal);
    const spend = await executionSpend(prepared.directory, outcome);
    if (outcome.failure === 'allowance_exhausted')
      throw new HelperRouteError('Subscription allowance exhausted. Remaining helpers stay due.');
    if (outcome.state !== 'returned' || outcome.failure || outcome.research?.role !== 'helper')
      throw new Error('No helper output.');
    return { lessons: helperOutput.parse(outcome.research.output).lessons, spend };
  } finally {
    await executor.releasePreparedLaunch?.();
  }
}

export async function refreshHelper(
  service: LaunchService,
  receipt: string,
  executor: LaunchExecutor,
  subfieldKey: string,
  writerRunId: string | null,
  signal: AbortSignal,
  route: { provider: string; modelId: string; effort?: string | null } | undefined,
  subscriptions: readonly string[]
) {
  const params = { subfieldKey };
  let first: Inputs | undefined;
  const runs: Inputs['runs'] = [];
  let after = 0;
  for (;;) {
    const page: Inputs = await service.call(
      'helperInputs',
      params,
      { protocol: 'go-v2', writerRunId, after },
      receipt,
      signal
    );
    if (!subscriptions.includes(page.provider))
      throw new HelperRouteError('The helper subscription is not enabled. Review provider access in setup.');
    if (route && (route.provider !== page.provider || route.modelId !== page.model || route.effort !== page.effort))
      throw new Error('Writer route changed.');
    first ??= page;
    if (first.snapshot !== page.snapshot) throw new Error('Helper evidence changed.');
    runs.push(...page.runs);
    if (page.next === null) break;
    if (page.next <= after) throw new Error('Invalid helper cursor.');
    after = page.next;
  }
  if (
    !first.previous &&
    !runs.some(
      (r) =>
        r.results.some((x) => x.accepted) || r.approaches.some((x) => ['counterexample', 'refutation'].includes(x.kind))
    )
  )
    return null;
  const written = await writeNote(executor, first, subfieldKey, runs, signal);
  const onPages = citableRuns(runs, null);
  const publish = async ({ lessons }: ReturnType<typeof publishableLessons>) => {
    const body = { ...launchMutation(randomUUID()), snapshot: first.snapshot, writerRunId, lessons };
    const send = () => service.call('writeHelper', params, body, receipt, signal);
    return send().catch((error) => {
      if (!(error instanceof TransportError) || signal.aborted) throw error;
      return send();
    });
  };
  let chosen = publishableLessons(written.lessons, citableRuns(runs, first.previous));
  if (!chosen.lessons.length) return { version: null, spend: written.spend, lessons: 0, dropped: chosen.dropped };
  let published;
  try {
    published = await publish(chosen).catch(async (error) => {
      // A carried citation the service no longer finds citable refuses the whole helper: publish once more, citing
      // only the runs on this refresh's pages.
      if (
        signal.aborted ||
        !(error instanceof LaunchServiceError && error.code === 'BAD_REQUEST') ||
        !chosen.lessons.some((x) => x.runNumbers.some((n) => !onPages.has(n)))
      )
        throw error;
      const strict = publishableLessons(written.lessons, onPages);
      if (!strict.lessons.length) throw error;
      chosen = strict;
      return publish(strict);
    });
  } catch (error) {
    // An interrupt is not a refusal: nothing to keep.
    if (signal.aborted) throw error;
    throw new HelperPublishError(written.lessons, chosen.lessons, error);
  }
  return { version: published.version, spend: written.spend, lessons: chosen.lessons.length, dropped: chosen.dropped };
}
