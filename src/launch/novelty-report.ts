import { proofConflictWarning, sameOrStrongerProof, type LocalNoveltyNote } from './novelty-repair.ts';
import {
  noveltyHeadlineLines,
  noveltyHeadlineText,
  type NoveltyCheck,
  type PostSolveNoveltyOutput,
} from '@coldharvest/contracts/go-v2';
import { sanitizeTerminalText } from '../text.ts';
import {
  isOriginalNoveltySource,
  noveltyDeliverySourceKeys,
  noveltyAccessKey,
  participantPaperLimit,
} from './novelty-source.ts';
import {
  checkNoveltyHeadline,
  checksRecordImprovement,
  noveltyBlocksPublication,
  noveltyHeadlineTitle,
} from './novelty-index.ts';
import { providerName } from '../ui/names.ts';
import { isNotSearched } from './novelty-scholarly.ts';
import { wrongCopies } from './supplied-history.ts';
import { rangesNamed } from './supplied-paper.ts';
import { continuationStep } from './go-output.ts';
import type { Card, CardRow, NextAction } from '../ui/card.ts';

const short = (text: string) => sanitizeTerminalText(text, { maxLength: 140 });
function evidenceExcerpt(text: string) {
  const excerpt = short(text);
  const end = excerpt.lastIndexOf('. ');
  return excerpt.endsWith('…') && end >= 50 ? excerpt.slice(0, end + 1) : excerpt;
}
const words = (text: string) => text.replaceAll('_', ' ');
type Citation = PostSolveNoveltyOutput['sources'][number];
function recordedSourceKind(source: Citation) {
  return ['proof', 'partial_result'].includes(source.evidenceKind)
    ? '; provider reported ' + words(source.relation) + ' ' + words(source.evidenceKind)
    : '';
}
const providerSizeNote = /size limit|too large to download|download (?:limit|quota)/i;
const lookupTransferLimit = /(?:response|Lean source) exceeded the lookup size limit/i;
const inspectionLimit = /Lean files exceeded the per-file size limit|expanded Lean archive exceeded the size limit/i;
const rateLimit = /rate[- ]limit|HTTP 429/i;

/** 0.1.35: the services that answered none of a check's requests. */
const notSearched = (check: NoveltyCheck) => [
  ...new Set(check.input.lookups.filter(isNotSearched).map(({ service }) => service)),
];

export function noveltyLeanTarget(input: NoveltyCheck['input']) {
  if (!input.problem.standingRecord) return 'the original target';
  return checksRecordImprovement(input) ? 'the claimed improvement' : 'the selected partial result';
}

/**
 * The owner's decision (2026-12-13): one usable report that found nothing answers as nothing found, as the website
 * reads it, though the stored whole-check verdict still needs two. What the terminal and the local report say then:
 * who searched. A publication's search limits keep the limit (`singleProviderSearchLimit`).
 */
export function singleProviderSearchedBy(check: NoveltyCheck) {
  if (!singleProviderSearchLimit(check)) return null;
  const searched = check.providers.find(({ delivery }) => delivery.output)!;
  return 'Searched by ' + providerName(searched.delivery.provider) + ' only.';
}

/** A new publication's search limit when one provider's usable report found nothing: how much was searched. */
export function singleProviderSearchLimit(check: NoveltyCheck) {
  const searched = check.providers.filter(({ delivery }) => delivery.output);
  return check.verdict === 'inconclusive' &&
    searched.length === 1 &&
    searched[0]!.delivery.output!.verdict === 'no_prior_found'
    ? `Only ${providerName(searched[0]!.delivery.provider)} searched for earlier ${
        check.input.problem.standingRecord
          ? checksRecordImprovement(check.input)
            ? 'equivalent or stronger records'
            : 'matching partial results'
          : check.input.problem.refutation
            ? 'matching disproofs'
            : 'proofs'
      }, and it found none. No second provider has checked.`
    : null;
}

// Keep the recorded verdict and provenance. A matching Lean declaration is a lead
// until its proof and correspondence to the target have been checked.
/**
 * The evidence a check's reports name, chosen by the client's fixed rules: the closest cited work (a same-result or
 * stronger proof, else a partial or related result, else context from the original source) and the formal leads
 * worth naming, each said in fixed words. Shared by the result card and the full report.
 */
