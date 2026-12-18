import {
  PublicationReadmeRuleError,
  previousPublicationReadmeOpening,
  previousPublicationMathInstruction,
  publicationMathInstruction,
  editorialPublicationReadmeOpening,
  previousPublicationSourceInstruction,
  publicationReadmeInstructions,
  publicationSourceInstruction,
} from './readme.ts';
import { spendBasis } from '../spend-label.ts';
import { providerName } from '../../ui/names.ts';
import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  budgetInstructions,
  canonicalTransportJson,
  idSchema,
  modelOutputGrammar,
  publishOutputSchema,
  submitInstructions,
  submitToolName,
  submitToolDescription,
  transportDigest,
  submitToolDefinition,
  type PublicationLane,
} from '@coldharvest/contracts/go-v2';
import {
  executionMayHaveStarted,
  loadLaunchPrepared,
  privateDirectory,
  readCapture,
  readPrivate,
} from '../../providers/storage.ts';
import { submissionLog, submissionLogFile } from '../submit.ts';
import { recoverCaptures, recoverReceipt } from '../../providers/receipt.ts';
import type { LaunchExecutionOutcome, LaunchExecutor, LaunchPrepared, LaunchRequest } from '../../providers/types.ts';
import { claudeCodeResultEstimate } from '../../providers/claude.ts';
import { nativeInput } from '../../providers/subscription.ts';
import { retainVerificationJson, readVerificationJson } from '../verification-phase.ts';
import { verificationRates } from '../../providers/usage-estimate.ts';
import { adapterOf, launchRequest } from '../engine.ts';
import { checkRoute, executionSpend, type RouteSpend } from '../route-check.ts';
import { sanitizeTerminalText } from '../../text.ts';
import type { LaunchTask } from '../session.ts';
import { inspectPublicationAttachment } from './archive.ts';
import {
  publicationAccountFailure,
  publicationProviderMessage,
  publicationProviderNext,
  publicationSessionEnd,
  type PublicationSessionEnd,
} from './provider-error.ts';
import { publicationDocumentContents, publicationDocuments, type PublicationPackageInput } from './package.ts';
import { publicationScanner, publicationTextCheck, type PublicationExclusions } from './privacy.ts';
import {
  publicationAttribution,
  publicationAuthorGuidance,
  publicationStandaloneGuidance,
  publicationDraftingTemplate,
  previousPublicationCiTemplate,
  publicationDocumentsForAuthor,
  publicationRecoveryContexts,
  inspectPublicationModelInput,
  publicationAmount,
  publicationCostNote,
  PublicationMeasuredError,
  PublicationProviderError,
  type PublicationAuthor,
  type PublicationModelRequest,
} from './model.ts';

function authorTask(profile: PublicationLane['profile']) {
  return { id: randomUUID(), profile, targetVersionId: null, critiqueTarget: null } as unknown as LaunchTask;
}

async function authorRequest(
  lane: PublicationLane,
  draft: Pick<PublicationModelRequest, 'instructions'> & { context: object }
) {
  const { profile } = lane;
  const provider = adapterOf(profile);
  const mode = profile.model.mode;
  const task = authorTask(profile);
  const request = await launchRequest(
    task,
    {
      instructions: [lane.instructions, ...draft.instructions].join('\n'),
      budget: budgetInstructions(profile),
      submit: { instructions: submitInstructions, tool: submitToolDefinition('publish', provider, mode) },
      suppliedPolicies: [],
      context: draft.context,
      currentDate: new Date().toISOString().slice(0, 10),
      grammar: modelOutputGrammar('publish', provider, mode),
    },
    randomUUID(),
    { selectedFieldKeys: [] },
    { outputRole: 'publish' }
  );
  return { request, task, mode };
}

// Only a new dispatch needs current prices. The historical token limit remains part of the saved envelope.
function admitAuthorRequest(lane: PublicationLane, request: LaunchRequest) {
  const rates = verificationRates(request.task.model);
  if (!rates) throw new Error('This publication model has no published API price for its cap.');
  return lane.defaultCapMicrousd;
}

function staticAuthorRequest(lane: PublicationLane, template = publicationDraftingTemplate()) {
  return authorRequest(lane, { ...template, context: {} });
}

/** Native preparation probes local installation, account and supported controls; only dispatch starts an authoring session. */
export async function checkPublicationNativeAccess(
  lane: PublicationLane,
  executor: (task: LaunchTask) => LaunchExecutor,
  signal: AbortSignal
) {
  const { request, task } = await staticAuthorRequest(lane);
  const adapter = executor(task);
  try {
    await adapter.prepareLaunch(request, signal);
  } finally {
    await adapter.releasePreparedLaunch?.();
  }
}

