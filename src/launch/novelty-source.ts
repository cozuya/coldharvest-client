import {
  normalizeSourceId,
  legacyNoveltyIssues,
  postSolveNoveltyOutputSchema,
  sourceKey,
  type NoveltyCheck,
  type PostSolveNoveltyOutput,
} from '@coldharvest/contracts/go-v2';

const versionSuffix = /(v[1-9]\d*)$/iu;

function forumPostKey(url: URL): string | null {
  const host = url.hostname.replace(/^www\./u, '');
  if (host !== 'mathoverflow.net' && host !== 'stackoverflow.com' && !host.endsWith('.stackexchange.com')) return null;
  const question = /^\/(?:q|questions)\/(\d+)(?:\/|$)/u.exec(url.pathname)?.[1];
  const comment = /^#comment(\d+)_\d+$/u.exec(url.hash)?.[1];
  if (comment) return `forum:${host}/comment/${comment}`;
  const answer =
    /^\/(?:a|answers)\/(\d+)(?:\/|$)/u.exec(url.pathname)?.[1] ??
    /^\/questions\/\d+\/[^/]+\/(\d+)\/?$/u.exec(url.pathname)?.[1] ??
    (question ? /^#(?:answer-)?(\d+)$/u.exec(url.hash)?.[1] : undefined);
  if (answer && answer !== question) return `forum:${host}/answer/${answer}`;
  return question ? `forum:${host}/question/${question}` : null;
}
const arxivEdition =
  /^\/(?:abs\/|pdf\/|html\/|10\.48550\/arxiv\.)(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(v[1-9]\d*)?(?:\.pdf)?(?:\/.*)?$/iu;
// arXiv's DOI on a publisher's `/doi/…` page names the same edition as on doi.org.
const arxivDoiEdition =
  /\/doi\/(?:(?:full|abs|abstract|pdf|epdf|pdfdirect|book)\/)?10\.48550\/arxiv\.(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(v[1-9]\d*)?(?:\/(?:full|abstract|abs|pdf|epdf|html))?\/*$/iu;

/**
 * The paper key of a cited address. `routes` also reads arXiv's source and PostScript routes as the paper and
 * arXiv's DOI on a publisher page with its edition; frozen pre-#105 journal keys were recorded without them, so
 * their matcher keeps its original reading of those addresses.
 */
function noveltyPaperKey(url: string, exactEdition = false, routes = false): string {
  const parsed = new URL(url);
  if (
    parsed.hostname === 'export.arxiv.org' ||
    (parsed.hostname === 'ar5iv.labs.arxiv.org' && parsed.pathname.startsWith('/html/'))
  )
    parsed.hostname = 'arxiv.org';
  if (parsed.hostname === 'arxiv.org' || parsed.hostname === 'www.arxiv.org')
    parsed.pathname = parsed.pathname.replace(
      routes ? /^\/(?:e-print|src|ps|format)\//u : /^\/(?:e-print|src)\//u,
      '/abs/'
    );
  const key = forumPostKey(parsed) ?? sourceKey(parsed.href);
  if (!exactEdition || !key.startsWith('arxiv:')) return key;
  let pathname = parsed.pathname;
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    return key + '@unversioned';
  }
  const version = (arxivEdition.exec(pathname) ?? (routes ? arxivDoiEdition.exec(pathname) : null))?.[1];
  return key + '@' + (version?.toLowerCase() ?? 'unversioned');
}

/**
 * #123: a catalog source's lookup identity: its stated DOI or arXiv identifier, else its address with recognized
 * arXiv mirrors and routes (export, ar5iv, e-print, source, PostScript) read as the arXiv work.
 */
export function noveltyLookupIdentity(source: { url: string; sourceId?: string | null | undefined }): string {
  if (source.sourceId) {
    const stated = normalizeSourceId(source.sourceId);
    if (stated) return stated;
  }
  // Forum posts on one page share a lookup slot, as before; only arXiv addresses are read differently.
  const paper = noveltyPaperKey(source.url, false, true);
  return paper.startsWith('arxiv:') ? paper : sourceKey(source.url);
}

export const exactSourceLookup = 'Resolved by exact source DOI lookup.';

const arxivIdPattern = String.raw`(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?/\d{7})(?:v[1-9]\d*)?`;
const recordedArxivId = new RegExp(String.raw`^(?:arxiv:\s*|(?:doi:\s*)?10\.48550/arxiv\.)?(${arxivIdPattern})$`, 'iu');
const arxivAddress = new RegExp(
  String.raw`^/(?:abs|pdf|html|e-print|src|format|ps)/(${arxivIdPattern})(?:\.pdf)?/?$`,
  'iu'
);
const arxivSection = new RegExp(`^/html/(${arxivIdPattern})/[^/]+$`, 'iu');
const sourceDate =
  /\s+\((?:(?:19|20)\d{2}-\d{2}-\d{2}|(?:(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+)?(?:19|20)\d{2})\)$/iu;
const recordedEdition = /^(?:v(?:ersion)?\.?\s*|revision\s+)([1-9]\d*)$/iu;
const arxivHosts = new Set(['arxiv.org', 'www.arxiv.org', 'export.arxiv.org']);
const arxivWork = (identifier: string) => identifier.replace(versionSuffix, '');
const canonicalArxivId = (id: string) => normalizeSourceId(id)! + (id.match(versionSuffix)?.[0].toLowerCase() ?? '');

// Only document location selectors, not arbitrary URL fragments or query
// changes, address the same recorded document. Apply on both sides.
function documentUrl(url: string): string {
  const address = URL.parse(url);
  if (!address) return url;
  if (
    (/\.pdf$/iu.test(address.pathname) && /^#page=[1-9]\d*$/u.test(address.hash)) ||
    (arxivHosts.has(address.hostname) && address.pathname.startsWith('/html/') && /^#S[\w.:-]+$/u.test(address.hash))
  ) {
    address.hash = '';
    return address.href;
  }
  return url;
}

function recordedIdentifier(value: string): string | null {
  let text = value.trim();
  const url = URL.parse(text);
  if (url && (url.protocol === 'http:' || url.protocol === 'https:')) {
    if (url.username || url.password || url.port) return null;
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
    if (arxivHosts.has(url.hostname)) {
      const id = (arxivAddress.exec(pathname) ?? arxivSection.exec(pathname))?.[1];
      return id ? canonicalArxivId(id) : null;
    } else if (url.hostname === 'doi.org' || url.hostname === 'dx.doi.org') {
      text = pathname.slice(1);
      if (!/^10\.\d{4,9}\/\S+$/u.test(text)) return null;
    } else return null;
  }
  const arxiv = recordedArxivId.exec(text)?.[1];
  if (arxiv) return canonicalArxivId(arxiv);
  const doi = /^(?:doi:\s*)?(10\.\d{4,9}\/\S+)$/iu.exec(text)?.[1];
  return doi ? 'doi:' + doi.toLowerCase() : null;
}

export function noveltyDeliverySourceKeys(problem: NoveltyCheck['input']['problem']): string[] {
  const keys = new Set<string>();
  const pins = new Map<string, string | null>();
  const editionRequired = new Set<string>();

  function addSource(url: string, sourceId?: string | null, sourceVersion?: string) {
    const address = URL.parse(url);
    if (!address) return;
    const urlId = recordedIdentifier(url);
    const stated = (sourceVersion?.trim() ?? '').replace(sourceDate, '');
    const qualified =
      /^(.+?)\s+\(([^()]+)\)$/u.exec(stated) ?? /^(.+?)\s+((?:v(?:ersion)?\.?\s*|revision\s+)[1-9]\d*)$/iu.exec(stated);
    const nestedEdition = qualified && recordedEdition.exec(qualified[2]!)?.[1];
    const versionId = recordedIdentifier(nestedEdition ? qualified![1]! : stated);
    const numbered = recordedEdition.exec(stated)?.[1] ?? (versionId?.startsWith('arxiv:') ? nestedEdition : null);
    const ids = [urlId, sourceId ? recordedIdentifier(sourceId) : null, versionId];
    const arxiv = ids.filter((id): id is string => id?.startsWith('arxiv:') ?? false);
    const works = new Set(arxiv.map(arxivWork));
    const versions = new Set(arxiv.flatMap((id) => id.match(versionSuffix)?.[0] ?? []));
    if (numbered) versions.add('v' + numbered);

    if (!urlId?.startsWith('arxiv:') && (!arxivHosts.has(address.hostname) || !sourceVersion))
      keys.add('url:' + documentUrl(url));
    for (const id of ids) if (id?.startsWith('doi:')) keys.add(id);
    if (!arxiv.length) return;

    const version = [...versions][0];
    const valid = works.size === 1 && versions.size <= 1;
    if (sourceVersion !== undefined) {
      for (const work of works) {
        if (!valid || version) pins.set(work, valid ? work + version : null);
        if (stated && versionId !== work) editionRequired.add(work);
      }
    }
    if (!valid) return;
    const work = arxivWork(arxiv[0]!);
    const identity = work + (version ?? '');
    if (sourceVersion === undefined && pins.has(work) && pins.get(work) !== identity) return;
    if (!version && editionRequired.has(work)) return;
    keys.add(identity);
    // A floating locator does not become an exact URL for an explicitly pinned edition.
    if (urlId === identity) keys.add('url:' + documentUrl(url));
  }

  if (problem.refutation) {
    addSource(problem.refutation.sourceUrl, undefined, problem.refutation.sourceVersion);
  } else {
    const originals = problem.sources.filter(({ role }) => role === 'original');
    for (const { url } of originals) {
      const id = recordedIdentifier(url);
      if (id?.startsWith('arxiv:') && versionSuffix.test(id)) editionRequired.add(arxivWork(id));
    }
    const baseline = problem.standingRecord?.baseline;
    if (baseline) addSource(baseline.source.url, baseline.source.sourceId, baseline.sourceVersion);
    for (const { url } of originals) addSource(url);
  }
  // Prefix each exact key so outstanding journals retain the source-matching rule in force
  // when the check began. Bare keys belong to the previous, broader matching rule.
  return [...keys].sort().map((key) => 'recorded:' + key);
}

export function isOriginalNoveltySource(url: string | null, keys: readonly string[]): boolean {
  if (!keys.length || !url || url.startsWith('/v2/artifacts/')) return false;
  if (!keys.some((key) => key.startsWith('recorded:')))
    return keys.includes(noveltyPaperKey(url)) || keys.includes(noveltyPaperKey(url, true));
  if (keys.includes('recorded:url:' + documentUrl(url))) return true;
  // Query-bearing locators may denote another resource; only accept an exact recorded URL.
  if (URL.parse(url)?.search) return false;
  const id = recordedIdentifier(url);
  return id !== null && keys.includes('recorded:' + id);
}

/**
 * #123: the access key of a cited address. A floating arXiv link is a work-level citation and an explicitly pinned
 * revision is its own edition, whether or not the target names one: a reader of the floating link cannot be shown
 * to have read a pinned revision, nor the reverse. Other addresses keep their source key.
 */
export function noveltyAccessKey(url: string): string {
  const key = noveltyPaperKey(url, true, true);
  return key.startsWith('arxiv:') && key.endsWith('@unversioned') ? key.slice(0, -'@unversioned'.length) : key;
}

export const participantPaper = 'Participant-supplied DOI';

/** Match the whole recorded identifier. On doi.org even /pdf and /full can be part of the DOI. */
function participantPaperId(check: NoveltyCheck) {
  // Historical report summaries may omit the lookup list entirely.
  const lead = check.input.lookups?.find((row) => row.service === 'Source links' && row.query === participantPaper)
    ?.results[0];
  return lead ? recordedIdentifier(lead.url) : null;
}

export function requestedPaperIncluded(check: NoveltyCheck, doi: string) {
  const id = participantPaperId(check);
  return id !== null && id === recordedIdentifier(doi);
}

/** A lead in the frozen input says nothing about what the reviewers actually accessed. */
export function participantPaperLimit(check: NoveltyCheck) {
  const key = participantPaperId(check);
  if (!key) return null;
  const citations = check.providers.flatMap(
    ({ delivery }) => delivery.output?.sources.filter((source) => recordedIdentifier(source.url) === key) ?? []
  );
  if (citations.some(({ access }) => access === 'full_text')) return null;
  if (citations.some(({ access }) => access === 'abstract' || access === 'snippet'))
    return 'The supplied DOI was cited only from an abstract or search summary.';
  return citations.length
    ? 'The reports could not access the paper at the supplied DOI.'
    : 'No report cited the supplied DOI directly. Check the paper before drawing conclusions.';
}

const omittedExcerpt = '[Omitted to fit the report limit.]';
const reportLimit = 64 * 1024;

/** Rows a reclassified report left out to stay within the contract byte limit. */
export interface NoveltyOmissions {
  /** Fixed client words for the public summary. */
  notice: string;
  /** The notice and the omitted rows, for the local adjustment record. */
  detail: string;
}
export interface ClassifiedNovelty {
  output: PostSolveNoveltyOutput;
  omitted: NoveltyOmissions | null;
}

const counted = (count: number, one: string, many: string) => count + ' ' + (count === 1 ? one : many);

function omissionRecord(
  searches: PostSolveNoveltyOutput['searches'],
  coverage: PostSolveNoveltyOutput['coverage'],
  lean: PostSolveNoveltyOutput['lean']
): NoveltyOmissions | null {
  const parts = [
    ...(searches.length ? [counted(searches.length, 'search', 'searches')] : []),
    ...(coverage.length ? [counted(coverage.length, 'coverage limit', 'coverage limits')] : []),
    ...(lean.length ? [counted(lean.length, 'Lean lead', 'Lean leads')] : []),
  ];
  if (!parts.length) return null;
  const notice =
    'ColdHarvest omitted ' +
    (parts.length > 1 ? parts.slice(0, -1).join(', ') + ' and ' + parts.at(-1) : parts[0]) +
    ' from this report to keep it within the 64 KiB report limit.';
  const rows = [
    ...searches.map((search) => 'Search: ' + search.service + ' ' + search.query),
    ...coverage.map(
      (gap) => 'Coverage limit: ' + gap.kind + (gap.material ? ', material' : '') + ' ' + (gap.url ?? '(no URL)')
    ),
    ...lean.map(
      (lead) => 'Lean lead: ' + lead.kind + ' ' + lead.url + (lead.declaration ? ' ' + lead.declaration : '')
    ),
  ];
  let detail = notice + " The provider's complete report is kept in its execution capture.";
  for (const row of rows) {
    if (detail.length + row.length + 1 > 4000) {
      detail += '\nFurther omitted rows are in the execution capture.';
      break;
    }
    detail += '\n' + row;
  }
  return { notice, detail };
}

function fitReclassified(provided: PostSolveNoveltyOutput): ClassifiedNovelty | null {
  const report = { ...provided, coverage: [...provided.coverage], lean: [...provided.lean] };
  const size = () => Buffer.byteLength(JSON.stringify(report));
  let excess = size() - reportLimit;
  if (excess <= 0) return { output: report, omitted: null };
  // Keep the verdict and evidence bindings fixed. Omit whole fields, with a marker, so a
  // cutoff inside a formula or numeric bound never changes what the provider reported.
  // Prose goes first; coverage limits and Lean leads stay whenever shortening prose suffices.
  const omit = (text: string) => {
    const saved = Buffer.byteLength(JSON.stringify(text)) - Buffer.byteLength(JSON.stringify(omittedExcerpt));
    if (excess <= 0 || saved <= 0) return text;
    excess -= saved;
    return omittedExcerpt;
  };
  report.searches = report.searches.map((search) => ({
    ...search,
    outcome: omit(search.outcome),
    query: omit(search.query),
  }));
  if (report.findings) report.findings = report.findings.map((finding) => ({ ...finding, note: omit(finding.note) }));
  report.sources = report.sources.map((source) => ({
    ...source,
    evidence: omit(source.evidence),
    title: omit(source.title),
  }));
  for (const material of [false, true])
    report.coverage = report.coverage.map((gap) =>
      gap.material === material ? { ...gap, detail: omit(gap.detail) } : gap
    );
  report.summary = omit(report.summary);
  // Collapsing further searches is a row omission: only when prose cannot make room, and only when it saves bytes.
  let searches: PostSolveNoveltyOutput['searches'] = [];
  if (excess > 0 && report.searches.length > 1) {
    const collapsed = [{ ...report.searches[0]!, outcome: '[Additional searches omitted to fit the report limit.]' }];
    if (Buffer.byteLength(JSON.stringify(collapsed)) < Buffer.byteLength(JSON.stringify(report.searches))) {
      searches = provided.searches.slice(1);
      report.searches = collapsed;
      excess = size() - reportLimit;
    }
  }
  // Whole rows only when prose cannot make room: background limits, then Lean leads, then material
  // limits from the end. The first material limit stays, so an inconclusive verdict keeps its reason. Only Lean
  // statements and unclear leads are omitted: a proof or partial proof that matches the target can be the
  // evidence for prior_partial or a warning about earlier work.
  const coverage: PostSolveNoveltyOutput['coverage'] = [];
  const lean: PostSolveNoveltyOutput['lean'] = [];
  const drop = (keep: (index: number) => boolean, rows: () => unknown[], removed: unknown[]) => {
    for (let index = rows().length - 1; index >= 0 && excess > 0; index--) {
      if (keep(index)) continue;
      removed.unshift(rows().splice(index, 1)[0]);
      excess = size() - reportLimit;
    }
  };
  drop(
    (index) => report.coverage[index]!.material,
    () => report.coverage,
    coverage
  );
  drop(
    (index) => report.lean[index]!.kind !== 'statement' && report.lean[index]!.matchesTarget !== 'unclear',
    () => report.lean,
    lean
  );
  const firstMaterial = report.coverage.findIndex((gap) => gap.material);
  drop(
    (index) => index === firstMaterial,
    () => report.coverage,
    coverage
  );
  const parsed = postSolveNoveltyOutputSchema.safeParse(report);
  return parsed.success ? { output: parsed.data, omitted: omissionRecord(searches, coverage, lean) } : null;
}

/**
 * The report with as many client notes appended to its public summary as fit: all of them, else the first one
 * that fits alone. `local` holds the notes that stayed out, for the local adjustment record.
 */
export function annotatedNovelty(output: PostSolveNoveltyOutput, notes: readonly string[]) {
  for (const published of [notes, ...(notes.length > 1 ? notes.map((note) => [note]) : [])]) {
    if (!published.length) break;
    const parsed = postSolveNoveltyOutputSchema.safeParse({
      ...output,
      summary: output.summary + '\n\n' + published.join(' '),
    });
    if (parsed.success) return { output: parsed.data, local: notes.filter((note) => !published.includes(note)) };
  }
  return { output, local: [...notes] };
}

const inaccessible = (source: PostSolveNoveltyOutput['sources'][number]) =>
  source.access === 'blocked' || source.access === 'unavailable';

/** Keep original citations and their positions while excluding them from earlier-work evidence. */
export function classifyOriginalNoveltySources(
  report: PostSolveNoveltyOutput,
  keys: readonly string[]
): ClassifiedNovelty | null | undefined {
  if (!keys.length) return undefined;
  const original = report.sources.map(({ url }) => isOriginalNoveltySource(url, keys));
  let reclassified = false;
  const lean = report.lean.map((lead) => {
    if (lead.kind === 'statement' || lead.matchesTarget === 'unclear' || !isOriginalNoveltySource(lead.url, keys))
      return lead;
    reclassified = true;
    return { ...lead, matchesTarget: 'unclear' as const };
  });
  const sources = report.sources.map((source, index) => {
    if (!original[index] || !['proof', 'partial_result'].includes(source.evidenceKind)) return source;
    reclassified = true;
    return { ...source, evidenceKind: 'context' as const, relation: 'related' as const };
  });
  const findings = report.findings?.map((finding) => {
    if (!['known', 'corollary_of_known', 'weaker_than_known'].includes(finding.status)) return finding;
    const accessible = finding.sourceIndices.filter((index) => !inaccessible(report.sources[index]!));
    const target = accessible.filter((index) => original[index]);
    if (!target.length) return finding;
    const independent = accessible.some((index) => !original[index]);
    if (independent && target.every((index) => report.sources[index]!.evidenceKind === 'context')) return finding;
    reclassified = true;
    // A joint citation that uses the target as substantive evidence does not establish
    // that an independent citation suffices. Keep its supporting indices for review.
    return { ...finding, status: 'unclear' as const };
  });
  if (!reclassified) return undefined;
  const revised = { ...report, sources, lean, ...(findings && { findings }) };
  // Removing evidence does not establish that an independent search was completed.
  const eligible =
    report.verdict === 'prior_found'
      ? (['prior_found', 'prior_partial', 'inconclusive'] as const)
      : report.verdict === 'inconclusive'
        ? (['inconclusive'] as const)
        : ([report.verdict, 'inconclusive'] as const);
  // N2b (go-v2.29): the schema no longer refuses a verdict its evidence does not support, so the contract's legacy
  // consistency check decides whether the evidence left after the target's own source is removed still supports it.
  // A verdict the client lowers is its own source adjustment, recorded as before; the last eligible one always fits.
  // Only a mismatch the reclassification caused lowers it: a disagreement the report already had is the provider's
  // own and stays (client #48), so a label that blocks publication is never erased by an unrelated source change.
  const verdictRules = (output: Parameters<typeof legacyNoveltyIssues>[0]) =>
    legacyNoveltyIssues(output).filter(
      (rule) => rule === 'novelty_check_prior_evidence' || rule === 'novelty_check_verdict_evidence'
    );
  const already = new Set(verdictRules(report));
  for (const [index, verdict] of eligible.entries()) {
    const candidate = { ...revised, verdict };
    const parsed = postSolveNoveltyOutputSchema.safeParse(candidate);
    if (!parsed.success && !parsed.error.issues.every(({ message }) => message === 'output_bytes')) continue;
    const caused = verdict === report.verdict && verdictRules(candidate).some((rule) => !already.has(rule));
    const unsupported = verdict === report.verdict ? caused : verdictRules(candidate).length > 0;
    if (unsupported && index < eligible.length - 1) continue;
    return fitReclassified(candidate);
  }
  return null;
}