export function noveltyEvidence(check: NoveltyCheck) {
  const reports = check.providers.flatMap(({ delivery }) => (delivery.output ? [delivery.output] : []));
  const allSources = reports.flatMap((report) => report.sources);
  const accessOrder = { full_text: 0, abstract: 1, snippet: 2, blocked: 3, unavailable: 4 };
  const strongestAccess = (a: (typeof allSources)[number], b: (typeof allSources)[number]) =>
    accessOrder[a.access] - accessOrder[b.access];
  const cited = allSources.filter((s) => s.access !== 'blocked' && s.access !== 'unavailable').sort(strongestAccess);
  const originals = noveltyDeliverySourceKeys(check.input.problem);
  const original = (url: string | null) => isOriginalNoveltySource(url, originals);
  const evidence = (url: string) => !original(url);
  const earlier = cited.filter(({ url }) => evidence(url));
  const targetSource = allSources.filter(({ url }) => original(url)).sort(strongestAccess)[0];
  const prior = earlier.find(
    (s) => (s.relation === 'same_result' || s.relation === 'stronger') && s.evidenceKind === 'proof'
  );
  // An inconclusive report can still establish a special case. Evidence and the
  // combined verdict answer different questions when there is a material coverage gap.
  const partial = earlier.find(
    (s) =>
      s.evidenceKind === 'partial_result' ||
      (s.evidenceKind === 'proof' && (s.relation === 'weaker' || s.relation === 'related'))
  );
  const partialLean = reports
    .flatMap((report) => report.lean)
    .find((lead) => evidence(lead.url) && lead.kind === 'partial_proof' && lead.matchesTarget !== 'unclear');
  const context = targetSource && !['blocked', 'unavailable'].includes(targetSource.access) ? undefined : earlier[0];
  const source = prior ?? partial ?? (partialLean ? undefined : context);
  const compared = noveltyLeanTarget(check.input);
  // A matching lead still needs independent verification.
  const leads = [...check.input.lean, ...reports.flatMap((report) => report.lean)].filter(
    (lead) =>
      (evidence(lead.url) || lead.kind === 'statement') &&
      (lead.matchesTarget === 'exact' || lead.matchesTarget === 'stronger')
  );
  // A reported partial result explains the stored verdict. A direct exact proof
  // candidate can coexist with it until independent verification settles its match.
  const bestLead =
    leads.find((lead) => lead.kind === 'proof') ?? leads.find((lead) => lead.kind === 'partial_proof') ?? leads[0];
  const supportingLead = partial ? undefined : partialLean;
  // A server-settled inconclusive report can preserve a related proof that
  // needs verification. A generic related hit from a direct search has no such weight.
  const reportedProof = reports
    .filter((report) => report.verdict === 'inconclusive')
    .flatMap((report) => report.lean)
    .find(
      (lead) =>
        evidence(lead.url) &&
        lead.kind === 'proof' &&
        (lead.matchesTarget === 'weaker' || lead.matchesTarget === 'related')
    );
  const sourceLead = [...check.input.lean, ...reports.flatMap((report) => report.lean)].find(
    (lead) => original(lead.url) && lead.kind !== 'statement'
  );
  const ranked = [
    bestLead?.kind === 'proof' ? bestLead : undefined,
    reportedProof,
    supportingLead,
    bestLead,
    sourceLead,
  ];
  const shown = new Map<string, NonNullable<typeof bestLead>>();
  for (const lead of ranked) {
    if (lead) shown.set(JSON.stringify([lead.url, lead.file, lead.declaration, lead.kind, lead.matchesTarget]), lead);
  }
  const leadLines = [...shown.values()].map((lead) =>
    lead === sourceLead
      ? 'Target source · Lean ' + words(lead.kind) + ' lead · ' + short(lead.declaration ?? lead.file ?? lead.url)
      : 'Lean ' +
        words(lead.kind) +
        ' candidate for ' +
        {
          exact: compared,
          stronger: 'a claim stronger than ' + compared,
          weaker: 'a claim weaker than ' + compared,
          related: 'a claim related to ' + compared,
          unclear: 'an unclear match',
        }[lead.matchesTarget] +
        ' · ' +
        short(lead.declaration ?? lead.file ?? lead.url) +
        '. Match unverified.'
  );

  return { reports, cited, original, source, targetSource, partialLean, leadLines };
}

/**
 * N2b (go-v2.29): what `novelty` prints: the contract's headline lines (`noveltyHeadlineLines`), in the owner's words,
 * then each provider's finding assessments. Never a verdict label.
 */
/**
 * #156 N2b-1: a headline line can carry a whole citation: a contract-valid one reaches about 8,600 characters (30
 * authors of 200, a 500-character title, a 2,048-character URL). It is never cut where a line of other text would be: a cut URL cannot be followed.
 */