/**
 * #143: one small task on the exact publication author route, as `check --publish` runs it. A refusal the
 * provider states (credit, credentials, model access, rate limit) is reported in its own words.
 */
export async function checkPublicationAuthorRoute(
  lane: PublicationLane,
  executor: (task: LaunchTask) => LaunchExecutor,
  signal: AbortSignal
): Promise<{ passed: boolean; message: string | null; account: boolean; next?: string; spend: RouteSpend }> {
  const { provider, modelId, effort } = lane.profile.model;
  if (provider !== 'openai' && provider !== 'anthropic')
    throw new Error('Configure usable access for your default provider’s publication route.');
  const { task } = await staticAuthorRequest(lane);
  // The check's own session, as its dispatch returned it.
  let seen: { prepared: LaunchPrepared; outcome: LaunchExecutionOutcome } | null = null;
  const adapter = executor(task);
  const observed = new Proxy(adapter, {
    get(target, key) {
      if (key === 'dispatchLaunch')
        return async (...args: Parameters<LaunchExecutor['dispatchLaunch']>) => {
          const outcome = await target.dispatchLaunch(...args);
          seen = { prepared: args[0] as LaunchPrepared, outcome };
          return outcome;
        };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const result = await checkRoute(
    { provider, modelId, effort, role: 'publish', profile: lane.profile },
    observed,
    signal
  );
  const session = seen as { prepared: LaunchPrepared; outcome: LaunchExecutionOutcome } | null;
  const end = session ? await publicationSessionEnd(session.prepared, session.outcome) : null;
  if (result.passed) {
    // A pass whose native session may still be running admits no further paid work: the next publish asks for
    // the stop acknowledgement first.
    if (!session || publicationSessionMayBeRunning(session.outcome, end!))
      return {
        passed: false,
        account: false,
        message:
          'The publication author route check passed, but its native session did not confirm it stopped. Nothing was started after it.',
        next: 'Run publish again. It asks you to confirm that the check session has stopped before more paid work.',
        spend: result.spend,
      };
    return { passed: true, message: null, account: false, spend: result.spend };
  }
  const account = session && publicationAccountFailure(session.outcome);
  if (session && end && account)
    return {
      passed: false,
      message: publicationProviderMessage(lane.profile.model, account, end.providerText, 'route check'),
      account: true,
      // The same proof as an author session's: a refusal whose stream reports no cost and no tokens.
      spend:
        !result.spend.measured && !publicationSessionMayBeRunning(session.outcome, end) && end.zeroSpend
          ? { microusd: 0, measured: true }
          : result.spend,
    };
  return {
    passed: false,
    account: false,
    message:
      'The publication author route check did not pass (' +
      sanitizeTerminalText(result.failure ?? 'unknown', { maxLength: 300 }) +
      ').',
    spend: result.spend,
  };
}

async function historicalClaudeEstimate(prepared: LaunchPrepared, outcome: LaunchExecutionOutcome) {
  const terminal = outcome.profile?.control?.terminal;
  if (terminal?.harness !== 'claude_code') return 0;
  const captures = await recoverCaptures(path.dirname(prepared.directory), prepared);
  const stdout = captures?.find(({ name }) => name === 'stdout.ndjson');
  if (!stdout) throw new Error('The saved publication capture is missing.');
  const bytes = await readCapture(prepared.directory, stdout.name);
  if (bytes.length !== stdout.byteLength || createHash('sha256').update(bytes).digest('hex') !== stdout.sha256)
    throw new Error('The saved publication capture differs from its usage receipt.');
  for (const line of bytes.toString('utf8').split('\n')) {
    try {
      const frame = JSON.parse(line);
      if (
        frame?.type === 'result' &&
        frame.session_id === terminal.providerSessionId &&
        frame.subtype === terminal.status
      )
        return claudeCodeResultEstimate(frame) ?? 0;
    } catch {}
  }
  throw new Error('The saved Claude result is missing from its publication capture.');
}

function recordedClaudeEstimate(outcome: LaunchExecutionOutcome) {
  const estimate = outcome.usage?.claudeCodeListEstimateMicrousd;
  return typeof estimate === 'number' && Number.isSafeInteger(estimate) && estimate >= 0 ? estimate : null;
}

/** Call only after verifying the saved capture and settlement identity. Never reprice a measured ledger. */
export async function recoveredPublicationEstimate(
  prepared: LaunchPrepared,
  outcome: LaunchExecutionOutcome,
  settlement: Pick<Settlement, 'spendMicrousd' | 'minimumMicrousd'>
) {
  const observed = settlement.spendMicrousd ?? settlement.minimumMicrousd ?? 0;
  const ledger = settlement.spendMicrousd === null ? (await executionSpend(prepared.directory, outcome)).microusd : 0;
  const claudeEstimate = Math.max(
    recordedClaudeEstimate(outcome) ?? 0,
    await historicalClaudeEstimate(prepared, outcome)
  );
  return Math.max(observed, ledger, claudeEstimate);
}

// #143: a session whose verified capture ends with its own final `result` frame has ended, even when the
// local process group could not be confirmed stopped.
export function publicationSessionMayBeRunning(outcome: LaunchExecutionOutcome, end: PublicationSessionEnd) {
  return outcome.profile?.control?.localProcess === 'unknown' && !end.ended;
}

async function publicationSpend(directory: string, outcome: LaunchExecutionOutcome, end: PublicationSessionEnd) {
  if (outcome.state === 'rejected_before_execution') return { measured: true, microusd: 0 };
  const ledger = await executionSpend(directory, outcome);
  const claudeEstimate = recordedClaudeEstimate(outcome);
  const running = publicationSessionMayBeRunning(outcome, end);
  // A provider refusal whose final frame reports no cost and no tokens, with no model response, spent nothing.
  if (!ledger.measured && !running && end.zeroSpend && publicationAccountFailure(outcome))
    return { measured: true, microusd: 0 };
  const measured = ledger.measured && !running;
  if (claudeEstimate === null) return { ...ledger, measured };
  // Claude Code reports its list-price estimate on the terminal result, separately from
  // the request ledger. It can raise the observed amount but cannot account for
  // an unpriced retry, compaction or missing response evidence.
  return { measured, microusd: Math.max(ledger.microusd, claudeEstimate) };
}

// Native execution state describes the harness. The adapter separately authenticates and validates
// the first submitted value. A missing final envelope or a deadline can follow that acceptance.
export function acceptedPublicationSubmission(outcome: LaunchExecutionOutcome, role: 'publish' | 'verify_review') {
  return (
    outcome.launch?.submitted === true &&
    outcome.research?.role === role &&
    outcome.state !== 'rejected_before_execution' &&
    (!outcome.failure ||
      outcome.failure === 'timeout' ||
      outcome.failure === 'transport' ||
      outcome.failure === 'unknown' ||
      (role === 'publish' &&
        (outcome.failure === 'rate_limited' ||
          outcome.failure === 'allowance_exhausted' ||
          outcome.failure === 'turn_limit' ||
          outcome.failure === 'output_limit' ||
          (outcome.failure === 'invalid_output' &&
            outcome.launch.terminalStatus === 'error_max_structured_output_retries'))))
  );
}

function authoredDocuments(outcome: LaunchExecutionOutcome, request: LaunchRequest, spendMicrousd: number | null) {
  const cost = publicationCostNote(spendMicrousd, request.task.model.mode);
  const { identity } = outcome;
  const { model } = request.task;
  if (
    ((outcome.state !== 'returned' || outcome.failure) && !acceptedPublicationSubmission(outcome, 'publish')) ||
    outcome.research?.role !== 'publish' ||
    identity?.executionId !== request.executionId ||
    identity.taskId !== request.task.id ||
    identity.requestedModel !== model.modelId ||
    identity.requestedEffort !== model.effort ||
    (identity.effectiveModel !== null && identity.effectiveModel !== model.modelId) ||
    (identity.effectiveEffort !== null && identity.effectiveEffort !== model.effort)
  )
    throw new Error('The publication model did not return documents on the selected route.' + cost);
  const parsed = publishOutputSchema.safeParse(outcome.research.output);
  if (!parsed.success) throw new Error('The publication model did not supply valid documents.' + cost);
  const { kind: _kind, ...output } = parsed.data;
  return output;
}

// The two generated IDs and dated envelope identify a particular dispatch. Everything
// else, including both prompts, the compiler evidence inventory, grammar and caps, must match.
export function publicationRequestIdentity({ system, user, task: { id: _taskId, ...task } }: LaunchRequest) {
  return canonicalTransportJson({ system, user: user.replace(/^Current date: \d{4}-\d{2}-\d{2}\n\n/u, ''), task });
}

// A launch request is adapter-independent. Re-encode the acknowledged request using the
// current encoder and its historical date, IDs and observed harness controls. Recovery
// runs offline; subsequent changes to vendor-managed policy are outside this receipt.
function publicationEnvelope(prepared: LaunchPrepared) {
  const { request } = prepared;
  return nativeInput(request, prepared.controls, prepared.adapterVersion);
}

export interface DraftPrivacy {
  authoringExecutionId?: string;
  reviewClearedOnly?: boolean;
  exclusionsDigest: string;
  scanDocuments(
    documents: PublicationPackageInput['documents'],
    signal: AbortSignal,
    includeReadme?: boolean
  ): Promise<void>;
  scanManuscript(
    manuscript: ReturnType<typeof publicationDocumentsForAuthor>['manuscript'],
    signal: AbortSignal
  ): Promise<void>;
  /** Installed by the selected execution only. Called once its proposed destination and whole package pass scanning. */
  packageScanned?: (inventoryDigest: string, suggestionDigest?: string) => Promise<boolean>;
}

export async function draftPrivacy(exclusions: PublicationExclusions): Promise<DraftPrivacy> {
  const scanner = publicationScanner(exclusions);
  return {
    async scanDocuments(documents, signal, includeReadme = true) {
      const checkPath = publicationTextCheck(scanner);
      for (const { path, text } of publicationDocumentContents(documents)) {
        signal.throwIfAborted();
        if (!includeReadme && path === 'README.md') continue;
        checkPath(path);
        scanner.checkTextDigest(text);
        await inspectPublicationAttachment(path, new Blob([text]), scanner, signal);
      }
    },
    async scanManuscript(manuscript, signal) {
      await inspectPublicationModelInput(manuscript, scanner, signal);
    },
    exclusionsDigest: await transportDigest({
      texts: [...new Set(exclusions.privateTexts)].sort(),
      files: [...new Set(exclusions.privateFileSha256.map((digest) => digest.toLowerCase()))].sort(),
    }),
  };
}

const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const clearanceFile = /^publication-privacy-([0-9a-f]{64})\.json$/u;

const settlementSchema = z.strictObject({
  identity: digestSchema,
  templateDigest: digestSchema,
  exclusionsDigest: digestSchema,
  admittedMicrousd: z.number().int().positive(),
  minimumMicrousd: z.number().int().nonnegative().optional(),
  spendMicrousd: z.number().int().nonnegative().nullable(),
});

type Settlement = Omit<z.infer<typeof settlementSchema>, 'identity'>;
function settlementIdentity(prepared: LaunchPrepared, outcome: LaunchExecutionOutcome, settlement: Settlement) {
  const { request, inputSha256 } = prepared;
  // The native MCP tool description is outside the adapter's serialized envelope.
  return transportDigest({
    executionId: request.executionId,
    inputSha256,
    outcome,
    templateDigest: settlement.templateDigest,
    exclusionsDigest: settlement.exclusionsDigest,
    admittedMicrousd: settlement.admittedMicrousd,
    ...(settlement.minimumMicrousd !== undefined && { minimumMicrousd: settlement.minimumMicrousd }),
    spendMicrousd: settlement.spendMicrousd,
    submitTool: request.task.launch.submit
      ? { name: submitToolName, description: submitToolDescription, inputSchema: request.task.launch.grammar }
      : null,
  });
}

const publicationUsageFile = 'publication-usage.json';

export async function verifyPublicationCaptures(prepared: LaunchPrepared): Promise<boolean> {
  const captures = await recoverCaptures(path.dirname(prepared.directory), prepared);
  if (!captures?.some(({ name }) => name === 'stdout.ndjson')) return false;
  for (const capture of captures) {
    const bytes = await readCapture(prepared.directory, capture.name);
    if (bytes.length !== capture.byteLength || createHash('sha256').update(bytes).digest('hex') !== capture.sha256)
      return false;
  }
  return true;
}

export async function readPublicationCall(root: string, id: string, adapter: LaunchExecutor) {
  const prepared = await loadLaunchPrepared(root, id);
  if (!prepared) return null;
  const settlement = await readVerificationJson(prepared.directory, publicationUsageFile, settlementSchema);
  if (!settlement) return null;
  const outcome = await recoverPublicationCall(adapter, prepared, settlement);
  return outcome && { prepared, outcome, settlement };
}

async function recoverPublicationCall(
  adapter: LaunchExecutor,
  prepared: LaunchPrepared,
  settlement: z.infer<typeof settlementSchema>
) {
  if (publicationEnvelope(prepared) !== prepared.input) return null;
  const outcome = await adapter.recoverLaunch(prepared);
  return outcome && settlement.identity === (await settlementIdentity(prepared, outcome, settlement)) ? outcome : null;
}

/** Inspect native dispatches independently of which drafts can be offered for reuse. */
async function authorStopUnconfirmedIn(
  root: string,
  signal: AbortSignal,
  role: 'publish' | 'verify_review' = 'publish'
) {
  const entries = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const marked = new Set<string>();
  if (role === 'verify_review') {
    for (const entry of entries) {
      const marker = /^readme-review-([0-9a-f-]{36})\.json$/u.exec(entry.name);
      if (!marker) continue;
      const id = marker[1]!;
      const retained = await readVerificationJson(root, entry.name, idSchema).catch(() => null);
      if (retained !== id || !entries.some((item) => item.name === id && item.isDirectory())) return true;
      marked.add(id);
    }
  }
  for (const entry of entries) {
    signal.throwIfAborted();
    if (!entry.isDirectory() || !idSchema.safeParse(entry.name).success) continue;
    try {
      if (role === 'publish' && (await authorStopUnconfirmedIn(path.join(root, entry.name), signal, 'verify_review')))
        return true;
      if (!marked.has(entry.name) && !(await executionMayHaveStarted(path.join(root, entry.name)))) continue;
      const prepared = await loadLaunchPrepared(root, entry.name);
      if (!prepared || prepared.request.task.launch.outputRole !== role) return true;
      const outcome = await recoverReceipt(root, prepared);
      if (!outcome) return true;
      if (
        outcome.profile?.control?.localProcess === 'unknown' &&
        !(await publicationSessionEnd(prepared, outcome)).ended
      )
        return true;
    } catch {
      signal.throwIfAborted();
      return true;
    }
  }
  return false;
}

export async function publicationAuthorStopUnconfirmed(accountRoot: string, signal: AbortSignal) {
  const roots = await readdir(accountRoot, { withFileTypes: true });
  for (const entry of roots) {
    signal.throwIfAborted();
    if (
      entry.isDirectory() &&
      /^executions-[a-f0-9]{64}$/u.test(entry.name) &&
      (await authorStopUnconfirmedIn(path.join(accountRoot, entry.name), signal))
    )
      return true;
  }
  // #143: the author route checks' own native sessions, retained one folder per check.
  const checks = path.join(accountRoot, 'author-route-checks');
  const checkRoots = await readdir(checks, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of checkRoots) {
    signal.throwIfAborted();
    if (entry.isDirectory() && (await authorStopUnconfirmedIn(path.join(checks, entry.name), signal))) return true;
  }
  return false;
}

async function publicationCandidates(root: string) {
  const entries = await privateDirectory(root)
    .then(() => readdir(root, { withFileTypes: true }))
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !idSchema.safeParse(entry.name).success) continue;
    const directory = path.join(root, entry.name);
    try {
      const settled = await readVerificationJson(directory, publicationUsageFile, settlementSchema);
      if (!settled || (settled.spendMicrousd !== null && settled.spendMicrousd > settled.admittedMicrousd)) continue;
      const terminal = await stat(path.join(directory, 'outcome.json'));
      if (terminal.isFile()) candidates.push({ id: entry.name, time: terminal.mtimeMs, settled });
    } catch {
      // Missing or damaged local execution files cannot support credential-free recovery.
    }
  }
  return candidates.sort((one, two) => two.time - one.time);
}

export interface SavedPublicationAuthor {
  executionId?: string;
  spendMicrousd: number | null;
  observedEstimateMicrousd?: number;
  authorSessionMayBeRunning?: boolean;
  author: PublicationAuthor;
}

interface PublicationHistory {
  lane: PublicationLane;
  root: string;
  executor(task: LaunchTask): LaunchExecutor;
  signal: AbortSignal;
  privacy(): Promise<DraftPrivacy>;
  attribution: ReturnType<typeof publicationAttribution>;
  draft: PublicationModelRequest | undefined;
}

/** With no draft, preflight verifies all locally knowable facts. Exact prompt comparison follows paper/evidence retrieval. */
export async function* savedPublicationAuthors(history: PublicationHistory): AsyncGenerator<SavedPublicationAuthor> {
  const { lane, root, executor, signal } = history;
  const candidates = await publicationCandidates(root);
  if (!candidates.length) return;
  const profileDigest = await transportDigest(lane.profile);
  const current: (Pick<PublicationModelRequest, 'instructions'> & { context?: object })[] = history.draft
    ? [history.draft]
    : [false, true].flatMap((supplied) => [
        publicationDraftingTemplate(false, false, supplied),
        publicationDraftingTemplate(true, false, supplied),
        publicationDraftingTemplate(false, true, supplied),
      ]);
  // Reconstruct the 0.1.10–0.1.12 instructions before applying any older substitutions.
  const historical = history.draft
    ? [...current, ...publicationRecoveryContexts(history.draft).map((context) => ({ ...history.draft!, context }))]
    : current;
  // 0.1.12–0.1.13 drafts: the 0.1.12 guidance without 0.1.14's standalone-quote and inline-math lines.
  const withoutStandalone = (template: (typeof historical)[number]) => ({
    ...template,
    instructions: template.instructions.filter(
      (line) => !publicationStandaloneGuidance.some((added) => line === added)
    ),
  });
  const guidedTemplates = historical.map(withoutStandalone);
  const templates = guidedTemplates.map((template) => ({
    ...template,
    instructions: template.instructions.filter((line) => !publicationAuthorGuidance.some((added) => line === added)),
  }));
  // Preserve the exact earlier opening for paid drafts. Assemble older variants from
  // that template only, so recovery never accepts an invented mixture of prompt versions.
  const previousTemplates = templates.map((template) => ({
    ...template,
    instructions: template.instructions.map((line) =>
      line === publicationReadmeInstructions[0] ? previousPublicationReadmeOpening : line
    ),
  }));
  const sourceCreditTemplates = previousTemplates.map((template) => ({
    ...template,
    instructions: template.instructions.map((line) =>
      line === publicationSourceInstruction ? previousPublicationSourceInstruction : line
    ),
  }));
  const proposalTemplates = [...previousTemplates, ...sourceCreditTemplates].map((template) => ({
    ...template,
    instructions: template.instructions.map((line) =>
      line === previousPublicationReadmeOpening ? editorialPublicationReadmeOpening : line
    ),
  }));
  const publishTemplates = [...templates, ...previousTemplates, ...sourceCreditTemplates, ...proposalTemplates];
  const earlierTemplates = [...publishTemplates, ...sourceCreditTemplates.map(previousPublicationCiTemplate)];
  // 0.1.10 introduced the explicit `$$` instruction. Every version before it, including
  // the current opening and source credit of 0.1.9, was issued with the earlier math line, exactly as listed here.
  const supportedTemplates = [
    ...current,
    ...guidedTemplates,
    ...templates,
    ...earlierTemplates.map((template) => ({
      ...template,
      instructions: template.instructions.map((line) =>
        line === publicationMathInstruction ? previousPublicationMathInstruction : line
      ),
    })),
  ];
  const expectedInputs = new Map<string, Set<string> | null>();
  for (const template of supportedTemplates) {
    const digest = await transportDigest(
      publicationRequestIdentity((await staticAuthorRequest(lane, template)).request)
    );
    if (!template.context) {
      expectedInputs.set(digest, null);
      continue;
    }
    const expected = publicationRequestIdentity(
      (await authorRequest(lane, { ...template, context: template.context })).request
    );
    const matches = expectedInputs.get(digest) ?? new Set<string>();
    matches.add(expected);
    expectedInputs.set(digest, matches);
  }
  const task = authorTask(lane.profile);
  for (const { id, settled } of candidates) {
    signal.throwIfAborted();
    const { admittedMicrousd } = settled;
    let spendMicrousd = settled.spendMicrousd;
    const ceiling = Math.min(admittedMicrousd, lane.defaultCapMicrousd);
    const expected = expectedInputs.get(settled.templateDigest);
    if (expected === undefined || (spendMicrousd ?? settled.minimumMicrousd ?? 0) > ceiling) continue;
    let output: ReturnType<typeof authoredDocuments>;
    let directory: string;
    let observedEstimateMicrousd: number;
    let authorSessionMayBeRunning: boolean;
    let authored: ReturnType<typeof publicationDocumentsForAuthor>;
    try {
      const saved = await loadLaunchPrepared(root, id);
      if (!saved || saved.request.task.launch.profileSha256 !== profileDigest) continue;
      if (expected !== null && !expected.has(publicationRequestIdentity(saved.request))) continue;
      const outcome = await recoverPublicationCall(executor(task), saved, settled);
      if (!outcome || !(await verifyPublicationCaptures(saved))) continue;
      if (spendMicrousd === null && !acceptedPublicationSubmission(outcome, 'publish')) continue;
      authorSessionMayBeRunning = publicationSessionMayBeRunning(outcome, await publicationSessionEnd(saved, outcome));
      observedEstimateMicrousd = await recoveredPublicationEstimate(saved, outcome, settled);
      if (spendMicrousd !== null) spendMicrousd = observedEstimateMicrousd;
      if (observedEstimateMicrousd > ceiling) continue;
      output = authoredDocuments(outcome, saved.request, spendMicrousd);
      authored = publicationDocumentsForAuthor(
        output,
        history.attribution,
        spendMicrousd,
        saved.request.task.model.mode
      );
      directory = saved.directory;
    } catch {
      signal.throwIfAborted();
      continue;
    }
    const privacy = await history.privacy();
    const sameExclusions = privacy.exclusionsDigest === settled.exclusionsDigest;
    const cleared = sameExclusions ? null : await scannedInventories(directory, settled.identity);
    if (cleared?.size === 0) continue;
    try {
      await privacy.scanDocuments(authored.documents, signal);
      await privacy.scanManuscript(authored.manuscript, signal);
    } catch {
      signal.throwIfAborted();
      continue;
    }
    yield {
      executionId: id,
      spendMicrousd,
      observedEstimateMicrousd,
      authorSessionMayBeRunning,
      author: (_request, meter) =>
        meter.request(ceiling, async () => {
          privacy.authoringExecutionId = id;
          privacy.reviewClearedOnly = cleared !== null;
          privacy.packageScanned = cleared
            ? async (inventory, suggestion) => {
                if (!cleared.has(inventory))
                  throw new Error(
                    'The package differs from its original privacy scan. Choose another saved draft or fresh drafting.'
                  );
                return Boolean(suggestion && cleared.get(inventory)?.has(suggestion));
              }
            : (inventory, suggestion) => retainClearance(directory, settled.identity, inventory, suggestion);
          return {
            output,
            spendMicrousd,
            observedEstimateMicrousd,
            acceptedSubmission: spendMicrousd === null,
            authorSessionMayBeRunning,
          };
        }),
    };
  }
}

// Keep a receipt per scanned inventory. A new packager or concurrent run can safely add another
// only under the original exclusions. After rotation the exact inventory must already be present.
async function retainClearance(directory: string, settlement: string, inventory: string, suggestion?: string) {
  const record = { inventory, suggestion: suggestion ?? null, layout: 'readme-scope' };
  const identity = await transportDigest({ settlement, ...record });
  await retainVerificationJson(directory, 'publication-privacy-' + identity + '.json', record);
  return Boolean(suggestion);
}

const clearanceSchema = z.strictObject({
  inventory: digestSchema,
  suggestion: digestSchema.nullable(),
  layout: z.enum(['local-replay', 'readme-scope']).optional(),
});
async function scannedInventories(directory: string, settlement: string) {
  const cleared = new Map<string, Set<string>>();
  // Another process may remove this execution after discovery. Other drafts remain independent.
  const names = await readdir(directory).catch(() => []);
  for (const name of names) {
    const identity = clearanceFile.exec(name)?.[1];
    if (!identity) continue;
    const scan = await readVerificationJson(directory, name, clearanceSchema).catch(() => null);
    if (!scan || scan.layout !== 'readme-scope' || identity !== (await transportDigest({ settlement, ...scan })))
      continue;
    const suggestions = cleared.get(scan.inventory) ?? new Set<string>();
    if (scan.suggestion) suggestions.add(scan.suggestion);
    cleared.set(scan.inventory, suggestions);
  }
  return cleared;
}

export async function capturePublicationCall(
  adapter: LaunchExecutor,
  request: LaunchRequest,
  admission: Pick<Settlement, 'templateDigest' | 'admittedMicrousd' | 'exclusionsDigest'>,
  signal: AbortSignal,
  reviewDispatch?: () => Promise<void>
) {
  try {
    const prepared = await adapter.prepareLaunch(request, signal);
    signal.throwIfAborted();
    await reviewDispatch?.();
    // Acceptance fixes the documents, but the native result is still needed for usage settlement.
    const outcome = await adapter.dispatchLaunch(prepared, signal);
    const end = await publicationSessionEnd(prepared, outcome);
    const usage = await publicationSpend(prepared.directory, outcome, end);
    const spendMicrousd = usage.measured ? usage.microusd : null;
    const settlement = {
      ...admission,
      ...(!usage.measured && { minimumMicrousd: usage.microusd }),
      spendMicrousd,
    };
    let identity: string;
    try {
      identity = await settlementIdentity(prepared, outcome, settlement);
      await retainVerificationJson(prepared.directory, publicationUsageFile, { identity, ...settlement });
    } catch {
      signal.throwIfAborted();
      const message =
        'Could not save the publication usage receipt.' + publicationCostNote(spendMicrousd, request.task.model.mode);
      throw spendMicrousd === null ? new Error(message) : new PublicationMeasuredError(message, spendMicrousd);
    }
    signal.throwIfAborted();
    return { prepared, outcome, end, settlement: { identity, ...settlement } };
  } finally {
    await adapter.releasePreparedLaunch?.();
  }
}

// A rejected submission never becomes an output. If it is all we have after settlement, name the
// last failed rule using only fixed labels. Never read the rejected text or repeat a log field.
async function unfinishedDraft(directory: string, calls: number) {
  const log = await readPrivate(directory, submissionLogFile, 1_048_576).catch(() => null);
  const entry = log && submissionLog(log).at(-1);
  if (!entry || entry.call !== calls || entry.accepted) return;
  const issue = entry.issues[0];
  if (!issue) return;
  const document = publicationDocuments.find((name) => issue.path === 'documents.' + name);
  const labels: Record<string, string> = {
    publish_documents: 'required document text',
    publish_citation_format: 'citation format',
    publish_citation_author: 'first author',
    publish_latex_escape: 'missing LaTeX backslash',
    publish_math_delimiter: 'math written between \\( \\) or \\[ \\]',
    publish_copyright: 'copyright line',
    publish_copyright_position: 'copyright paragraph at the end',
    publish_introduction: 'opening paragraph',
    publish_heading: 'title and introduction',
    publish_sections: 'section order',
    publish_url: 'Markdown links for web addresses',
    publish_source_label: 'source label',
    publish_byline: 'verification byline',
    publish_terminology: 'internal terminology',
    publish_trust: 'verification disclosures',
    publish_empty_section: 'empty section',
    publish_numbered_overview: 'numbered proof overview',
    publish_display_math: 'displayed formula in the mathematics section',
    publish_display_fence: 'opening and closing display math delimiters on separate lines',
    publish_markdown: 'unreadable Markdown',
  };
  if ((document || issue.path === 'documents') && Object.hasOwn(labels, issue.rule))
    return new PublicationReadmeRuleError(
      issue.rule,
      'The author session ended without a corrected draft. Last failed check for ' +
        (document ?? 'the documents') +
        ': ' +
        labels[issue.rule] +
        '.'
    );
  return undefined;
}

export function publicationAuthor(
  lane: PublicationLane,
  executor: (task: LaunchTask) => LaunchExecutor,
  privacy: DraftPrivacy
): PublicationAuthor {
  return async (draft, meter, signal) => {
    const { request, task } = await authorRequest(lane, draft);
    const templateDigest = await transportDigest(
      publicationRequestIdentity((await staticAuthorRequest(lane, draft)).request)
    );
    const ceiling = admitAuthorRequest(lane, request);
    const { outcome, spendMicrousd, directory } = await meter.request(ceiling, async () => {
      const { prepared, outcome, end, settlement } = await capturePublicationCall(
        executor(task),
        request,
        { templateDigest, admittedMicrousd: ceiling, exclusionsDigest: privacy.exclusionsDigest },
        signal
      );
      const { identity, spendMicrousd, minimumMicrousd } = settlement;
      privacy.authoringExecutionId = request.executionId;
      privacy.reviewClearedOnly = false;
      privacy.packageScanned = (inventory, suggestion) =>
        retainClearance(prepared.directory, identity, inventory, suggestion);
      if (minimumMicrousd !== undefined && minimumMicrousd > ceiling)
        throw new Error(
          // #179 W8l: only an API key's says the amounts.
          request.task.model.mode === 'api_key'
            ? 'Observed publication authoring usage was estimated at ' +
                publicationAmount(minimumMicrousd) +
                ' ' +
                spendBasis([request.task.model.mode]) +
                ', exceeding the admitted ' +
                publicationAmount(ceiling) +
                '. Final usage is unknown.'
            : 'Observed publication authoring usage exceeded what its request admitted. Final usage is unknown.'
        );
      const account = publicationAccountFailure(outcome);
      if (account && !acceptedPublicationSubmission(outcome, 'publish'))
        throw new PublicationProviderError(
          publicationProviderMessage(request.task.model, account, end.providerText, 'author'),
          spendMicrousd,
          publicationProviderNext
        );
      if (outcome.failure === 'refusal') {
        const message =
          providerName(request.task.model.provider) +
          ' stopped publication drafting under its safety policy. Your checked result and the provider receipt are saved.';
        throw spendMicrousd === null ? new Error(message) : new PublicationMeasuredError(message, spendMicrousd);
      }
      return {
        output: { outcome, spendMicrousd, directory: prepared.directory },
        spendMicrousd,
        observedEstimateMicrousd: minimumMicrousd ?? 0,
        acceptedSubmission: acceptedPublicationSubmission(outcome, 'publish'),
        authorSessionMayBeRunning: publicationSessionMayBeRunning(outcome, end),
      };
    });
    signal.throwIfAborted();
    const submissions = outcome.launch?.submissions;
    if (submissions?.rejected && !submissions.accepted && !outcome.research && outcome.failure === 'invalid_output') {
      const failure = await unfinishedDraft(directory, submissions.calls);
      signal.throwIfAborted();
      if (failure) throw failure;
    }
    return authoredDocuments(outcome, request, spendMicrousd);
  };
}
