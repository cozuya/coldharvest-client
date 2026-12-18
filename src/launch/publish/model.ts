import { spendBasis } from '../spend-label.ts';
import { basisPays } from '../money-display.ts';
import type { PublicationResultFacts } from './presentation.ts';
import { publishDefaultCapMicrousd, type PublicationLane } from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { projectGrammar } from '../output.ts';
import { inspectPublicationAttachment, inspectPublicationMarkdown } from './archive.ts';
import { publicationSlugError } from './github.ts';
import {
  checkPublicationHtmlLinks,
  publicationReferenceCheck,
  PublicationReferenceRefusal,
  streamPublicationWebLinks,
} from './links.ts';
import { publicationSourceManifest, type PublicationPackageInput, type PublicationSourceFile } from './package.ts';
import {
  publicationScanner,
  publicationTextCheck,
  scanPublicationPath,
  type PublicationExclusions,
} from './privacy.ts';
import { PublicationDraftRule, PublicationReadmeRuleError, publicationReadmeInstructions } from './readme.ts';
import { authoredOutput, publicationManuscript } from './draft.ts';
import type { PublicationCheckedClaim, PublicationNovelty, PublicationOutreachInput } from './outreach.ts';
import { publicationExcerptBytes, type publicationSourceExcerpts } from './source-excerpts.ts';

export const publicationCapMicrousd = publishDefaultCapMicrousd;

type Provider = 'openai' | 'anthropic';

export interface PublicationRoute {
  role: 'publish';
  tier: PublicationLane['tier'];
  provider: Provider;
  model: string;
  effort: string;
  mode: 'subscription' | 'api_key';
}

export function publicationRoute(
  defaultProvider: Provider | null,
  routes: readonly PublicationRoute[]
): PublicationRoute {
  const matching = routes.filter(
    (route) =>
      route.provider === defaultProvider &&
      route.role === 'publish' &&
      (route.tier === 'publication' || route.tier === 'frontier')
  );
  const route = matching[0];
  if (matching.length !== 1 || !route?.model.trim() || !route.effort.trim())
    throw new Error('Configure one publication route for your default provider.');
  const { role, tier, provider, model, effort, mode } = route;
  return Object.freeze({ role, tier, provider, model, effort, mode });
}

type PackageEvidence = Omit<PublicationPackageInput, 'documents'>;
type ModelEvidence = PackageEvidence & {
  claim: PublicationCheckedClaim;
  resultFacts: PublicationResultFacts;
  originalSources?: readonly { url: string; title: string | null }[];
  originalQuestion: PublicationOutreachInput['question'];
  title: string;
  target: string;
  verifiedAt: string;
  novelty: PublicationNovelty;
  /** Public summaries, references and provenance for this exact result. */
  publicEvidence: readonly string[];
  sourceEvidence?: Awaited<ReturnType<typeof publicationSourceExcerpts>>;
  /** #192 W8f: the Lean formalization was supplied, not written by a ColdHarvest model: its reviewer and verdict. */
  suppliedFormalization?: { reviewer: string; verdict: string | null };
  /** Derived from the exact checked bytes; never used for a new dispatch. */
  historicalAuthorEvidence?: {
    readableStatement?: string;
    /** #72's short excerpt that began at a masked comment-closer line. */
    maskedStartReadableStatement?: string;
  };
};

const inventory = (files: readonly PublicationSourceFile[]) =>
  files.map(({ path, sha256, byteLength }) => ({ path, sha256, byteLength }));

type EvidenceScanner = ReturnType<typeof publicationScanner>;

/**
 * Every string token of a value that is a JSON object or array (the evidence records are canonical JSON), decoded, in
 * order: member names and repeated members included. Else undefined. Read as Markdown, JSON text joins a link to what
 * follows it, since an escaped line break (`\r\n`) is not whitespace (CH-55532: `"source":"https://arxiv.org/abs/…",
 * "statement":"Let\r\n$[u,…` was refused as one address), so a record's links are checked in each of its strings.
 */