export const headlineLineMaxLength = 16_384;
export function noveltyReportLines(check: NoveltyCheck): string[] {
  const headline = checkNoveltyHeadline(check);
  const [title, ...rest] = noveltyHeadlineLines(headline);
  const paperLimit = participantPaperLimit(check);
  const singleProvider = singleProviderSearchedBy(check);
  return [
    ...[noveltyTitle(check, title!), ...rest].map((line) =>
      line ? sanitizeTerminalText(line, { maxLength: headlineLineMaxLength }) : line
    ),
    ...(paperLimit ? [paperLimit] : []),
    ...(singleProvider ? [singleProvider] : []),
    ...findingSummaries(check),
  ];
}

/**
 * The client's reading of the evidence, for the full report under the headline: the closest cited work, the target
 * source, Lean leads and the search limits, in fixed words. It never changes the headline.
 */
export function noveltyDetailLines(check: NoveltyCheck): string[] {
  const { reports, cited, original, source, targetSource, partialLean, leadLines } = noveltyEvidence(check);
  const lines: string[] = [];
  if (source)
    lines.push(
      short(source.title) +
        ' (' +
        words(source.access) +
        ', ' +
        words(source.relation) +
        ' ' +
        words(source.evidenceKind) +
        ') · ' +
        evidenceExcerpt(source.evidence)
    );
  const targetLine = targetSource
    ? 'Target source · ' +
      short(targetSource.title) +
      ' (' +
      words(targetSource.access) +
      recordedSourceKind(targetSource) +
      ') · ' +
      evidenceExcerpt(targetSource.evidence)
    : null;
  if (targetLine && !partialLean) lines.push(targetLine);
  lines.push(...leadLines);
  if (targetLine && partialLean) lines.push(targetLine);

  const limits = new Set<string>();
  const gaps = reports.flatMap((report) => report.coverage);
  for (const { delivery } of check.providers) {
    if (delivery.failure?.startsWith(proofConflictWarning))
      limits.add(providerName(delivery.provider) + ' cited a proof that needs review.');
    else if (!delivery.output)
      limits.add(
        providerName(delivery.provider) +
          ' returned no usable report' +
          (delivery.failure ? ' (' + short(delivery.failure) + ').' : '.')
      );
  }
  const singleProvider = singleProviderSearchedBy(check);
  if (singleProvider) limits.add(singleProvider);
  const paperLimit = participantPaperLimit(check);
  if (paperLimit) limits.add(paperLimit);
  const primaryGaps = gaps.filter((gap) => original(gap.url));
  const limitedProviders = check.providers.flatMap(({ delivery }) => {
    const report = delivery.output;
    const limited =
      report &&
      (report.sources.some((s) => original(s.url) && (s.access === 'blocked' || s.access === 'unavailable')) ||
        report.coverage.some((gap) => original(gap.url) && (gap.kind === 'paywall' || gap.kind === 'unavailable')));
    return limited ? [providerName(delivery.provider)] : [];
  });
  const excerpts =
    cited.some((s) => original(s.url) && (s.access === 'snippet' || s.access === 'abstract')) ||
    primaryGaps.some((gap) => gap.kind === 'snippet_only' || gap.kind === 'abstract_only');
  const access = [];
  if (excerpts) access.push('Some evidence from the original source came through snippets or abstracts.');
  if (limitedProviders.length)
    access.push(limitedProviders.join(' and ') + ' reported limited access to original material.');
  if (access.length) limits.add(access.join(' '));
  const missed = notSearched(check);
  if (missed.length) limits.add('Not searched: ' + missed.join(', ') + '. No search there was answered.');
  const direct = check.input.lookups.filter((lookup) => lookup.limitation && !isNotSearched(lookup));
  if (direct.some((lookup) => lookup.service === 'arXiv' && /HTTP 403/.test(lookup.limitation!)))
    limits.add('arXiv refused a direct search (HTTP 403). Its search coverage is incomplete.');
  // The local lookup producers have known failure messages. Provider explanations
  // are prose: quote their account instead of guessing what kind of limit applied.
  if (direct.some((lookup) => /direct lookup time limit elapsed|lookup timed out/i.test(lookup.limitation!)))
    limits.add('Some direct searches timed out before they finished.');
  // Surface specific source obstacles before broad unfinished searches. Keep the
  // remaining material gaps discoverable even when their narratives are condensed.
  const material = gaps.filter((gap) => gap.material);
  const specificity = (gap: (typeof gaps)[number]) =>
    Number(gap.url !== null) + Number(gap.kind !== 'incomplete_search');
  const distinct = new Map<string, (typeof gaps)[number]>();
  for (const gap of material.sort((a, b) => specificity(b) - specificity(a)))
    distinct.set(JSON.stringify([gap.url, gap.kind, gap.detail]), gap);
  for (const gap of [...distinct.values()].slice(0, 2)) {
    const origin = gap.url ? new URL(gap.url) : null;
    const source = origin ? ' (' + short(origin.hostname + origin.pathname) + ')' : '';
    limits.add(evidenceExcerpt(gap.detail) + source);
  }
  if (distinct.size > 2) limits.add('See the full report for all ' + distinct.size + ' material search limits.');
  if (check.verdict === 'inconclusive')
    for (const { delivery } of check.providers) {
      const report = delivery.output;
      if (report?.verdict === 'inconclusive' && !report.coverage.some((gap) => gap.material)) {
        if (report.sources.some(({ url }) => original(url)) || report.lean.some(({ url }) => original(url)))
          limits.add('The target source is listed as context, not as earlier work.');
        limits.add(providerName(delivery.provider) + ' reported: ' + evidenceExcerpt(report.summary));
      }
    }
  const visibleLimit = Math.max(3, limits.size);
  const sizeNote = gaps.find((gap) => providerSizeNote.test(gap.detail));
  if (sizeNote) limits.add(evidenceExcerpt(sizeNote.detail));
  if (
    direct.some((lookup) => lookupTransferLimit.test(lookup.limitation!)) &&
    !(sizeNote && /exceeded the lookup size limit/i.test(sizeNote.detail))
  )
    limits.add('A direct lookup response exceeded its size limit.');
  const limitedServices = new Set(
    direct.filter((lookup) => rateLimit.test(lookup.limitation!)).map((lookup) => lookup.service)
  );
  for (const service of limitedServices) limits.add(service + ' searches were rate-limited.');
  if (!limitedServices.size) {
    const reported = gaps.find((gap) => rateLimit.test(gap.detail));
    if (reported) limits.add(evidenceExcerpt(reported.detail));
  }
  if (
    direct.some(
      (lookup) =>
        (lookup.service === 'Mathlib' || lookup.service === 'formal-conjectures') &&
        inspectionLimit.test(lookup.limitation!)
    )
  )
    limits.add('Size limits prevented complete inspection of a downloaded Lean archive.');
  if (!limits.size && gaps.length) limits.add(evidenceExcerpt(gaps[0]!.detail));
  if (!limits.size && direct.length) limits.add('Direct lookups had coverage limits.');
  if (limits.size)
    lines.push(
      'Search limits · ' +
        [...limits].slice(0, visibleLimit).join(' ') +
        (limits.size > visibleLimit ? ' Further limits are in the report.' : '')
    );
  return lines;
}

