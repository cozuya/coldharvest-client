import { breakRecordWorkType, type Candidate } from '@coldharvest/contracts/go-v2';
import { outputFixtures } from '@coldharvest/contracts/go-v2/fixtures';

type RecordCandidate = Extract<Candidate, { workType: typeof breakRecordWorkType }>;
const samples = outputFixtures();

export const recordLeanPlan = {
  statement: '∀ x : Fin 8, 12 ≤ x.val * x.val + 20 - 5 * x.val',
  method: 'Evaluate the polynomial with natural-number arithmetic at all eight inputs.',
  strictComparison: 'Prove 10 < 12 in Nat.',
};

export function recordCandidate(checkedAt = samples.novelty.retrieval.checkedAt): RecordCandidate {
  const original = samples.scout.outcome.candidates[0]!;
  const source = {
    url: 'https://doi.org/10.5555/installed-standing-record',
    sourceId: 'doi:10.5555/installed-standing-record',
    role: 'original' as const,
    title: 'Synthetic exact bounds',
    locator: 'Table 2, row 3',
  };
  const holders = ['Synthetic Record Holder'];
  const assumptions = 'Natural-number arithmetic for every x from 0 through 7.';
  return {
    ...original,
    workType: breakRecordWorkType,
    title: 'A finite quadratic bound',
    statement: 'Improve the universal lower bound on x*x + 20 - 5*x for x in Fin 8.',
    assumptions,
    resolutionCriteria: 'Establish a stricter lower bound with an exhaustive proof over the same domain.',
    successStandard: 'Prove a lower bound strictly greater than 10 for every input in Fin 8.',
    questionLocator: source.locator,
    sources: [source],
    canonicalSourceIds: [source.sourceId],
    authors: holders,
    documentedStatus: {
      status: 'standing',
      statement: 'Table 2 records a universal lower bound of 10 on this domain.',
      sources: [source],
      asOf: { precision: 'day', value: checkedAt.slice(0, 10) },
    },
    standingRecord: {
      problem: {
        family: 'Finite quadratic lower bound',
        parameters: [
          { name: 'domain size', value: '8' },
          { name: 'linear coefficient', value: '5' },
        ],
        domain: assumptions,
        constraints: 'The bound must hold for all eight inputs.',
        permittedMethods: 'Exhaustive finite arithmetic or a direct theorem.',
        metric: {
          quantity: 'Universal lower bound on x*x + 20 - 5*x',
          unit: 'dimensionless',
          direction: 'maximize',
          kind: 'lower_bound',
        },
      },
      baseline: {
        value: { numerator: '10', denominator: '1' },
        source,
        sourceVersion: 'First edition',
        sourceSnapshotSha256: null,
        holders,
      },
    },
  };
}

export function recordScreenOutput(
  candidate: RecordCandidate,
  binding: { targetVersionId: string | null; candidateSha256: string | null },
  checkedAt: string,
  leanEligible = true
) {
  const source = candidate.standingRecord.baseline.source;
  const comparison = candidate.documentedStatus.statement;
  return {
    ...samples.novelty,
    targetVersionId: binding.targetVersionId,
    retrieval: {
      ...samples.novelty.retrieval,
      checkedAt,
      sources: [{ ...source, retrievedAt: checkedAt, finding: comparison, matchesExactStatement: true }],
      materialLeads: [{ id: 'incumbent', source, access: 'full_text', disposition: 'does_not_resolve', comparison }],
    },
    standingRecordScreen: {
      candidateSha256: binding.candidateSha256,
      baseline: candidate.standingRecord.baseline,
      asOf: candidate.documentedStatus.asOf,
      status: 'standing',
      ...(leanEligible ? { leanEligible: true } : {}),
      leanPlan: leanEligible ? recordLeanPlan : null,
      strongerSource: null,
      strongerValue: null,
      rationale: 'Synthetic independent retrieval and assessment of the exact domain and finite theorem.',
    },
  };
}

export const coveringRecordCommit = '54ae2b69e0e3cee0abe389e621bf93b479d2b0d0';
export const coveringRecordWitnessDigest = '7dc7ab1e231dce3cde5cc1c6b35c4911f34145fd4dfe5d80f8ea26b235b27f8a';
export const coveringRecordLeanPlan = {
  statement: 'For increasing triples of columns in Fin 40 and symbols in Fin 3, some row in Fin 86 realizes the tuple.',
  method: 'Check the full coverage certificate on exactly the 86 submitted rows.',
  strictComparison: 'Conjoin full coverage with (86 : Nat) < 87.',
};

export function coveringRecordCandidate(checkedAt: string): RecordCandidate {
  const candidate = recordCandidate(checkedAt);
  const source = {
    url: 'https://doi.org/10.5281/zenodo.23787055',
    sourceId: 'doi:10.5281/zenodo.23787055',
    role: 'original' as const,
    title: 'Covering Arrays, version 1.0',
    locator: 'CA_87_3_40_3.txt',
  };
  const holders = ['Bai XunDi'];
  const constraints = 'Every ordered ternary tuple occurs in each increasing triple of columns.';
  return {
    ...candidate,
    title: 'Minimize the rows of CA(3,40,3)',
    statement: 'Improve the documented 87-row covering array of strength 3 with 40 columns and 3 symbols.',
    assumptions: constraints,
    resolutionCriteria: 'Give the full array and check all 266,760 column and tuple requirements.',
    successStandard: 'Give a valid CA(3,40,3) with strictly fewer than 87 rows.',
    questionLocator: source.locator,
    sources: [source],
    canonicalSourceIds: [source.sourceId],
    authors: holders,
    documentedStatus: {
      ...candidate.documentedStatus,
      statement: 'The located file lists a valid 87-row array at those parameters.',
      sources: [source],
    },
    standingRecord: {
      problem: {
        family: 'Covering array',
        parameters: [
          { name: 't', value: '3' },
          { name: 'k', value: '40' },
          { name: 'v', value: '3' },
        ],
        domain: 'Finite arrays with 40 columns and symbols in Fin 3.',
        constraints,
        permittedMethods: 'An explicit array and a checked proof of coverage for all triples.',
        metric: { quantity: 'Row count', unit: 'rows', direction: 'minimize', kind: 'construction' },
      },
      baseline: {
        value: { numerator: '87', denominator: '1' },
        source,
        sourceVersion: '1.0',
        sourceSnapshotSha256: '677f089f0d797eec1fcbe9b6ffabe81f665b1405a83b06ee151ca59913504158',
        holders,
      },
    },
  };
}