function jsonStrings(value: string): string[] | undefined {
  if (!/^\s*[[{]/u.test(value)) return undefined;
  try {
    JSON.parse(value);
  } catch {
    return undefined;
  }
  // In valid JSON a quote outside a string opens one, so the tokens are found in order.
  return [...value.matchAll(/"(?:[^"\\]|\\.)*"/gu)].map((token) => JSON.parse(token[0]) as string);
}

async function inspectModelEvidence(value: string, scan: EvidenceScanner, signal?: AbortSignal, json = false) {
  const check = publicationTextCheck(scan);
  scan.checkTextDigest(value);
  await inspectPublicationAttachment('evidence.txt', new Blob([value]), scan, signal);
  // A JSON record's private text and signatures are scanned above as it is sent; its strings are checked one by one.
  if (json) return;
  inspectPublicationMarkdown(value, scan, signal);
  signal?.throwIfAborted();
  checkPublicationHtmlLinks(value, publicationReferenceCheck(check, 'source'), check);
}

/** A string decoded from a JSON record is text, never a file: a NUL a paper's text escaped there is not binary. */
function inspectDecodedEvidence(value: string, scan: EvidenceScanner, signal?: AbortSignal, json = false) {
  const check = publicationTextCheck(scan);
  scan.checkTextDigest(value);
  const inspect = scan.file();
  inspect(value);
  inspect();
  const links = streamPublicationWebLinks(publicationReferenceCheck(check, 'source'));
  links(value);
  links();
  if (json) return;
  inspectPublicationMarkdown(value, scan, signal);
  signal?.throwIfAborted();
  checkPublicationHtmlLinks(value, publicationReferenceCheck(check, 'source'), check);
}

export async function inspectPublicationModelInput(context: object, scanner: EvidenceScanner, signal?: AbortSignal) {
  // Each value keeps its field path, so a refused link can say where it was (CH-55532).
  // A string decoded from a JSON record is named by its position there, never by a member name, which is its text.
  const values: [unknown, string, boolean][] = [[context, '', false]];
  const scanned = new Set<string>();
  while (values.length) {
    const [value, where, decoded] = values.pop()!;
    if (typeof value === 'string' && !scanned.has(value)) {
      scanned.add(value);
      const strings = jsonStrings(value);
      try {
        if (decoded) inspectDecodedEvidence(value, scanner, signal, strings !== undefined);
        else await inspectModelEvidence(value, scanner, signal, strings !== undefined);
      } catch (error) {
        if (error instanceof PublicationReferenceRefusal && !error.where)
          error.where = 'the publication input field ' + (where || 'value');
        throw error;
      }
      strings?.forEach((member, index) => values.push([member, `${where} (JSON string ${index + 1})`, true]));
    } else if (value && typeof value === 'object') {
      for (const [key, member] of Object.entries(value))
        values.push([member, Array.isArray(value) ? where + '[' + key + ']' : where ? where + '.' + key : key, false]);
    }
  }
  const inspect = scanner.file();
  inspect(JSON.stringify(context));
  inspect();
}

export function publicationAttribution(author: string, year: number) {
  return { author, copyright: 'Copyright ' + year + ' ' + author + (author.endsWith('.') ? '' : '.') };
}

/** The exact two CI instructions used by the previous template. Only saved-draft recovery uses these. */
export function previousPublicationCiTemplate<T extends { instructions: readonly string[] }>(template: T) {
  return {
    ...template,
    instructions: template.instructions.map((line) =>
      line
        .replace(
          /^The client writes scripts\/replay-lean\.sh,/u,
          'The client writes .github/workflows/verify.yml , scripts/replay-lean.sh,'
        )
        .replace(
          /^SOURCE_SHA256SUMS lists (.*?)all scripts, and the checked project/u,
          'SOURCE_SHA256SUMS lists $1all scripts, the workflow, and the checked project'
        )
    ),
  };
}

/** Keep these instructions together. Saved drafts from before this change had neither line. */
export const publicationAuthorGuidance = [
  'In the submit tool’s JSON, escape every LaTeX backslash as `\\\\`. For example, write `\\\\qquad`, `\\\\frac{a}{b}` and `\\\\theta` so each command reaches the Markdown with one backslash. Check every .md document. If submit rejects a rule, correct it and resubmit the complete documents in this session.',
  'Begin PRIOR_ART.md with “## Comparison with the checked claim”. When the evidence identifies related partial work, make the first paragraph one short plain-text sentence naming the closest work and the cases it covered. Give the author and year when recorded. Explain how the checked claim differs in the next paragraph. Use no links or bibliography in the comparison. Put the supplied novelty headline with its sources and limitations verbatim in a separate final “## Search record” section.',
] as const;

/**
 * 0.1.14 (CH-55532): the outreach email quotes two sentences alone, and the README review rejects a quote that
 * needs the README around it. GitHub renders no `\(…\)` math. Drafts saved by 0.1.12–0.1.13 had neither line.
 */
export const publicationStandaloneGuidance = [
  'The bold opening sentence of README.md and the first sentence of PRIOR_ART.md are also quoted alone in the outreach email, so each must make sense without the rest of the README. Name every object the sentence mentions, with a short inline formula where needed (for example “the commutator $[x,y]$ in $M_n$”, never “the specified commutator”), and include every material qualification. Longer definitions still belong in the next section. The PRIOR_ART sentence says what the closest work proves for the cases it covers, not only that it covers them.',
  'Write inline math between single dollar signs, such as $n \\ge 3$, in every .md document. GitHub renders neither \\( … \\) nor \\[ … \\], and submit refuses them.',
] as const;

/** #192 W8f: what the author is told of a formalization the participant supplied. */
export const suppliedFormalizationInstruction =
  'The checked Lean formalization was supplied by the participant: no ColdHarvest model wrote or proved it, and the evidence records no formalizer. Say so in PROVENANCE.md and VERIFICATION_REPORT.md, credit no model for the formalization, and name the recorded reviewer of its statement with its verdict on the original question, given in suppliedFormalization.';

export function publicationDraftingTemplate(refutation = false, standingRecord = false, supplied = false) {
  return {
    instructions: [
      'Author the publication documents for the supplied checked claim and suggest a descriptive hyphenated repository slug.',

      'Suggest a GitHub slug of up to 100 letters, digits, periods, underscores or hyphens. Avoid a .git suffix, "." and "..".',
      'Write CITATION.cff as a minimal JSON object (valid YAML 1.2). Its only keys are cff-version ("1.2.0"), title, message, authors, and optional license ("Apache-2.0"). Each author has family-names and optionally given-names, with no other keys. The client uses the rendered README heading as the final citation title. List each author once. The first author must read exactly as the supplied account name. Omit all other CFF metadata, including extra fields from the templates.',
      'Include the supplied copyright line as a standalone Markdown paragraph in README.md. Escape Markdown punctuation so the rendered line matches the supplied text exactly.',
      'Use the template layout. Ground claims, provider/model attribution, dates, and prior-art limits in the supplied evidence.',
      'Use the supplied checked Lean source text for the checked proof and the recorded research summaries as context. Some files are listed by hash only. State any relevant omissions without inventing details from them.',
      'Write PROOF.md, PROVENANCE.md, PRIOR_ART.md, VERIFICATION_REPORT.md for human review.',
      'The client writes the Apache-2.0 LICENSE. Return a placeholder in LICENSE and NOTICE as text for third-party material or null when absent.',
      'Return placeholders for REPRODUCE.md, scripts/install-lean.sh, scripts/fetch-deps.sh, scripts/check-package.py, verify.sh and scripts/audit.py. The client generates them for the checked replay. Describe the archived compiled digest as evidence from the original verification build.',
      'The client supplies the final checked Lean project and its passing-check evidence. The publication verification inventory identifies the original check manifest. Cite only the files in this package when describing its contents. The client generates .gitattributes and the SHA-256 manifest.',
      'Use plain Markdown in every .md document, without raw HTML. Close display math on its own line. Link only to packaged paths or recorded HTTP(S) citations. Use the HTTPS citation URL for DOI links.',
      'The client writes scripts/replay-lean.sh, scripts/tree-digest.py and scripts/export-root.lean. A successful private replay adds evidence/proof-export.json. PACKAGE_SHA256SUMS lists every packaged file including SOURCE_SHA256SUMS and evidence, except itself.',
      publicationSourceManifest +
        ' lists SHA-256 and paths relative to the repository root for .gitattributes, all scripts, and the checked project outside evidence/. It excludes prose, LICENSE, CITATION.cff, NOTICE, evidence/, and both manifests.',
      ...publicationAuthorGuidance,
      ...publicationStandaloneGuidance,
      ...publicationReadmeInstructions,
      ...(standingRecord
        ? [
            'Cite the pinned incumbent edition, locator and holders. Describe the exact value or bound, strict comparison, and frozen metric and scope given in the checked evidence. A partial result supports only its recorded scope. Discuss equivalent or stronger prior results and the search limits separately from verification.',
          ]
        : []),
      ...(refutation
        ? [
            'Identify the exact published assertion and cite its edition and locator. Describe the checked Lean disproof or witness and its hypotheses. State which cases were checked and what the disproof establishes. Treat an incomplete or narrower argument as partial.',
          ]
        : []),
      ...(supplied ? [suppliedFormalizationInstruction] : []),
    ],
  };
}

export async function publicationModelRequest(
  route: PublicationRoute,
  evidence: ModelEvidence,
  author: string,
  year: number,
  exclusions: PublicationExclusions,
  signal?: AbortSignal
) {
  const { statement, declarations, usesNativeDecide, leanVersion, mathlibRevision, leanRevision, mathlibRelease } =
    evidence.proof;
  const { claim, novelty, noveltyDate } = evidence;
  // The package retains the complete checked source; a file-sized fallback is
  // subject to the same per-file limit as the author's other source excerpts.
  const omitted =
    'Statement omitted from the author input because of its size. The client inserts the complete checked source into the README.';
  const selectStatement = (...values: (string | undefined)[]) =>
    values.find((text) => text && Buffer.byteLength(text) <= publicationExcerptBytes) ?? omitted;
  const authorStatement = selectStatement(
    evidence.proof.readableStatement,
    evidence.proof.restatementSignatureNameChecked ? evidence.proof.restatementSignature : undefined,
    statement
  );
  const context = {
    author,
    title: evidence.title,
    target: evidence.target,
    resultFacts: evidence.resultFacts,
    citationUrls: evidence.citationUrls ?? [],
    // Only bibliographic facts belong in the author request; private contact details stay in outreach.
    originalQuestion: {
      sources: evidence.originalSources ?? [],
      url: evidence.originalQuestion.url,
      location: evidence.originalQuestion.location,
      ...(evidence.originalQuestion.assumptions !== undefined && {
        assumptions: evidence.originalQuestion.assumptions,
      }),
      ...(evidence.originalQuestion.assertion ? { assertion: evidence.originalQuestion.assertion } : {}),
      ...(evidence.originalQuestion.record ? { record: evidence.originalQuestion.record } : {}),
    },
    verifiedAt: evidence.verifiedAt,
    copyright: publicationAttribution(author, year).copyright,
    claim: {
      kind: claim.kind,
      statement: claim.statement === statement ? authorStatement : claim.statement,
      refutedStatement: 'refutedStatement' in claim ? claim.refutedStatement : null,
      reviewedRefutation: 'reviewedClaim' in claim ? claim.reviewedClaim : null,
      outcome: claim.outcome ?? null,
      coverage: claim.scope.kind,
      coveredScope: claim.scope.covered ?? null,
      formalScope: claim.scope.formalDisclosure ?? [],
      assumptions: claim.scope.assumptions ?? [],
      remainingScope: claim.scope.kind === 'partial' ? claim.scope.remaining : null,
    },
    proof: {
      statement: authorStatement,
      declarations: [...declarations],
      usesNativeDecide,
      leanVersion,
      mathlibRevision,
      leanRevision,
      mathlibRelease,
    },
    novelty: {
      verdict: novelty.verdict,
      checkedAt: novelty.checkedAt,
      date: noveltyDate,
      relatedWork: novelty.verdict === 'prior_partial' ? novelty.relatedWork : null,
      distinction: novelty.verdict === 'prior_partial' ? novelty.distinction : null,
      // go-v2.29 (N1): the publish prompt states a supplied headline exactly, with its sources and gaps.
      ...(novelty.headline !== undefined && { headline: novelty.headline }),
    },
    checked: inventory(evidence.checked),
    embedsThirdPartyMaterial: evidence.embedsThirdPartyMaterial,
    publicEvidence: [...evidence.publicEvidence],
    sourceEvidence: evidence.sourceEvidence ?? null,
    ...(evidence.suppliedFormalization && { suppliedFormalization: evidence.suppliedFormalization }),
  };
  const recoveryInputs: { statement: string; replaceClaimStatement: boolean }[] = [];
  if (evidence.historicalAuthorEvidence) {
    const { readableStatement, maskedStartReadableStatement } = evidence.historicalAuthorEvidence;
    const historicalStatement = selectStatement(readableStatement, statement);
    if (historicalStatement !== authorStatement)
      recoveryInputs.push({ statement: historicalStatement, replaceClaimStatement: claim.statement === statement });
    if (maskedStartReadableStatement !== undefined) {
      // The earlier selection order, with the earlier excerpt in place of the current one.
      const earlier = selectStatement(
        maskedStartReadableStatement,
        evidence.proof.restatementSignatureNameChecked ? evidence.proof.restatementSignature : undefined,
        statement
      );
      if (earlier !== authorStatement && !recoveryInputs.some((input) => input.statement === earlier))
        recoveryInputs.push({ statement: earlier, replaceClaimStatement: claim.statement === statement });
    }
  }
  const scanner = publicationScanner(exclusions);
  for (const { path, sha256 } of context.checked) {
    scanPublicationPath(path);
    scanner.checkDigest(sha256.toLowerCase());
  }
  await inspectPublicationModelInput(context, scanner, signal);
  return {
    route,
    maxSpendMicrousd: publicationCapMicrousd,
    ...publicationDraftingTemplate(
      evidence.originalQuestion.assertion !== undefined,
      evidence.originalQuestion.record !== undefined,
      !!evidence.suppliedFormalization
    ),
    outputSchema: projectGrammar(z.toJSONSchema(authoredOutput, { target: 'draft-7' }), route.provider, route.mode),
    context,
    ...(recoveryInputs.length && { recoveryInputs }),
  };
}

export type PublicationModelRequest = Awaited<ReturnType<typeof publicationModelRequest>>;

/** Only the historical display and source-excerpt selection may differ. All
 * other request fields come from the current exact selected evidence. */
export function publicationRecoveryContexts(request: PublicationModelRequest): PublicationModelRequest['context'][] {
  const { context } = request;
  return (request.recoveryInputs ?? []).map((input) => ({
    ...context,
    proof: { ...context.proof, statement: input.statement },
    claim: { ...context.claim, statement: input.replaceClaimStatement ? input.statement : context.claim.statement },
  }));
}

interface PublicationCharge<T> {
  output: T;
  spendMicrousd: number | null;
  acceptedSubmission?: boolean;
  observedEstimateMicrousd?: number;
  authorSessionMayBeRunning?: boolean;
}

export interface PublicationRequestMeter {
  /** Reserve integer API-equivalent microdollars before dispatch. API adapters supply an enforced request
   * ceiling. One native session reserves the whole allowance and supplies its observed usage at settlement. */
  request<T>(ceilingMicrousd: number, dispatch: () => Promise<PublicationCharge<T>>): Promise<T>;
}

export type PublicationAuthor = (
  request: PublicationModelRequest,
  meter: PublicationRequestMeter,
  signal: AbortSignal
) => Promise<unknown>;

export const publicationAmount = (microusd: number) => '$' + (microusd / 1e6).toFixed(6);

export function publicationCostNote(spend: number | null, mode = 'subscription') {
  // #179 W8l: only an API key's failure says what it used; a subscription's stays in the record.
  if (!basisPays(spendBasis([mode]))) return '';
  return spend === null
    ? ' Authoring spend is unmeasured.'
    : ' Estimated authoring spend: ' + publicationAmount(spend) + ' ' + spendBasis([mode]) + '.';
}

/** #92 B6: a request whose usage was measured but that failed afterwards (its receipt could not be saved). */
/** #143: the provider refused the request (credit, credentials, model access or rate limit). The message is
 * the plain provider message; spend is known when the saved stream proves it. */
export class PublicationProviderError extends Error {
  readonly spendMicrousd: number | null;
  readonly next: string;
  constructor(message: string, spendMicrousd: number | null, next: string) {
    super(message);
    this.name = 'PublicationProviderError';
    this.spendMicrousd = spendMicrousd;
    this.next = next;
  }
}

export class PublicationMeasuredError extends Error {
  readonly spendMicrousd: number;
  constructor(message: string, spendMicrousd: number) {
    super(message);
    this.name = 'PublicationMeasuredError';
    this.spendMicrousd = spendMicrousd;
  }
}

/**
 * #92 B6: a known publication failure, which ends on a card: what happened (the message), what was spent, what
 * was kept and what to do next.
 */
export class PublicationStopError extends Error {
  readonly spent: string;
  readonly kept: string;
  readonly next: string;
  constructor(message: string, spent: string, kept: string, next: string) {
    super(message);
    this.name = 'PublicationStopError';
    this.spent = spent;
    this.kept = kept;
    this.next = next;
  }
}

export async function authorPublication(
  request: PublicationModelRequest,
  author: PublicationAuthor,
  signal: AbortSignal,
  checkClaim?: (claim: string) => void
) {
  const basis = spendBasis([request.route.mode]);
  let spend = 0;
  let calls = 0;
  let active: Promise<void> | undefined;
  let closed = false;
  let failed = false;
  /** Usage a failed request reported but that was not settled (it exceeded its admission). */
  let overrun = 0;
  /** A request that may have reached its provider failed before its usage was known. */
  let unmeasured = false;
  /** Whether any request reached its provider: a failure before then repeats for the same attempt and route. */
  let dispatched = false;
  let authorSessionMayBeRunning = false;
  async function runRequest<T>(ceiling: number, dispatch: () => Promise<PublicationCharge<T>>): Promise<T> {
    if (closed || active || failed || unmeasured || authorSessionMayBeRunning) {
      failed = true;
      throw new Error('Publication requires one settled provider request at a time.');
    }
    signal.throwIfAborted();
    if (!Number.isSafeInteger(ceiling) || ceiling <= 0 || ceiling > publicationCapMicrousd - spend) {
      failed = true;
      throw new Error(
        basisPays(basis)
          ? 'Publication reached its $15.00 stop on your API key.'
          : 'Publication cannot admit this request within its bound.'
      );
    }
    calls++;
    let settle!: () => void;
    active = new Promise<void>((resolve) => {
      settle = resolve;
    });
    // #92 B6: whatever a request that reached dispatch did not settle is reported, never as nothing.
    let measured: number | null = null;
    dispatched = true;
    try {
      const {
        output,
        spendMicrousd,
        acceptedSubmission,
        observedEstimateMicrousd = 0,
        authorSessionMayBeRunning: pending,
      } = await dispatch();
      authorSessionMayBeRunning ||= pending === true;
      if (spendMicrousd === null && acceptedSubmission) {
        unmeasured = true;
        if (
          !Number.isSafeInteger(observedEstimateMicrousd) ||
          observedEstimateMicrousd < 0 ||
          observedEstimateMicrousd > ceiling
        )
          throw new Error('The observed authoring estimate exceeded the admitted publication allowance.');
        spend += observedEstimateMicrousd;
        return output;
      }
      if (typeof spendMicrousd !== 'number' || !Number.isSafeInteger(spendMicrousd) || spendMicrousd < 0)
        throw new Error('Publication usage could not be measured after authoring.');
      measured = spendMicrousd;
      if (spendMicrousd > ceiling) {
        throw new Error(
          basisPays(basis)
            ? 'Publication authoring used an estimated ' +
                publicationAmount(spendMicrousd) +
                ' ' +
                basis +
                ', exceeding the admitted ' +
                publicationAmount(ceiling) +
                '.'
            : 'Publication authoring used more than its request admitted.'
        );
      }
      spend += spendMicrousd;
      return output;
    } catch (error) {
      failed = true;
      if (measured === null && error instanceof PublicationMeasuredError) measured = error.spendMicrousd;
      if (measured === null && error instanceof PublicationProviderError) measured = error.spendMicrousd;
      if (measured === null) unmeasured = true;
      else overrun += measured;
      throw error;
    } finally {
      active = undefined;
      settle();
    }
  }
  const meter: PublicationRequestMeter = {
    request(ceiling, dispatch) {
      const request = runRequest(ceiling, dispatch);
      // An adapter can exit before awaiting its last call. Observe its rejection while preserving it for callers.
      void request.catch(() => {});
      return request;
    },
  };
  let output: unknown;
  try {
    try {
      output = await author(request, meter, signal);
    } finally {
      closed = true;
      if (active) {
        failed = true;
        await active;
      }
    }
    signal.throwIfAborted();
    if (!calls || failed) throw new Error('Publication requires settled, admitted model usage.');
    const result = publicationDocumentsForAuthor(
      output,
      request.context,
      unmeasured ? null : spend,
      request.route.mode
    );
    checkClaim?.(result.manuscript.claim);
    return { ...result, observedEstimateMicrousd: spend, authorSessionMayBeRunning };
  } catch (error) {
    // Only this module's own failures are known stops; typed errors keep their own handling.
    if (
      signal.aborted ||
      !(error instanceof Error) ||
      (error.constructor !== Error &&
        !(error instanceof PublicationMeasuredError) &&
        !(error instanceof PublicationProviderError) &&
        !(error instanceof PublicationReadmeRuleError))
    )
      throw error;
    // Nothing reaches GitHub before the documents are written and checked.
    const used = spend + overrun;
    throw new PublicationStopError(
      error.message,
      used
        ? publicationAmount(used) + ' ' + basis + (unmeasured ? ', with unmeasured usage' : '')
        : unmeasured
          ? 'unmeasured'
          : 'nothing',
      'No repository was created and nothing was pushed.',
      error instanceof PublicationProviderError
        ? error.next
        : error instanceof PublicationReadmeRuleError
          ? 'Run publish again to write new documents. Each try is a new paid draft; another author model may meet the rule.'
          : dispatched
            ? 'Run publish again. If it fails the same way, run check for the publication provider.'
            : 'Nothing was sent to the provider. The same attempt and route stop here again until what the message names changes.'
    );
  }
}

export function publicationDocumentsForAuthor(
  output: unknown,
  attribution: ReturnType<typeof publicationAttribution>,
  spend: number | null,
  mode = 'subscription'
) {
  const cost = publicationCostNote(spend, mode);
  const parsed = authoredOutput.safeParse(output);
  if (!parsed.success)
    throw new Error('The publish model did not supply valid publication documents and a repository name.' + cost);
  const {
    slug,
    documents: { NOTICE, ...documents },
  } = parsed.data;
  let manuscript: ReturnType<typeof publicationManuscript>;
  try {
    manuscript = publicationManuscript(documents, attribution);
  } catch (error) {
    if (!(error instanceof PublicationDraftRule)) throw error;
    if (error.rule === 'publish_copyright' || error.document === 'CITATION.cff') throw new Error(error.message + cost);
    if (error.rule === 'publish_latex_escape') throw new PublicationReadmeRuleError('latex-backslash', error.message);
    if (error.rule === 'publish_math_delimiter') throw new PublicationReadmeRuleError('math-delimiter', error.message);
    throw new PublicationReadmeRuleError(error.message);
  }
  return {
    manuscript,
    slug: publicationSlugError(slug) ? '' : slug.trim(),
    documents: NOTICE === null ? documents : { ...documents, NOTICE },
    spendUsd: spend === null ? null : spend / 1_000_000,
  };
}