/**
 * #92 B4: the search's gaps as counts from the reports' structured fields, never their prose. A coverage gap that
 * names no source (a remark about the supplied claim, for example) is not a gap in the search for earlier work,
 * unless it says the search itself was left incomplete.
 */
export function noveltyGapCounts(check: NoveltyCheck): string[] {
  const { reports, cited } = noveltyEvidence(check);
  const sources = reports.flatMap((report) => report.sources);
  const gaps = reports.flatMap((report) => report.coverage);
  const counted = (count: number, one: string, many = one) => (count ? [`${count} ${count === 1 ? one : many}`] : []);
  // A source some provider read in full is not a gap, whatever another provider could reach of it.
  // #123: a floating arXiv link is the work and a pinned revision is its own edition.
  const editionKey = noveltyAccessKey;
  const read = new Set(sources.filter((s) => s.access === 'full_text').map((s) => editionKey(s.url)));
  const partial = new Set([
    ...cited.filter((s) => s.access === 'abstract' || s.access === 'snippet').map((s) => editionKey(s.url)),
    ...gaps
      .filter((g) => g.url && (g.kind === 'abstract_only' || g.kind === 'snippet_only'))
      .map((g) => editionKey(g.url!)),
  ]);
  const unreachable = new Set(
    [
      ...sources.filter((s) => s.access === 'blocked' || s.access === 'unavailable').map((s) => editionKey(s.url)),
      ...gaps.filter((g) => g.url && (g.kind === 'paywall' || g.kind === 'unavailable')).map((g) => editionKey(g.url!)),
    ].filter((key) => !partial.has(key) && !read.has(key))
  );
  for (const key of read) partial.delete(key);
  return [
    ...counted(
      partial.size,
      'source read only as an abstract or snippet',
      'sources read only as abstracts or snippets'
    ),
    ...counted(unreachable.size, 'source unreachable', 'sources unreachable'),
    ...counted(
      gaps.filter((g) => g.kind === 'incomplete_search').length,
      'search left incomplete',
      'searches left incomplete'
    ),
    ...counted(notSearched(check).length, 'service not searched', 'services not searched'),
    ...counted(
      check.input.lookups.filter((lookup) => lookup.limitation && !isNotSearched(lookup)).length,
      'direct lookup limited',
      'direct lookups limited'
    ),
    ...check.providers
      .filter(({ delivery }) => !delivery.output)
      .map(
        ({ delivery }) =>
          providerName(delivery.provider) +
          (delivery.failure?.startsWith(proofConflictWarning)
            ? ' cited a proof that needs review'
            : ' returned no usable report')
      ),
  ];
}

