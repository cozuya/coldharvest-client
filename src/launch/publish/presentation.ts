import { noveltyHeadlineText } from '@coldharvest/contracts/go-v2';
import { publicationResultScopeNote, publicationTitle } from './scope.ts';
import { publicationPoserCredit, publicationPoserDisplayName } from './poser.ts';
import { collectionCreditLine } from './collection.ts';
import { expandedStatementFile, expandedStatementLink, leanSourceBlock } from '../verification-statement-text.ts';
import { publicationReproductionCommands } from './reproduction.ts';
import type { PublicationOutreachInput } from './outreach.ts';
import type { PublicationDocument, PublicationPackageInput } from './package.ts';
import { parsePublicationCitation } from './model.ts';
import {
  type announcementDraft,
  announcementSections,
  publicationOpening,
  checkedConclusionAnchor,
  checkedConclusionLink,
  withoutDanglingReadmeLinks,
  publicationReadmeAnchors,
} from './readme.ts';
import type { PublicationEvidence } from './workflow.ts';

export interface PublicationResultFacts {
  reviewedResult: string;
  mainDeclaration: string;
  declarationFile: string;
  importedSource?: string;
  mainUsesNative?: boolean;
  axioms: readonly string[];
  restatementAxioms?: readonly string[];
  nativeAxioms?: readonly string[];
  witnesses?: readonly string[];
  nonvacuity?: string;
}

// Interpolate recorded prose as literal Markdown text, including punctuation that could start a new block or link.
function linkLabel(value: string) {
  return value
    .trim()
    .replace(/\s+/gu, ' ')
    .replace(/[&<>\\`~*_\[\]$|#@]/gu, (c) => '&#' + c.codePointAt(0) + ';');
}

function literal(value: string): string {
  return value
    .trim()
    .replace(/[\r\n]+/gu, ' ')
    .replace(/\S+/gu, (token) => {
      if (/(?:https?:\/\/|www\.|@)/iu.test(token)) {
        // GFM also creates autolinks from decoded entities. Give the separators their own
        // inline nodes so recorded prose stays readable and inert. Citation links are rendered separately.
        return token
          .split(/([.:@]+)/u)
          .map((part, i) => {
            const text = Array.from(part, (c) => '&#' + c.codePointAt(0) + ';').join('');
            return i % 2 ? '*' + text + '*' : text;
          })
          .join('');
      }
      return token
        .replace(/[&<>]/gu, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!)
        .replace(/[\\`~*_[\]$|#]/gu, '\\$&')
        .replace(/^([-+=!]|\d+[.)])$/u, (prefix) => prefix.slice(0, -1) + '\\' + prefix.slice(-1))
        .replace(/^(?:-+|=+)$/u, (line) => line.replace(/./gu, (c) => '&#' + c.charCodeAt(0) + ';'));
    });
}

function literalParagraphs(value: string): string {
  return value
    .replace(/\r\n?/gu, '\n')
    .split(/\n(?:[ \t]*\n)+/u)
    .map(literal)
    .filter(Boolean)
    .join('\n\n');
}

function destination(link: string) {
  return new URL(link).href.replaceAll('&', '&amp;').replaceAll('\\', '%5C');
}