function findingSummaries(check: NoveltyCheck): string[] {
  const lines: string[] = [];
  for (const { delivery } of check.providers) {
    const findings = delivery.output?.findings;
    if (findings?.length) {
      const counts = new Map<string, number>();
      for (const finding of findings) counts.set(finding.status, (counts.get(finding.status) ?? 0) + 1);
      lines.push(
        providerName(delivery.provider) +
          ' finding assessments: ' +
          [...counts].map(([status, n]) => n + ' ' + words(status)).join(', ') +
          '.'
      );
    }
  }
  return lines;
}

/**
 * N2b: what a check settles. `found` is the contract's headline; `labelled` is a check publication still refuses (as the
 * server does: a prior_found label, or a cited proof that is only the target's own source); `unchecked` is one where no report
 * came back. Only `clear` leads on to verification.
 */
export function noveltyOutcome(check: NoveltyCheck): 'found' | 'labelled' | 'unchecked' | 'clear' {
  if (checkNoveltyHeadline(check).found) return 'found';
  if (noveltyBlocksPublication(check)) return 'labelled';
  return check.providers.some(({ delivery }) => delivery.output) ? 'clear' : 'unchecked';
}
/** Why a check that shows no record still cannot be published: a reviewer's label, or its stored target citation. */
const labelledRow = (check: NoveltyCheck) =>
  check.verdict === 'prior_found'
    ? 'A reviewer labelled this check as earlier work found, so it cannot be published. Read the report before verifying.'
    : "A report cites the target's own source as a proof of this result, so the service will not publish this check. Run the novelty check again.";

/**
 * #92 B4, N2b: the card a check ends on: the contract's headline as its title and its lines as rows (the sources, the
 * related work, what could not be checked), then the finding assessments, the cost and the report.
 */
/** The owner's CH-1 run: what the card says when nothing was found but no earlier work was read in full. */
export const snippetsOnlyHeadline =
  'No earlier record found (sources seen as search results or page summaries, not full texts).';
/** Nothing was found, and no earlier work was seen: no source but the target's own, or only ones that could not be read. */
export const unreadHeadline = 'No earlier record found (no earlier work was read in full).';

/**
 * The headline's first line as the client says it. The contract's "Couldn't find any record … on the internet" stands
 * when something was found, when earlier work was read in full, or when no report came back (its "Couldn't check"
 * lines say so). Otherwise: earlier work seen only as search results or page summaries (subscription searches record
 * fetch summaries as `snippet`), or none read at all. The target's own source is never earlier work.
 */
export function noveltyTitle(check: Pick<NoveltyCheck, 'input' | 'providers'>, contractText: string): string {
  if (checkNoveltyHeadline(check).found || check.providers.every(({ delivery }) => !delivery.output))
    return contractText;
  const originals = noveltyDeliverySourceKeys(check.input.problem);
  const earlier = check.providers.flatMap(({ delivery }) =>
    (delivery.output?.sources ?? []).filter((source) => !isOriginalNoveltySource(source.url, originals))
  );
  if (earlier.some((source) => source.access === 'full_text')) return contractText;
  return earlier.some((source) => source.access === 'snippet' || source.access === 'abstract')
    ? snippetsOnlyHeadline
    : unreadHeadline;
}

const matchWords = {
  named_paper: 'it is the paper',
  other_paper: 'it is another paper',
  unclear: 'could not tell whether it is the paper',
} as const;
/** go-v2.80: what the reports say of each copy supplied for the check: whose, under which addresses, what, and why. */
const suppliedVerdicts = (check: NoveltyCheck) =>
  check.providers.flatMap(({ delivery }) => {
    const said = new Map<string, { addresses: string[]; match: keyof typeof matchWords; note: string }>();
    for (const { url, match, note } of delivery.output?.suppliedPapers ?? []) {
      const same = said.get(match + ' ' + note);
      if (same) same.addresses.push(url);
      else said.set(match + ' ' + note, { addresses: [url], match, note });
    }
    return [...said.values()].map((verdict) => ({ provider: providerName(delivery.provider), ...verdict }));
  });
/**
 * `--update`: what each reviewer made of the person's copies, with its note (which pages to supply next, when a part it
 * was not given could matter). `settles`: whether this check can settle an unread paper (another participant's beside
 * the solver's own cannot); then a copy that a reviewer did not accept as the paper says who has to.
 */
export function suppliedPaperLines(check: NoveltyCheck, settles = true): string[] {
  const verdicts = suppliedVerdicts(check);
  const short = (address: string) => sanitizeTerminalText(address, { maxLength: 250 });
  const lines = verdicts.map(({ provider, addresses, match, note }) =>
    sanitizeTerminalText(`${addresses.map(short).join(' and ')} · ${provider}: ${matchWords[match]}. ${note}`, {
      maxLength: 2000,
    })
  );
  const objectors = [
    ...new Set(verdicts.flatMap(({ provider, match }) => (match === 'named_paper' ? [] : [provider]))),
  ];
  if (settles && objectors.length)
    lines.push(
      `${objectors.join(' and ')} did not accept a copy as the paper it was supplied for, so that paper stays listed as unread until ${objectors.join(' and ')} ${objectors.length === 1 ? 'does' : 'do'}. Include ${objectors.join(' and ')} in the next check.`
    );
  if (wrongCopies(check.providers.flatMap(({ delivery }) => delivery.output?.suppliedPapers ?? [])).size)
    lines.push('A copy that is another paper is not used again.');
  return lines;
}

export function noveltyCard(
  check: NoveltyCheck,
  extras: {
    readonly time: string | null;
    readonly report: string | null;
    readonly target?: string | null;
    /** HB31: another participant's run and its novelty label after this check, as the service decides it. */
    readonly run?: { readonly number: number; readonly label: string } | null;
    /** `--update`: the command that supplies a paper this check could not read, when one matters and it is not next. */
    readonly supply?: string | null;
    /** `--update`: whether this check can settle a paper listed as unread. */
    readonly settles?: boolean;
  }
): Card {
  const headline = checkNoveltyHeadline(check);
  const [contractTitle, ...lines] = noveltyHeadlineLines(headline);
  const full = noveltyTitle(check, contractTitle!);
  // go-v2.66 (Batch D3): an unread source that may settle the claim stands beside the headline, first of the rows.
  const unread = lines.filter((line) => line.startsWith(noveltyHeadlineText.unreadDecisive));
  const rows: CardRow[] = lines.filter((line) => line && !unread.includes(line));
  const outcome = noveltyOutcome(check);
  const limited = full === snippetsOnlyHeadline || full === unreadHeadline;
  const paperLimit = participantPaperLimit(check);
  const singleProvider = singleProviderSearchedBy(check);
  // Keep the durable report's exact headline. The terminal separates access limits from the verdict.
  const title =
    outcome === 'found'
      ? 'Earlier work found'
      : outcome === 'unchecked' ||
          (outcome === 'clear' && paperLimit) ||
          ((outcome === 'clear' || outcome === 'labelled') && unread.length)
        ? 'Search incomplete'
        : 'No earlier record found';
  if (paperLimit) rows.unshift({ label: 'Requested paper', value: paperLimit });
  // One usable report: nothing found is nothing found (the website's reading), and who searched is said plainly.
  if (singleProvider) rows.unshift(singleProvider);
  if (limited)
    rows.unshift({
      label: 'Coverage',
      value:
        full === snippetsOnlyHeadline
          ? 'Only search results, abstracts or summaries. No earlier work read in full.'
          : 'No earlier work read in full.',
    });
  rows.unshift(...unread);
  if (outcome === 'found') rows.push('This check blocks publication through ColdHarvest.');
  else if (outcome === 'clear') rows.push('The search cannot establish novelty.');
  if (outcome === 'labelled') rows.push(labelledRow(check));
  for (const value of findingSummaries(check)) rows.push({ label: 'Findings', value });
  if (extras.run)
    rows.push({ label: 'Run ' + extras.run.number, value: sanitizeTerminalText(extras.run.label, { maxLength: 120 }) });
  for (const value of suppliedPaperLines(check, extras.settles)) rows.push({ label: 'Your copy', value });
  if (extras.supply) rows.push(supplyRow(extras.supply));
  if (extras.time) rows.push({ label: 'Time', value: extras.time });
  if (extras.report) rows.push({ label: 'Report', value: extras.report, exact: true });
  const tone = outcome === 'clear' && !limited && !paperLimit && !unread.length ? 'info' : 'warning';
  const subject = extras.target ? 'Novelty · ' + extras.target : 'Novelty';
  return { compact: true, subject, tone, title, rows };
}