function identifier(name: string): string {
  const fence = '`'.repeat(Math.max(0, ...Array.from(name.matchAll(/`+/g), (match) => match[0].length)) + 1);
  const pad = name.startsWith('`') || name.endsWith('`') ? ' ' : '';
  return fence + pad + name + pad + fence;
}

/** Choose only from the retained review and verified statement, even when an old manuscript has a claim box. */
export function publicationHeadline(evidence: PublicationEvidence, outreach: PublicationOutreachInput, target: string) {
  const { claim } = outreach;
  const formal = evidence.formalScope;
  const legacy = claim.scope.formalDisclosure ?? [];
  const fields = (label: string) =>
    legacy.filter((line) => line.startsWith(label)).map((line) => line.slice(label.length));
  // go-v2.57: a statement labelled anything but matches or stronger can pass with a scope the review did not confirm;
  // its drafter's prose is then no checked conclusion, so the exact Lean statement stands in for it.
  const label = evidence.fidelity?.label;
  const confirmed = label === undefined || label === 'matches' || label === 'stronger';
  const checked = confirmed ? (formal?.checked ?? fields('Checked conclusion: ')[0]) : undefined;
  const omissions = formal?.omissions ?? fields('Outside the Lean statement: ').map((claim) => ({ kind: null, claim }));
  const hypotheses = formal
    ? formal.hypotheses.map((h) => ({
        statement: h.statement,
        citation: [h.paper, h.theorem, h.edition].join(', '),
        url: h.url,
      }))
    : fields('Assuming: ').map((statement) => ({ statement, citation: '', url: '' }));
  const credit = outreach.poserNames?.length ? undefined : outreach.collectionCredit;
  const prefix = publicationTitle(
    credit?.entry && credit.collection !== 'the cited collection' ? credit.collection + ' ' + credit.entry : target
  );
  const targetTitle = publicationTitle(outreach.title) || target;
  const title =
    targetTitle.startsWith(prefix) && !/^(?:\d|\.\d)/u.test(targetTitle.slice(prefix.length))
      ? targetTitle
      : prefix + ': ' + targetTitle;
  const status =
    hypotheses.length || claim.scope.verificationKind === 'conditional'
      ? hypotheses.length > 1
        ? 'Lean-checked under cited hypotheses'
        : 'Lean-checked under a cited hypothesis'
      : omissions.length || claim.scope.verificationKind === 'core'
        ? 'Lean-checked (core claim)'
        : 'Lean-checked';
  // The About field is a standalone statement, not a pointer into the
  // adjacent README. Keep each kind of restriction attached to its own record.
  const line = (value: string) => value.replace(/\s+/gu, ' ').trim();
  const coverage = [
    claim.scope.kind === 'partial' || claim.outcome === 'partial' ? 'Partial answer.' : '',
    publicationResultScopeNote(claim.scope),
    evidence.package.proof.usesNativeDecide ? 'Uses native Lean evaluation.' : '',
  ].filter(Boolean);
  // go-v2.57: a statement whose fidelity is not a plain match says what the model checks found about it.
  const fidelityNote =
    label === 'stronger'
      ? 'The Lean statement proves more than the problem asks.'
      : label === 'weaker'
        ? 'The Lean statement is weaker than the problem asks.'
        : label === 'different'
          ? 'The Lean statement differs from the problem as asked.'
          : label === 'disputed'
            ? 'Whether the Lean statement matches the problem is disputed.'
            : '';
  const statusParts = [status + '.', ...(fidelityNote ? [fidelityNote] : []), ...coverage];
  const neutralCoverage = new Set([
    'full',
    'full.',
    'full coverage',
    'full coverage.',
    'the entire question is answered',
    'the entire question is answered.',
  ]);
  const covered = line(claim.scope.covered ?? '');
  const separateDomain =
    covered &&
    covered !== line(checked ?? '') &&
    !(claim.scope.kind === 'full' && neutralCoverage.has(covered.toLowerCase()));
  const parts = checked
    ? [
        'Checked conclusion: ' + checked,
        ...(hypotheses.length ? ['Lean hypotheses: ' + hypotheses.map((h) => h.statement).join('; ')] : []),
        ...(separateDomain ? ['Reviewed result scope: ' + claim.scope.covered] : []),
        ...(claim.scope.assumptions?.length
          ? ['Reviewed result assumptions: ' + claim.scope.assumptions.join('; ')]
          : []),
        ...(outreach.question.assumptions ? ['Original question assumptions: ' + outreach.question.assumptions] : []),
      ]
    : [];
  // A conditional record without the actual declared premise cannot state a
  // standalone conclusion. Scope and omitted mathematical claims remain in the README.
  const hasMaterialCondition = hypotheses.length || claim.scope.assumptions?.some((condition) => !!line(condition));
  const canState =
    (hypotheses.length || claim.scope.verificationKind !== 'conditional') &&
    (claim.scope.kind !== 'conditional' || hasMaterialCondition);
  const complete =
    canState && parts.length ? line(statusParts.join(' ') + ' Target: ' + target + '. ' + parts.join('; ')) : '';
  const suffix = ' See the checked statement for the result and its hypotheses.';
  const aboutPrefix = line(statusParts.join(' ')) + ' Target: ';
  const topic = line(title);
  const fallback = aboutPrefix + topic + '.' + suffix;
  const budget = Math.max(0, 350 - aboutPrefix.length - 1 - suffix.length);
  const boundedTarget = line(target);
  const shortTarget =
    boundedTarget.length <= budget
      ? boundedTarget
      : boundedTarget
          .slice(0, Math.max(0, budget - 1))
          .replace(/[\uD800-\uDBFF]$/u, '')
          .trimEnd() + '…';
  const description =
    complete && complete.length <= 350
      ? complete
      : fallback.length <= 350
        ? fallback
        : aboutPrefix + shortTarget + '.' + suffix;
  return { checked, omissions, hypotheses, title, status, fidelityNote, description };
}

export function publicationPresentation(
  documents: PublicationPackageInput['documents'],
  draft: ReturnType<typeof announcementDraft> | null,
  evidence: PublicationEvidence,
  outreach: PublicationOutreachInput,
  author: string,
  verifiedAt: string,
  copyright: string,
  result: ReturnType<typeof publicationHeadline>,
  editorialReview?: 'approved' | 'rejected' | 'unavailable'
): PublicationPackageInput['documents'] {
  const facts = evidence.resultFacts;
  const proof = evidence.package.proof;
  const { claim, question, novelty } = outreach;
  const { scope } = claim;
  const poser = publicationPoserCredit(outreach.poserNames?.map(publicationPoserDisplayName) ?? []);
  const collection = outreach.collectionCredit;
  const credit =
    collection &&
    (poser
      ? collection.editors.length
        ? 'Collection editors: ' + collection.editors.join(' and ') + '.'
        : ''
      : collectionCreditLine(collection));
  const original = destination(question.url);
  const declarationFile = facts.declarationFile
    .split('/')
    .map((part) => encodeURIComponent(part).replace(/[()]/g, (c) => '%' + c.charCodeAt(0).toString(16)))
    .join('/');
  const edition = question.record?.sourceVersion ?? question.assertion?.sourceVersion;
  const location = /\.tex(?:$|[:#])/iu.test(question.location)
    ? [outreach.paperTitle, outreach.title].find((label) => label && !/\.tex(?:$|[:#])/iu.test(label)) ||
      'Original problem'
    : question.location;
  const citationLabel = poser ? 'Source' : edition ? location + ', ' + edition : location;
  const citation = '[' + linkLabel(citationLabel) + '](<' + original + '>)';
  const recordedSource =
    '[' + linkLabel(edition ? question.location + ', ' + edition : question.location) + '](<' + original + '>)';
  const originalSource =
    (question.record
      ? 'Standing record — '
      : question.assertion
        ? 'Published assertion — '
        : poser
          ? ''
          : 'Original question — ') + citation;
  const recordComparison = question.record
    ? [question.record.incumbent, question.record.comparison]
        .filter((line): line is string => line !== null)
        .map(literalParagraphs)
    : [];
  const declarationLink = facts.importedSource ? '<' + destination(facts.importedSource) + '>' : declarationFile;
  const trust = proof.usesNativeDecide
    ? 'The checked project uses native evaluation and relies on the Lean compiler and runtime for those computations.'
    : 'The declaration audit recorded no use of native evaluation.';
  const recordedAxioms =
    'Axioms recorded for this declaration: ' + (facts.axioms.map(identifier).join(', ') || 'none') + '.';
  const nativeNames = facts.nativeAxioms ?? [];
  const nativeNote = proof.usesNativeDecide
    ? 'Some finite computations were checked by compiled code using `native_decide`. Those checks rely on the Lean compiler and runtime as well as the kernel.' +
      (nativeNames.length
        ? ' The recorded native evaluation axioms are ' + nativeNames.map(identifier).join(', ') + '.'
        : ' See the [verification report](VERIFICATION_REPORT.md) for the available inventory.') +
      (facts.mainUsesNative === false ? ' The main theorem itself does not depend on a native evaluation axiom.' : '')
    : 'The kernel checked the proof without native evaluation.';
  const witness = facts.witnesses?.length
    ? facts.nonvacuity === 'conditional_witness'
      ? 'Lean checks ' +
        facts.witnesses.map(identifier).join(', ') +
        ' using the cited published premises. The witness assumes those premises, including any existence claims they supply.'
      : 'Lean checked that the hypotheses can hold: ' + facts.witnesses.map(identifier).join(', ') + '.'
    : facts.nonvacuity === 'unconditional'
      ? 'The theorem has no hypotheses requiring a non-vacuity witness.'
      : '';
  const sourceLinks = [...new Set(outreach.sourceCitations ?? [])]
    .filter((url) => url !== question.url)
    .map(
      (url) =>
        '[' +
        linkLabel(
          /\.tex$/iu.test(new URL(url).pathname)
            ? 'Source at ' + new URL(url).hostname
            : new URL(url).hostname + new URL(url).pathname
        ) +
        '](<' +
        destination(url) +
        '>)'
    );
  const sources = [originalSource, ...sourceLinks].join(' · ');
  const axiomNote =
    facts.restatementAxioms?.length && facts.restatementAxioms.some((name) => !facts.axioms.includes(name))
      ? ' The restatement uses ' + facts.restatementAxioms.map(identifier).join(', ') + '.'
      : '';
  const cited = result.hypotheses.map((h) =>
    h.citation ? '[' + linkLabel(h.citation) + '](<' + destination(h.url) + '>)' : literal(h.statement)
  );
  const premises = result.hypotheses.map((h, i) =>
    h.citation ? literalParagraphs(h.statement) + ' — ' + cited[i] : cited[i]
  );
  const inventory = [
    '| Statement | Status | Lean declaration |',
    '| --- | --- | --- |',
    '| Checked conclusion | ' +
      (cited.length ? 'Formalized under cited hypothesis' : 'Formalized') +
      ' | ' +
      (facts.mainDeclaration.includes('|')
        ? Array.from(facts.mainDeclaration, (char) => '&#' + char.codePointAt(0) + ';').join('')
        : identifier(facts.mainDeclaration)) +
      ' |',
  ].join('\n');
  const literature = new Map<string, string>();
  for (const paper of evidence.literature ?? []) {
    if (paper.url === question.url || result.hypotheses.some((h) => h.url === paper.url)) continue;
    const label = [...(paper.authors ?? []), paper.title, paper.year].filter(Boolean).join(', ');
    const existing = literature.get(paper.url);
    if (existing === undefined || label.length > existing.length) literature.set(paper.url, label);
  }
  const mathWithScope = [
    draft?.body[0],
    ...(recordComparison.length ? ['### Standing record', ...recordComparison] : []),
    inventory,
    checkedConclusionAnchor,
    '### What Lean checks',
    result.checked
      ? literalParagraphs(result.checked)
      : leanSourceBlock(proof.statement).replace(/^(`+)lean/u, '$1text'),
    scope.kind === 'partial' || claim.outcome === 'partial' ? 'Partial answer.' : '',
    publicationResultScopeNote(scope),
    ...(result.omissions.length
      ? ['### Outside the Lean statement', ...result.omissions.map(({ claim }) => literalParagraphs(claim))]
      : []),
    ...(premises.length ? ['### Cited published theorems', ...premises] : []),
    ...(evidence.informalCitations?.length
      ? [
          '### References cited in the reviewed informal proof',
          'These locators come from the archived informal argument. They are not additional checked Lean hypotheses or independent attestations of the cited theorems.',
          // Readers see each locator at each destination once, under its first label.
          // Recorded sources keep the per-file list with every original label.
          [
            ...evidence.informalCitations
              .reduce(
                (lines, ref) =>
                  lines.has(JSON.stringify([ref.url, ref.locator]))
                    ? lines
                    : lines.set(
                        JSON.stringify([ref.url, ref.locator]),
                        '- [' + linkLabel(ref.label) + '](<' + destination(ref.url) + '>)'
                      ),
                new Map<string, string>()
              )
              .values(),
          ].join('\n'),
        ]
      : []),

    ...(question.assumptions ? ['### Original question assumptions', literalParagraphs(question.assumptions)] : []),
  ]
    .filter(Boolean)
    .join('\n\n');
  // Scope review may admit surrounding prose, but cannot create an independently
  // attested mathematical headline. Keep the exact target identity and linked
  // checked conclusion, especially when premises and exclusions are separate.
  const title = result.title;
  const toolchainReceipt = proof.verifiedPlatform
    ? 'Verified on ' +
      proof.verifiedPlatform +
      ' with Lean ' +
      identifier(proof.leanVersion) +
      ' and Mathlib revision ' +
      identifier(proof.mathlibRevision) +
      '.'
    : null;
  const announce =
    [
      '# ' + literal(title),
      draft?.definitions,
      '**By ' + literal(author) + ', with AI assistance in proof development and formalization.**',
      '> [' +
        result.status +
        '](' +
        checkedConclusionLink +
        ')' +
        (result.fidelityNote ? ' ' + literal(result.fidelityNote) : ''),
      draft?.intro,
      poser ? literal(poser) : '',
      credit ? literalParagraphs(credit) : '',
      sources,
      '[Readable proof](PROOF.md) · [Main Lean theorem](' +
        declarationLink +
        ') · [Restatement](Verification.lean) · [Verification report](VERIFICATION_REPORT.md) · [Provenance](PROVENANCE.md) · [Prior art](PRIOR_ART.md) · [Citation](CITATION.cff)',
      '## ' + announcementSections[0],
      mathWithScope,
      '## ' + announcementSections[1],
      draft?.body[1] ?? 'See the [proof and its mathematical outline](PROOF.md).',
      ...(draft?.body[2] ? ['### Encoding notes', draft.body[2]] : []),
      '## ' + announcementSections[2],
      recordedAxioms + axiomNote,
      nativeNote,
      witness,
      'A model reviewed whether the Lean statement expresses the original question. Compare the checked Lean statement and its hypotheses with ' +
        citation +
        '. Lean checks the formal proof; this comparison is a separate judgment.',
      '## ' + announcementSections[3],
      proof.verifiedPlatform === 'macOS arm64' &&
        'The passing receipt records the Mac check. The Linux scripts let readers test reproduction on Linux x86-64.',
      'From the repository root on Linux x86-64, follow [REPRODUCE.md](REPRODUCE.md) and run:',
      publicationReproductionCommands,
      toolchainReceipt,
      '| Component | Pin |\n| --- | --- |\n| Lean | ' +
        identifier(proof.leanVersion) +
        ' |\n| Mathlib | ' +
        identifier(proof.mathlibRevision) +
        ' |',
      '## ' + announcementSections[4],
      'The work was directed by ' + literal(author) + (author.endsWith('.') ? '' : '.'),
      draft?.body[3],
      '## ' + announcementSections[5],
      // go-v2.29: a publishable check's answer is always the contract's not-found headline; related work is said apart.
      noveltyHeadlineText.notFound +
        // A prior_partial label alone no longer establishes overlapping work: only a cited related source does.
        (novelty.verdict === 'prior_partial' && novelty.relatedWork
          ? ' The search found earlier work that overlaps part of this result.'
          : '') +
        ' The [prior-art review](PRIOR_ART.md) records the search on ' +
        novelty.checkedAt.slice(0, 10) +
        ' and its limits.',
      ...(literature.size
        ? [
            '### Publications discussed in the prior-art review',
            ...Array.from(literature, ([url, label]) => '[' + linkLabel(label) + '](<' + destination(url) + '>)'),
          ]
        : []),
      '## ' + announcementSections[6],
      'Released under the [Apache License 2.0](LICENSE).',
      literal(copyright),
      '## ' + announcementSections[7],
      expandedStatementLink(
        expandedStatementFile,
        proof.statement,
        proof.instancePlaceholders ? 'placeholders' : 'expanded'
      ),
      proof.restatementSignatureNameChecked && proof.restatementSignature
        ? 'Lean reported this signature for the [checked restatement](Verification.lean).'
        : proof.readableStatement
          ? 'From the [checked Lean source](Verification.lean):'
          : (proof.instancePlaceholders
              ? 'The approved type with instance placeholders is shown below.'
              : 'The approved expanded type is shown below.') +
            ' See the [checked restatement](Verification.lean) for the source.',
      leanSourceBlock(proof.readableStatement ?? proof.statement),
      draft?.tail,
    ]
      .filter(Boolean)
      .join('\n\n') + '\n';
  const report = [
    '## Checked declaration',
    ...(result.checked ? ['Checked conclusion: ' + literalParagraphs(result.checked)] : []),
    ...result.omissions.map((item) => 'Outside the Lean statement: ' + literalParagraphs(item.claim)),
    ...premises.map((premise) => 'Assuming: ' + premise),
    identifier(facts.mainDeclaration) +
      ' — [Lean declaration](' +
      declarationLink +
      ').' +
      (facts.importedSource ? ' [Local import wrapper](' + declarationFile + ').' : ''),
    'The [passing receipt](evidence/verification.json) records the exact elaborated type and the audit for each declaration.',
    recordedAxioms +
      ' ' +
      trust +
      (proof.usesNativeDecide && facts.mainUsesNative !== undefined
        ? facts.mainUsesNative
          ? ' The main theorem includes a native evaluation axiom.'
          : ' The main theorem has no recorded native evaluation axiom.'
        : ''),
    toolchainReceipt ??
      'Lean ' + literal(proof.leanVersion) + ' with Mathlib revision ' + literal(proof.mathlibRevision) + '.',
    ...(proof.verifiedPlatform === 'macOS arm64'
      ? [
          'The passing receipt records the Mac check. The reproduction scripts let readers test reproduction on Linux x86-64.',
        ]
      : []),
    '[Build log](evidence/build.log) · [Kernel replay log](evidence/kernel-check.log) · [Reproduction](REPRODUCE.md)',
  ].join('\n\n');
  const provenance = [
    ...(editorialReview
      ? [
          '## README scope review',
          {
            approved: 'The submitted README prose passed scope review against the approved verification.',
            rejected:
              'The authored README did not pass scope review. The README uses the recorded verification and source evidence.',
            unavailable:
              'The scope review was unavailable. The README uses the recorded verification and source evidence.',
          }[editorialReview],
        ]
      : []),
    '## Recorded sources',
    (question.record ? 'Standing record — ' : question.assertion ? 'Published assertion — ' : 'Original question — ') +
      recordedSource,
    ...(evidence.informalCitations?.length
      ? [
          '### Reviewed informal proof citations',
          ...evidence.informalCitations.map(
            (ref) => identifier(ref.path) + ': [' + linkLabel(ref.label) + '](<' + destination(ref.url) + '>)'
          ),
        ]
      : []),

    ...recordComparison,
    ...(question.assertion ? ['### Exact published assertion', literalParagraphs(question.assertion.statement)] : []),
    '## Historical solve record',
    literalParagraphs(facts.reviewedResult),
    ...(scope.covered ? [literalParagraphs(scope.covered)] : []),
    ...(scope.kind === 'partial' ? [literalParagraphs(scope.remaining)] : []),
    ...(scope.assumptions?.length ? ['Recorded assumptions', ...scope.assumptions.map(literalParagraphs)] : []),
    'Passing verification ' +
      literal(evidence.selection.verifyCheckId) +
      ' on ' +
      literal(verifiedAt.slice(0, 10)) +
      '. See the [original check references](evidence/verification.json) and [package inventory](PACKAGE_SHA256SUMS).',
  ].join('\n\n');
  const citationFile = parsePublicationCitation(documents['CITATION.cff']!);
  const rendered: Partial<Record<PublicationDocument, string>> = {
    ...documents,
    'CITATION.cff':
      JSON.stringify(
        {
          ...citationFile,
          ...(outreach.poserNames
            ? {
                message: ['If you use this Lean-checked result, please cite this repository.', poser, credit]
                  .filter(Boolean)
                  .join(' '),
              }
            : credit
              ? { message: citationFile.message + ' ' + credit }
              : {}),
          title: title.replace(/\s+/gu, ' ').trim(),
        },
        null,
        2
      ) + '\n',
    'README.md': withoutDanglingReadmeLinks(announce),
    'VERIFICATION_REPORT.md': publicationOpening(
      documents['VERIFICATION_REPORT.md'] ?? '',
      report,
      'Verification report'
    ),
    ...(outreach.searchLimits?.length &&
      documents['PRIOR_ART.md'] && {
        'PRIOR_ART.md': publicationOpening(
          documents['PRIOR_ART.md'],
          ['## Recorded search limits', ...outreach.searchLimits.map(literalParagraphs)].join('\n\n'),
          'Prior-art review'
        ),
      }),
    'PROVENANCE.md': publicationOpening(documents['PROVENANCE.md'] ?? '', provenance, 'Provenance'),
  };
  const readmeAnchors = publicationReadmeAnchors(rendered['README.md']!);
  for (const path of Object.keys(rendered) as PublicationDocument[]) {
    if (path !== 'README.md' && path !== 'REPRODUCE.md' && path.endsWith('.md') && rendered[path])
      rendered[path] = withoutDanglingReadmeLinks(rendered[path]!, readmeAnchors, path);
  }
  return rendered;
}