/** `--update`: said when a check could not read a paper that matters to it, or was given only a part of it. */
const supplyRow = (command: string) => ({
  label: 'Your copy',
  value: `If you have a paper this check could not read in full, run ${command}`,
});

/**
 * #92 B4: what to do next after a check: read the earlier work it found, else verify the result. #179 (owner
 * decision): publishing is for administrators and is suggested nowhere.
 */
export function noveltyNext(
  check: NoveltyCheck,
  command: string,
  selector: string,
  report: string | null,
  verifiable = true,
  target: string | null = null,
  /** `--update`: whether a paper that matters went unread and this session can supply it. */
  supply = false
): string | NextAction {
  const outcome = noveltyOutcome(check);
  if (outcome === 'found') return 'Read the earlier work in the report before trying this problem again.';
  if (outcome === 'labelled' && check.verdict === 'prior_found')
    return 'Review the earlier work flagged in ' + (report ?? 'the report');
  if (outcome !== 'clear' && supply)
    return {
      label: 'If you have a copy of a paper this check could not read in full',
      command: `${command} novelty ${selector} --update`,
    };
  if (outcome !== 'clear') return { label: 'Search again for earlier work', command: `${command} novelty ${selector}` };
  if (verifiable) return { label: 'Check the proof in Lean', command: `${command} verify ${selector}` };
  if (check.input.claim.outcome === 'partial' && target) return continuationStep(command, target);
  return (
    (findingSummaries(check).length ? 'Read the finding assessments in ' : 'Read the report in ') +
    (report ?? 'the run index')
  );
}

/** #92 B4: every check of an attempt, newest first, as the results folder's novelty.md: the reports' own words. */
export function noveltyMarkdown(
  checks: readonly NoveltyCheck[],
  notes: ReadonlyMap<string, LocalNoveltyNote> = new Map()
): string {
  const ordered = [...checks].sort((a, b) => b.checkedAt.localeCompare(a.checkedAt) || b.id.localeCompare(a.id));
  const out: string[] = ['# Novelty checks', ''];
  for (const check of ordered) {
    const originals = noveltyDeliverySourceKeys(check.input.problem);
    const citationKind = (source: Citation) =>
      isOriginalNoveltySource(source.url, originals)
        ? 'target source' + recordedSourceKind(source)
        : words(source.relation) + ' ' + words(source.evidenceKind);
    const headline = checkNoveltyHeadline(check);
    // The card's words: a check that read no earlier work in full says so here too.
    const [contractText, ...headlineRest] = noveltyHeadlineLines(headline);
    const said = noveltyTitle(check, contractText!);
    out.push(
      `## ${said === contractText ? noveltyHeadlineTitle(headline) : said} — ${check.checkedAt}`,
      '',
      `Check ${check.id}.`,
      '',
      said,
      ...headlineRest,
      '',
      ...findingSummaries(check).flatMap((line) => [line, ''])
    );
    for (const { delivery } of check.providers) {
      const note = notes.get(check.id + '/' + delivery.provider);
      if (note?.kind !== 'proof') continue;
      const proofs = note.sources.filter(
        (source) => !isOriginalNoveltySource(source.url, originals) && sameOrStrongerProof(source)
      );
      if (proofs.length) {
        out.push(proofConflictWarning, '');
        for (const source of proofs) out.push(`- [${source.title}](${source.url}) — ${source.evidence}`);
        out.push('');
      }
    }
    const gaps = noveltyGapCounts(check);
    const details = [...noveltyDetailLines(check), ...(gaps.length ? ['Search gaps · ' + gaps.join(' · ')] : [])];
    if (details.length) out.push('### Details', '', ...details.map((line) => `- ${line}`), '');
    out.push('### Direct lookups', '');
    for (const lookup of check.input.lookups)
      out.push(
        `- ${lookup.service}: ${JSON.stringify(lookup.query)} — ${lookup.hits} hit${lookup.hits === 1 ? '' : 's'}` +
          (lookup.limitation ? ` (limited: ${lookup.limitation})` : '') +
          (lookup.results.length ? `: ${lookup.results.map((hit) => JSON.stringify(hit)).join('; ')}` : '')
      );
    if (check.input.lean.length) {
      out.push('', 'Lean leads supplied to the reviewers:', '');
      for (const lead of check.input.lean)
        out.push(
          `- ${lead.declaration ?? lead.file ?? lead.url} — ${words(lead.kind)}, ${isOriginalNoveltySource(lead.url, originals) ? 'target source' : 'matches: ' + words(lead.matchesTarget)} (${lead.url})`
        );
    }
    out.push('');
    for (const { delivery } of check.providers) {
      out.push(`### ${providerName(delivery.provider)}`, '');
      const report = delivery.output;
      // Every provider's usage, whether or not it returned a usable report.
      const usage =
        delivery.spendMicrousd === null
          ? 'API-equivalent cost unavailable.'
          : `API-equivalent cost estimate: $${(delivery.spendMicrousd / 1_000_000).toFixed(2)}.`;
      const note = notes.get(check.id + '/' + delivery.provider);
      if (!report && note?.kind === 'proof') {
        out.push('Verdict unresolved. ' + usage, '', note.summary, '', 'Sources:', '');
        for (const source of note.sources)
          out.push(
            `- [${source.title}](${source.url}) — ${citationKind(source)}, ${words(source.access)}: ${source.evidence}`
          );
        out.push('');
        continue;
      }
      if (!report) {
        if (delivery.failure?.startsWith(proofConflictWarning)) out.push(delivery.failure, '', usage, '');
        else out.push(`No usable report${delivery.failure ? ` (${delivery.failure})` : ''}. ${usage}`, '');
        continue;
      }
      out.push(usage, '');
      if (
        report.sources.some(({ url }) => isOriginalNoveltySource(url, originals)) ||
        report.lean.some(({ url }) => isOriginalNoveltySource(url, originals))
      ) {
        out.push('Target source citations are shown separately from earlier work.', '', 'Summary', '');
      }
      out.push(report.summary, '');
      const copies = suppliedVerdicts({
        ...check,
        providers: check.providers.filter((lane) => lane.delivery === delivery),
      });
      if (copies.length) {
        out.push('Supplied papers:', '');
        for (const { addresses, match, note } of copies) {
          const row = check.input.papers?.find((paper) => paper.url === addresses[0]);
          const given =
            row?.kind === 'supplied'
              ? ` (${row.pages === row.totalPages ? 'the whole file' : `pages ${rangesNamed(row.pageRanges)} of ${row.totalPages}`} given)`
              : '';
          out.push(`- ${addresses.join(' and ')}${given} — ${matchWords[match]}: ${note}`);
        }
        out.push('');
      }
      if (note?.kind === 'downgrade' || note?.kind === 'source_adjustment') out.push(note.note, '');
      if (report.findings?.length) {
        out.push('Findings:', '');
        for (const finding of report.findings) {
          const claim = check.input.claim.findings?.find((f) => f.findingId === finding.findingId);
          const sources = finding.sourceIndices.map((i) => {
            const source = report.sources[i]!;
            return 'source ' + i + ': [' + source.title + '](' + source.url + ')';
          });
          out.push(
            '- ' +
              (claim?.statement ?? finding.findingId) +
              ' (' +
              finding.findingId +
              ') — ' +
              words(finding.status) +
              ': ' +
              finding.note +
              (sources.length ? ' · ' + sources.join(', ') : '')
          );
        }
        out.push('');
      }
      if (report.searches.length) {
        out.push('Searches:', '');
        for (const search of report.searches)
          out.push(`- ${search.service}: ${JSON.stringify(search.query)} — ${search.outcome}`);
        out.push('');
      }
      if (report.sources.length) {
        out.push('Sources:', '');
        for (const source of report.sources)
          out.push(
            `- [${source.title}](${source.url}) — ${citationKind(source)}, ${words(source.access)}: ${source.evidence}`
          );
        out.push('');
      }
      if (report.coverage.length) {
        out.push('Search limits:', '');
        for (const gap of report.coverage)
          out.push(
            `- ${words(gap.kind)}${gap.material ? ' (material)' : ''}${gap.url ? ` — ${gap.url}` : ''}: ${gap.detail}`
          );
        out.push('');
      }
      if (report.lean.length) {
        out.push('Lean leads:', '');
        for (const lead of report.lean)
          out.push(
            `- ${lead.declaration ?? lead.file ?? lead.url} — ${words(lead.kind)}, ${isOriginalNoveltySource(lead.url, originals) ? 'target source' : 'matches: ' + words(lead.matchesTarget)} (${lead.url})`
          );
        out.push('');
      }
    }
  }
  return out.join('\n');
}
