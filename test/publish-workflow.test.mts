import { PublicationReferenceRefusal } from '../src/launch/publish/links.ts';
import { publicationIneligibilityText, publicationLaneSchema } from '@coldharvest/contracts/go-v2';
import { fixtureId, profileFixture } from '@coldharvest/contracts/go-v2/fixtures';
import {
  draftPrivacy,
  publicationAuthor,
  publicationAuthorStopUnconfirmed,
  savedPublicationAuthors,
} from '../src/launch/publish/author.ts';
import { legacyPublicationSpend, providerNatives } from './helpers/launch-native.mts';
import { verificationCommandLog } from '../src/launch/verification-runner.ts';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkRehype from 'remark-rehype';
import type { Element, ElementContent, Root, RootContent } from 'hast';
import { verificationScopeDetails } from '../src/launch/verify-output.ts';
import { publicationNovelty } from '../src/launch/publish/evidence.ts';
import { publicationCollectionEntry, printedCollectionCredit } from '../src/launch/publish/collection.ts';
import { publicationPoserAttribution, publicationPoserMaxLength } from '../src/launch/publish/poser.ts';
import { LOCAL_DEVELOPMENT, RELEASE_ORIGIN, releaseProfile } from '../src/profile.ts';
import { LaunchServiceError, type LaunchService } from '../src/launch/service.ts';
import { TransportError } from '../src/http.ts';
import {
  publicationElsewhereCopy,
  publicationRunNumber,
  publicationJournalInventory,
  publicationWorkflowUi,
  readPublicationSelector,
  resolvePublicationSelector,
  runPublicationCommand,
} from '../src/launch/publish/command.ts';
import { PassThrough } from 'node:stream';
import { publicationHeadline, suppliedFormalizationLines } from '../src/launch/publish/presentation.ts';
import { conciseSearchLimits, publicationReferences } from '../src/launch/publish/prior-art.ts';
import { savePublicationHandoff } from '../src/launch/publish/handoff.ts';
import { PublicationHandoffError, publicationRecordSchema } from '../src/launch/publish/record.ts';
import {
  announcementDraft,
  publicationAnswer,
  priorArtDraft,
  latexBackslashLoss,
  mathDelimiterUse,
  PublicationReadmeRuleError,
  previousPublicationMathInstruction,
  publicationMathInstruction,
  editorialPublicationReadmeOpening,
  previousPublicationReadmeOpening,
  publicationReadmeInstructions,
  withoutDanglingReadmeLinks,
  publicationReadmeAnchors,
} from '../src/launch/publish/readme.ts';
import { publicationRestatement } from '../src/launch/publish/restatement.ts';
import { publicationScanner } from '../src/launch/publish/privacy.ts';
import { reviewedProofCitations } from '../src/launch/publish/reviewed-proof.ts';
import { SavedReadmeReviewError } from '../src/launch/publish/scope-review.ts';
import { publicationManuscript } from './helpers/publication-announcement.mts';
import { EXIT } from '../src/exit-codes.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import type { PublicationGitHub } from '../src/launch/publish/github.ts';
import {
  publicationAttribution,
  publicationDocumentsForAuthor,
  publicationAuthorGuidance,
  publicationStandaloneGuidance,
  publicationRecoveryContexts,
  publicationCapMicrousd,
  publicationRoute,
  type PublicationModelRequest,
  type PublicationRoute,
  PublicationMeasuredError,
  PublicationStopError,
  suppliedFormalizationInstruction,
} from '../src/launch/publish/model.ts';
import { publicationAbout } from '../src/launch/publish/metadata.ts';
import { formatRetainedPublicationOutreach, publicationSearchSummary } from '../src/launch/publish/outreach.ts';
import { publicationDocuments, type PublicationSourceFile } from '../src/launch/publish/package.ts';
import {
  publicationWarning,
  publicationWarnings,
  runPublication,
  type PublicationAttempt,
  type PublicationEvidence,
  type PublicationRecord,
  type PublicationWorkflow,
} from '../src/launch/publish/workflow.ts';

const statement = 'theorem result : 1 = 1 := rfl';
const date = '2026-11-18';
const verifyFixture = '#!/bin/sh\nset -eu\ntest -s Verification.lean\ntest -s SOURCE_SHA256SUMS\ntest ! -e original\n';
const repo = 'https://github.com/synthetic-author/checked-result';
const authorName = 'Fixture Researcher';
const route: PublicationRoute = {
  role: 'publish',
  provider: 'openai',
  tier: 'frontier',
  model: 'fixture-frontier',
  effort: 'high',
  mode: 'subscription',
};

function publicationAttempt(): PublicationAttempt {
  return {
    id: 'attempt-a',
    target: 'CH-40',
    title: 'A scoped question',
    result: 'partial',
    latestVerification: { id: 'verify-a', passed: true, checkedAt: '2026-11-19T19:00:00.000Z' },
    latestNovelty: { id: 'novelty-a', verdict: 'inconclusive', checkedAt: date + 'T11:00:00.000Z' },
    earlierRepos: [],
  };
}

function source(path: string, value: string): PublicationSourceFile {
  return {
    path,
    sha256: createHash('sha256').update(value).digest('hex'),
    byteLength: Buffer.byteLength(value),
    async *open() {
      yield Buffer.from(value);
    },
  };
}

function evidence(): PublicationEvidence {
  const paper = 'Paper Author — paper-author@example.test';
  return {
    selection: { attemptId: 'attempt-a', verifyCheckId: 'verify-a', noveltyCheckId: 'novelty-a' },
    resultFacts: {
      reviewedResult: 'A graph refutes the proposed reduction.',
      mainDeclaration: 'Synthetic.result',
      declarationFile: 'Synthetic/Supporting.lean',
      axioms: [],
    },
    subjects: ['Graph Theory', 'Combinatorics', 'GRAPH THEORY', 'Algebra & Number Theory'],
    publicEvidence: ['2026-11-18. The archived novelty search was inconclusive.'],
    exclusions: { privateFileSha256: [], privateTexts: ['Private fixture observation'] },
    package: {
      checked: [
        source('Synthetic/Supporting.lean', '-- Exact checked bytes\r\n'),
        source('Verification.lean', statement),
        source('lake-manifest.json', '{}\n'),
        source('lakefile.toml', 'name = "Synthetic"\n'),
        source('lean-toolchain', 'leanprover/lean4:v4.35.0\n'),
        source('TOOLCHAIN.json', '{}\n'),
        source('evidence/build.log', 'Build passed.\n'),
        source('evidence/kernel-check.log', 'Replay passed.\n'),
        source('evidence/verification.json', '{}\n'),
      ],
      proof: {
        statement,
        declarations: ['Synthetic.result'],
        usesNativeDecide: false,
        leanVersion: '4.35.0',
        mathlibRevision: 'bbbbbbbb',
      },
      embedsThirdPartyMaterial: false,
    },
    outreach: {
      statementReview: 'A graph refutes the proposed reduction.',
      claim: {
        kind: 'counterexample',
        statement: 'There is a graph with no single-vertex reduction satisfying the bounds.',
        refutedStatement: 'The reduction property holds for every graph in the class.',
        scope: { kind: 'partial', remaining: 'Conjecture 40' },
      },
      papers: [{ text: paper, authors: [{ name: { start: 0, end: 12 }, contact: { start: 15, end: paper.length } }] }],
      question: { url: 'https://papers.example.test/v2#section-5', location: 'Section 5, Question 1' },
    },
  };
}

function modelOutput(request: { context: Pick<PublicationModelRequest['context'], 'author' | 'copyright'> }) {
  return {
    slug: 'checked-result',
    documents: {
      ...Object.fromEntries(publicationDocuments.map((name) => [name, 'Generated ' + name + '\n'])),
      LICENSE: 'Client supplies the license.',
      NOTICE: null,
      'CITATION.cff': JSON.stringify({
        'cff-version': '1.2.0',
        title: 'Author supplied an alternate title',
        message: 'Cite this repository.',
        authors: [{ 'family-names': request.context.author }],
      }),
      'verify.sh': verifyFixture,
      'README.md': publicationManuscript(
        'A synthetic proof',
        'There is a graph with no single-vertex reduction satisfying the bounds.',
        'Synthetic.result',
        request.context.copyright,
        date
      ),
    },
  };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'publication-workflow-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workParent = join(root, 'work');
  const recoveryParent = join(root, 'recovery');
  await mkdir(workParent);
  await mkdir(recoveryParent);
  const events: string[] = [];
  const lines: string[] = [];
  const drafts: string[] = [];
  const records: { attemptId: string; record: PublicationRecord }[] = [];
  const picks: { value: string; label: string; hint?: string }[][] = [];
  const requests: PublicationModelRequest[] = [];
  const staged = new Map<string, string>();
  const input = evidence();
  const controller = new AbortController();
  const account = { id: 123, login: 'synthetic-author', name: authorName, email: 'publisher@example.test' };
  const github: PublicationGitHub = {
    account,
    async checkPrerequisites() {},
    async confirmTopics() {},
    async publish(parent, checked, suggestedSlug, prompt, preflight) {
      events.push('git');
      assert.equal(parent, recoveryParent);
      const slug = await prompt({ initialValue: suggestedSlug, taken: false });
      if (!slug) return null;
      const destination = 'https://github.com/synthetic-author/' + slug;
      assert.ok(preflight);
      preflight.signal.throwIfAborted();
      const history = await preflight.validate(destination);
      assert.equal(typeof history, 'string');
      const recoveryPath = await mkdtemp(join(recoveryParent, 'publication-git-'));
      const recoveryHistory = join(recoveryPath, 'publication-history.json');
      await writeFile(recoveryHistory, history!, { mode: 0o600 });
      try {
        await preflight.checkCurrent?.();
      } catch (error) {
        await rm(recoveryHistory);
        throw error;
      }
      events.push('create');
      staged.clear();
      for (const name of await readdir(checked.root))
        if (name.endsWith('.md')) staged.set(name, await readFile(join(checked.root, name), 'utf8'));
      const verification = input.package.checked.find((file) => file.path === 'Verification.lean')!;
      assert.equal(
        createHash('sha256')
          .update(await readFile(join(checked.root, 'Verification.lean')))
          .digest('hex'),
        verification.sha256
      );
      assert.equal(
        await readFile(join(checked.root, 'Synthetic', 'Supporting.lean'), 'utf8'),
        '-- Exact checked bytes\r\n'
      );
      events.push('push');
      return {
        repo: destination,
        createdAt: '2026-11-20T00:00:00.000Z',
        commit: 'a'.repeat(40),
        visibilityAtCreation: 'private',
        githubRepositoryId: 100 + records.length,
        recoveryPath,
        async acknowledgeRecorded() {
          events.push('acknowledge');
          return null;
        },
      };
    },
  };
  const options: PublicationWorkflow = {
    commandName: 'ch',
    async reviewReadme() {
      return { verdict: 'approved', spendMicrousd: 0 };
    },
    async readAttempts() {
      return [publicationAttempt()];
    },
    async resolveRoute() {
      return publicationRoute('openai', [{ ...route, provider: 'anthropic', model: 'other-frontier' }, route]);
    },
    now: new Date('2026-11-20T12:00:00.000Z'),
    signal: controller.signal,
    workParent,
    recoveryParent,
    ui: {
      async choose(_message, choices, initial) {
        events.push('pick');
        picks.push([...choices]);
        return initial;
      },
      async line(message) {
        lines.push(message);
      },
      async confirm() {
        return true;
      },
    },
    async handoff(_, publication) {
      events.push('draft');
      assert.ok(publication.email);
      drafts.push(formatRetainedPublicationOutreach(publication.email));
    },
    async promptSlug({ initialValue }) {
      events.push('slug');
      return initialValue;
    },
    async connectGitHub() {
      events.push('login');
      return github;
    },
    async readEvidence(selection) {
      events.push('evidence');
      return { ...input, selection: input.selection.attemptId === selection.attemptId ? input.selection : selection };
    },
    async author(request, meter) {
      requests.push(request);
      return meter.request(3_000_000, async () => {
        events.push('model');
        return { output: modelOutput(request), spendMicrousd: 2_250_000 };
      });
    },
    certifyProof: async () => 'a'.repeat(64),
    runner: {
      async run(work, entry) {
        events.push('replay');
        assert.match(work, /publication-replay-/);
        assert.equal(entry, './verify.sh');
        assert.match(await readFile(join(work, entry), 'utf8'), /exec .+replay-lean\.sh/);
        // Exercise forwarding using a fixture replay in the already isolated temporary copy.
        await writeFile(join(work, 'scripts/replay-lean.sh'), verifyFixture);
        await promisify(execFile)(entry, [], { cwd: work });
        await writeFile(join(work, 'Verification.lean'), 'A replay-only mutation.');
        return { exitCode: 0 };
      },
    },
    async record(attemptId, record) {
      events.push('record');
      records.push({ attemptId, record });
    },
  };
  const stagedFiles = () => staged;
  return { options, input, github, events, lines, drafts, records, picks, requests, controller, stagedFiles };
}

test('publication drafts checked documents within the same cap for each dedicated provider and access mode', async (t) => {
  for (const provider of ['openai', 'anthropic'] as const) {
    for (const mode of ['api_key', 'subscription'] as const) {
      const issued = {
        role: 'publish',
        tier: 'publication',
        provider,
        mode,
        model: provider === 'openai' ? 'gpt-6.1-terra' : 'claude-sonnet-5-5',
        effort: 'medium',
      } as const;
      const { options, records, requests } = await fixture(t);
      options.resolveRoute = async () => publicationRoute(provider, [issued]);
      assert.equal(await runPublication(options), 0);
      assert.deepEqual(requests[0]?.route, issued);
      assert.equal(requests[0]?.maxSpendMicrousd, 15_000_000);
      assert.equal(records[0]?.record.model, issued.model);
      assert.equal(records[0]?.record.spendUsd, 2.25);
      assert.equal(records[0]?.record.noveltyCheckId, 'novelty-a');
    }
  }
  assert.deepEqual(publicationRoute(route.provider, [route]), route);
});

test('#192 W8f: a supplied formalization is published as checked; its README says no ColdHarvest model wrote it', async (t) => {
  const { options, input, github, requests } = await fixture(t);
  input.suppliedFormalization = { reviewer: 'Claude Opus 5.5', verdict: 'faithful' };
  const publish = github.publish.bind(github);
  let checkedReadme = '';
  github.publish = async (parent, checked, suggest, prompt, preflight) => {
    checkedReadme = await readFile(join(checked.root, 'README.md'), 'utf8');
    // The supplied files are packaged as checked.
    for (const file of ['Synthetic/Supporting.lean', 'Verification.lean'])
      assert.equal(
        await readFile(join(checked.root, file), 'utf8'),
        await (async () => {
          const chunks: Uint8Array[] = [];
          for await (const chunk of input.package.checked.find(({ path }) => path === file)!.open()) chunks.push(chunk);
          return Buffer.concat(chunks).toString('utf8');
        })()
      );
    return publish(parent, checked, suggest, prompt, preflight);
  };
  assert.equal(await runPublication(options), 0);
  assert.match(
    checkedReadme,
    /\*\*By .+, with AI assistance in proof development\. The Lean formalization was supplied, not written by a ColdHarvest model\.\*\*/
  );
  assert.doesNotMatch(checkedReadme, /proof development and formalization/);
  assert.match(
    checkedReadme,
    /Claude Opus 5\.5 reviewed whether the supplied Lean statement expresses the original question and found that it states the original question faithfully\./
  );
  assert.doesNotMatch(checkedReadme, /A model reviewed whether the Lean statement/);
  // The author is told, with the reviewer and verdict in its evidence.
  assert.ok(requests[0]!.instructions.includes(suppliedFormalizationInstruction));
  assert.deepEqual((requests[0]!.context as { suppliedFormalization?: unknown }).suppliedFormalization, {
    reviewer: 'Claude Opus 5.5',
    verdict: 'faithful',
  });
});

test('#192 W8f: each review verdict of a supplied formalization is said in the README', () => {
  const found = (verdict: NonNullable<PublicationEvidence['suppliedFormalization']>['verdict']) =>
    suppliedFormalizationLines({ reviewer: 'GPT-5.5', verdict }, 'A', '[the paper](<https://x.test>)')!.review;
  assert.match(found('weaker'), /found that it is weaker than the original question\./);
  assert.match(found('stronger'), /found that it is stronger than the original question\./);
  assert.match(found('different'), /found that it differs from the original question\./);
  assert.match(
    found(null),
    /^GPT-5\.5 reviewed the supplied Lean statement; no verdict on the original question is recorded\. Compare /
  );
  // A drafted formalization keeps the drafted lines.
  assert.equal(suppliedFormalizationLines(undefined, 'A', 'x'), null);
});

test('refutation publication links the edition and keeps a partial checked witness scoped', async (t) => {
  const { options, input, github, drafts, requests } = await fixture(t);
  const assertion = {
    statement: 'Every graph in the class admits the proposed reduction.',
    sourceVersion: 'Second edition',
  };
  input.outreach.question = { ...input.outreach.question, location: 'Theorem 3', assertion };
  input.outreach.claim.outcome = 'partial';
  input.outreach.claim.scope = {
    kind: 'partial',
    covered: 'The class of graphs admitted by the verified witness.',
    remaining: 'The rest of the published assertion falls outside this formalization.',
  };
  const publish = github.publish.bind(github);
  github.publish = async (parent, checked, suggest, prompt, preflight) => {
    const readme = await readFile(join(checked.root, 'README.md'), 'utf8');
    assert.match(readme, /Published assertion.*Theorem 3, Second edition/);
    assert.match(readme, /Partial answer/);
    assert.doesNotMatch(readme, /The rest of the published assertion falls outside/);
    const provenance = await readFile(join(checked.root, 'PROVENANCE.md'), 'utf8');
    assert.ok(provenance.includes(assertion.statement));
    assert.ok(readme.includes(input.package.proof.statement));
    return publish(parent, checked, suggest, prompt, preflight);
  };
  assert.equal(await runPublication(options), 0);
  assert.deepEqual(requests[0]!.context.originalQuestion.assertion, assertion);
  assert.match(requests[0]!.instructions.join('\n'), /exact published assertion/);
  assert.match(drafts[0]!, /Subject: Lean-checked result: A scoped question/);
  assert.match(drafts[0]!, /addresses only part of the original question/);
  assert.doesNotMatch(drafts[0]!, /Theorem 3|Second edition|Outside the checked scope/);
});

test('identical drafting text has separate recovery bindings for each selected check and authenticated account', async (t) => {
  const { options, github, input } = await fixture(t);
  const current = publicationAttempt();
  options.readAttempts = async () => [current];
  options.readEvidence = async (selection) => ({ ...input, selection });
  let account = { ...github.account };
  options.connectGitHub = async () => ({ ...github, account });
  const bindings: string[] = [];
  options.recoverAuthors = async function* (_request, binding) {
    bindings.push(binding);
  };
  options.ui.confirm = async () => false;
  const check = () => runPublication(options);
  await check();
  await check();
  assert.equal(bindings[0], bindings[1]);
  account = { ...account, id: account.id + 1 };
  await check();
  account = { ...github.account, login: 'second-author' };
  await check();
  account = github.account;
  current.latestNovelty = { ...current.latestNovelty!, id: 'novelty-b' };
  await check();
  current.latestNovelty = publicationAttempt().latestNovelty;
  current.latestVerification = { ...current.latestVerification!, id: 'verify-b' };
  await check();
  assert.equal(new Set(bindings.slice(1)).size, 5);
});

test('runs the independent workflow through clean replay, private push, history and exact copyable draft', async (t) => {
  const { options, events, lines, drafts, records, picks, requests } = await fixture(t);
  options.showPublished = true;
  options.readAttempts = async () => [
    { ...publicationAttempt(), earlierRepos: ['https://github.com/synthetic-author/earlier'] },
  ];
  assert.equal(await runPublication(options), 0);
  assert.deepEqual(events, [
    'pick',
    'login',
    'evidence',
    'model',
    'replay',
    'git',
    'slug',
    'create',
    'push',
    'record',
    'draft',
    'acknowledge',
  ]);
  assert.equal(picks[0]?.length, 1);
  assert.match(picks[0]?.[0]?.label ?? '', /CH-40.*A scoped question.*earlier/);
  assert.equal(picks[0]?.[0]?.hint, 'Verified 2026-11-19 · Novelty checked 2026-11-18');
  assert.match(lines.at(-1)!, /^Pushed https:\/\/github\.com\/synthetic-author\/.* · private · (?:\d+m )?\d+s$/);
  assert.deepEqual(lines.slice(0, -1), [
    publicationWarning,
    'The search was incomplete. Whether an earlier result covers the full claim remains open.',
    'Provider · OpenAI · fixture-frontier · subscription',
    'If this route hasn’t passed a check in the last hour, we run a small check first.',
    'Preparing the checked proof…',
    'Writing publication documents…',
    'Publication documents written',
    'Reviewing README scope…',
    'Checking publication package…',
    'Creating private repository…',
  ]);
  const request = requests[0]!;
  assert.deepEqual(request.route, route);
  assert.equal(request.maxSpendMicrousd, publicationCapMicrousd);
  assert.equal(request.context.author, authorName);
  assert.equal(request.context.title, 'A scoped question');
  assert.equal(request.context.target, 'CH-40');
  assert.equal(request.context.verifiedAt, '2026-11-19T19:00:00.000Z');
  assert.match(
    request.instructions.join(' '),
    /Return placeholders for REPRODUCE.md, scripts\/install-lean.sh, scripts\/fetch-deps.sh, scripts\/check-package.py, verify.sh and scripts\/audit.py/
  );
  assert.match(request.instructions.join(' '), /client inserts the exact source code/);
  assert.match(
    request.instructions.join(' '),
    /one bold sentence answering the question.*material qualifications.*[Dd]o not repeat them or draft a claim box/
  );
  assert.match(
    request.instructions.join(' '),
    /Under “The question and what is proved”.*display math.*client supplies the status table/i
  );
  assert.match(request.instructions.join(' '), /Under “Proof overview”.*top-level numbered list/);
  assert.match(request.instructions.join(' '), /self-contained argument.*difficult deductions/);
  assert.match(request.instructions.join(' '), /Never infer an original publication year/);
  assert.match(request.instructions.join(' '), /Omit drafting instructions/);
  assert.match(request.instructions.join(' '), /plain Markdown.*without raw HTML.*packaged paths/);
  assert.match(request.instructions.join(' '), /only keys are cff-version.*no other keys.*Omit all other CFF metadata/);
  assert.equal(request.context.copyright, 'Copyright 2026 Fixture Researcher.');
  for (const command of ['qquad', 'frac', 'theta'])
    assert.ok(request.instructions.some((line) => line.includes('\\\\' + command)));
  assert.ok(request.context.checked.some(({ path }) => path === 'Synthetic/Supporting.lean'));
  assert.ok(
    request.context.sourceEvidence?.included.some(
      ({ path, text }) => path === 'Synthetic/Supporting.lean' && text === '-- Exact checked bytes\r\n'
    )
  );
  assert.ok(!request.context.sourceEvidence?.included.some(({ path }) => path === 'Verification.lean'));
  assert.ok(!request.context.sourceEvidence?.included.some(({ path }) => path.startsWith('evidence/')));
  const serialized = JSON.stringify(request);
  assert.doesNotMatch(serialized, /\.github\/|verify\.yml|\bworkflows?\b|GitHub Actions/iu);
  assert.doesNotMatch(serialized, /Private fixture observation|publisher@example|paper-author@example/);
  assert.match(serialized, /VERIFICATION_REPORT\.md/);
  assert.equal(records[0]?.attemptId, 'attempt-a');
  const record = records[0]!.record;
  assert.equal(record.repo, repo);
  assert.equal(record.verifyCheckId, 'verify-a');
  assert.equal(record.noveltyCheckId, 'novelty-a');
  assert.equal(record.visibilityAtCreation, 'private');
  assert.equal(record.provider, 'openai');
  assert.equal(record.model, 'fixture-frontier');
  assert.equal(record.spendUsd, 2.25);
  assert.match(record.email!.body, /addresses only part of the original question/);
  assert.doesNotMatch(record.email!.body, /Outside the checked scope/);
  assert.doesNotMatch(drafts[0] ?? '', /Gmail:|Mailto:|Compose links/);
  assert.match(drafts[0] ?? '', /Subject: Lean-checked result: A scoped question/);
  assert.deepEqual(await readdir(options.workParent), []);
});

test('#156 H2-1: a novelty check corrected after the list was read is chosen again, before anything is spent', async (t) => {
  const { options, events, requests } = await fixture(t);
  const chosen = publicationAttempt().latestNovelty!;
  const read = options.readEvidence;
  options.readEvidence = async (selection, signal) => ({
    ...(await read(selection, signal)),
    novelty: { ...chosen, headline: 'A corrected headline.' } as never,
  });
  await assert.rejects(runPublication(options), /novelty check was updated since the list was read/);
  assert.equal(requests.length, 0);
  assert(!events.includes('model'));
  // The same text as the list's goes on as before.
  const same = await fixture(t);
  const sameRead = same.options.readEvidence;
  same.options.readEvidence = async (selection, signal) => ({
    ...(await sameRead(selection, signal)),
    novelty: publicationAttempt().latestNovelty! as never,
  });
  assert.equal(await runPublication(same.options), 0);
  assert(same.events.includes('model'));
});

test('public navigation resolves only the selected owned result on ColdHarvest', async () => {
  const signal = new AbortController().signal;
  const release = releaseProfile(RELEASE_ORIGIN);
  const target = { own: true, attemptId: 'attempt-a', resultRevisionId: 'result-a', runNumber: 45 };
  let calls = 0;
  const service = {
    async call(method, _params, _body, _receipt, _signal, query) {
      calls++;
      assert.equal(method, 'findVerificationTarget');
      assert.deepEqual(query, { result: 'result-a' });
      return { target } as never;
    },
  } satisfies Pick<LaunchService, 'call'>;
  const resolve = (profile = release) =>
    publicationRunNumber(profile, service, 'receipt', signal, 'attempt-a', 'result-a');
  assert.equal(await resolve(LOCAL_DEVELOPMENT), null);
  assert.equal(await resolve(releaseProfile('https://preview.example.test')), null);
  assert.equal(calls, 0);
  assert.equal(await resolve(), 45);
  target.own = false;
  assert.equal(await resolve(), null);
  target.own = true;
  target.attemptId = 'other';
  assert.equal(await resolve(), null);
  target.attemptId = 'attempt-a';
  target.resultRevisionId = 'other';
  assert.equal(await resolve(), null);
  service.call = async () => {
    throw new LaunchServiceError('NOT_FOUND');
  };
  assert.equal(await resolve(), null);
  service.call = async () => {
    throw new TransportError('timeout');
  };
  assert.equal(await resolve(), null);
  service.call = async () => {
    throw new LaunchServiceError('AUTH_EXPIRED');
  };
  await assert.rejects(resolve(), { code: 'AUTH_EXPIRED' });
  await assert.rejects(
    publicationRunNumber(release, service, 'receipt', AbortSignal.abort(), 'attempt-a', 'result-a'),
    /abort/i
  );
});

for (const verdict of ['approved', 'rejected'] as const)
  test('a numbered collection entry leads with the reviewed result and a verified run link · ' + verdict, async (t) => {
    const { options, input, github, stagedFiles, records } = await fixture(t);
    const title = 'Example Notebook 12.34';
    const topic = 'The structure of finite groups';
    const lead = '**The assertion holds for every group of odd order.**';
    input.runNumber = 45;
    input.package.citationUrls = [input.outreach.question.url];
    input.outreach.collectionCredit = {
      collection: verdict === 'approved' ? 'The Example Notebook' : 'Example Notebook',
      entry: '12.34',
      posers: [],
      editors: ['A. Editor'],
    };
    input.outreach.question.assumptions = 'The group has odd order.';
    input.outreach.claim = { kind: 'proof', statement, scope: { kind: 'full' }, outcome: 'standard_met' };
    input.poserAttribution = { targetVersionId: 'version', names: ['B. Proposer'] };
    input.outreach.searchLimits = ['Only one report was returned.'];
    const headline =
      "Couldn't find any record of someone else doing this proof/solution on the internet.\n\nCouldn't check: no usable report came back from OpenAI.";
    options.readAttempts = async () => [
      {
        ...publicationAttempt(),
        result: 'standard_met',
        title,
        latestNovelty: { id: 'novelty-a', verdict: 'inconclusive', checkedAt: date + 'T11:00:00.000Z', headline },
      },
    ];
    options.author = (request, meter) =>
      meter.request(1, async () => {
        assert.doesNotMatch(JSON.stringify(request), /coldharvest\.io\/run\/45/);
        const output = modelOutput(request);
        output.documents['README.md'] = output.documents['README.md']
          .replace('# A synthetic proof', '# Topic: ' + topic)
          .replace(/^> [^\n]*\n\nThe source asks[^\n]*/mu, lead);
        if (verdict === 'approved')
          Object.assign(output.documents, {
            'PRIOR_ART.md':
              '## Comparison with the checked claim\n\nExample contrast.\n\n## Search record\n\n' + headline,
          });
        return { output, spendMicrousd: 1 };
      });
    options.reviewReadme = async (review) => {
      const candidate = (review.candidate as { readme: string }).readme;
      assert.ok(candidate.startsWith('# ' + title + ' — ' + topic + '\n'));
      assert.ok(candidate.includes(lead));
      assert.deepEqual((review.candidate as { outreachQuotes: object }).outreachQuotes, { answer: lead.slice(2, -2) });
      return { verdict, spendMicrousd: 0 };
    };
    const publish = github.publish.bind(github);
    github.publish = async (...args) => {
      const description = args[4]?.about?.description ?? '';
      assert.match(description, /A Lean-checked proof for Example Notebook 12\.34/);
      assert.match(description, /exact hypotheses/);
      assert.ok(!description.includes(topic));
      const citation = JSON.parse(await readFile(join(args[1].root, 'CITATION.cff'), 'utf8'));
      assert.equal(citation.title, title + (verdict === 'approved' ? ' — ' + topic : ''));
      assert.ok((await readFile(join(args[1].root, 'evidence/novelty.txt'), 'utf8')).includes(headline));
      return publish(...args);
    };
    assert.equal(await runPublication(options), 0);
    const readme = stagedFiles().get('README.md')!;
    assert.equal(readme.includes(topic), verdict === 'approved');
    assert.equal(readme.includes(lead), verdict === 'approved');
    assert.ok(readme.includes('[ColdHarvest run #45](https://coldharvest.io/run/45)'));
    assert.match(readme, /Problem proposed by B\. Proposer.*Collection edited by A\. Editor/);
    assert.ok(readme.includes('The group has odd order.'));
    assert.match(readme, /The search was incomplete\./);
    const email = records[0]!.record.email!;
    assert.equal(email.addressGuide, 'proposer');
    assert.equal(email.body.includes(lead.slice(2, -2)), verdict === 'approved');
    assert.ok(email.body.includes('https://coldharvest.io/run/45'));
    assert.doesNotMatch(email.body, /^Lean-checked$/mu);
    assert.ok(stagedFiles().get('PRIOR_ART.md')!.includes(headline.split('\n')[0]!));
    assert.doesNotMatch(stagedFiles().get('PRIOR_ART.md')!, /Couldn't check:/);
    assert.equal(
      stagedFiles()
        .get('PRIOR_ART.md')!
        .match(/^## Search record$/gmu)?.length,
      1
    );
    assert.ok(stagedFiles().get('PRIOR_ART.md')!.includes('- Only one report was returned.'));
    assert.match(stagedFiles().get('REPRODUCE.md')!, /## 1\. Check the host[\s\S]*## 3\. Interpret the result/);
  });

const priorPreprint = {
  title:
    'Partial Answers to Kourovka Problems 11.18 and 17.80: Infinite Groups G(a,b) and Their Two-Dimensional Images',
  authors: ['Alper Ferudun'],
  year: 2026,
  url: 'https://papers.example.test/full.pdf',
};
const suppliedDOI = {
  ...priorPreprint,
  title: 'Zenodo preprint on Kourovka Problems 11.18 and 17.80 (participant-supplied DOI)',
  url: 'https://doi.org/10.5281/zenodo.23557947',
};

test('publication references prefer a DOI then a publisher without conflating ambiguous titles or authors', () => {
  const title = 'On n-Engel pairs';
  const copy = { title, authors: ['S. G. Quek', 'K. B. Wong'], year: 2014, url: 'https://arxiv.org/abs/1234.56789' };
  const publisher = {
    ...copy,
    title: 'ON N–ENGEL PAIRS.',
    authors: ['S.G. Quek', 'K.B. Wong'],
    url: 'https://link.springer.com/article/1',
  };
  const doi = { ...copy, url: 'https://dx.doi.org/10.1000/abc' };
  const urls = (papers: NonNullable<PublicationEvidence['literature']>) =>
    publicationReferences(papers, []).map(({ url }) => url);
  assert.deepEqual(urls([copy, publisher]), [publisher.url]);
  assert.deepEqual(urls([publisher, doi, copy]), [doi.url]);
  assert.deepEqual(urls([{ ...doi, authors: null, year: null }, copy, doi]), [doi.url]);
  assert.deepEqual(urls([copy, { ...publisher, year: null }]), [copy.url, publisher.url]);
  assert.deepEqual(
    urls([
      { ...copy, title: 'Growth of n!' },
      { ...publisher, title: 'Growth of n' },
    ]),
    [copy.url, publisher.url]
  );
  assert.deepEqual(urls([copy, { ...publisher, year: 2016 }]), [copy.url, publisher.url]);
  assert.deepEqual(urls([copy, { ...publisher, authors: ['K. B. Wong'] }]), [copy.url, publisher.url]);
  assert.deepEqual(urls([copy, { ...publisher, authors: null }]), [copy.url, publisher.url]);
  const other = {
    ...priorPreprint,
    title: 'A note on Kourovka Problems 11.18 and 17.80',
    url: 'https://papers.example.test/other',
  };
  assert.deepEqual(urls([priorPreprint, other, suppliedDOI]), [priorPreprint.url, other.url, suppliedDOI.url]);
  assert.deepEqual(urls([priorPreprint, { ...suppliedDOI, title: 'Unrelated preprint' }]), [
    priorPreprint.url,
    suppliedDOI.url,
  ]);
  assert.deepEqual(urls([suppliedDOI, priorPreprint]), [suppliedDOI.url]);
  const cited = (url: string, original: string) => publicationReferences([{ ...copy, url }], [original]).length;
  const site = 'https://papers.example.test/';
  assert.equal(cited(site + '#code=review', site + '#code=original'), 1);
  assert.equal(cited(site + '?v=2', site + '?v=3'), 1);
  assert.equal(cited(site + '#page=2', site), 0);
  assert.equal(cited('https://arxiv.org/pdf/1401.0300', 'https://arxiv.org/abs/1401.0300'), 0);
  assert.equal(cited('https://arxiv.org/pdf/1401.0300v48', 'https://arxiv.org/abs/1401.0300'), 1);
});

test('outreach quotes keep a whole qualified answer or leave it out', () => {
  const attribution = publicationAttribution('Fixture', 2026);
  const base = modelOutput({ context: attribution }).documents['README.md'];
  const answer = (text: string) =>
    publicationAnswer(
      announcementDraft(
        base.replace(/^> [^\n]*\n\nThe source asks[^\n]*/mu, () => '**' + text + '** Further explanation.'),
        attribution.copyright
      )
    );
  const exact = 'For all $i \\geq 2$, the bound holds under the stated hypothesis.';
  assert.equal(answer(exact), exact);
  for (const text of [
    'I solved this.',
    'The result holds. Please reply to me.',
    'The result holds\nin one case.',
    'The result holds [here](https://papers.example.org).',
    'The result holds under [the earlier hypothesis][h].',
    'A'.repeat(440) + '.',
    'Yes',
  ])
    assert.equal(answer(text), undefined, text);
  const record = "Couldn't find a record.\n\nCouldn't check: incomplete.";
  const section = '## Comparison with the checked claim\n\nThe earlier paper covered one case.';
  const draft = priorArtDraft(section + '\n\n' + record, record);
  assert.equal(draft.body, 'The earlier paper covered one case.');
  assert.equal(draft.summary, draft.body);
  const linked = 'A result of [Smith][paper] covers one case[^1].';
  const definitions = '[paper]: https://doi.org/10.1000/example\n\n[^1]: Only under the extra condition.';
  const retained = priorArtDraft(
    '# Prior art\n\n## Comparison with the checked claim\n\n' +
      linked +
      '\n\n## Search record\n\n' +
      record +
      '\n\n' +
      definitions,
    record
  );
  assert.equal(retained.body, linked + '\n\n' + definitions);
  assert.equal(retained.summary, undefined);
});

test('an omitted author search section still passes through the original link and private file gates', async (t) => {
  const { options, input, events } = await fixture(t);
  let note = '[Other paper](https://papers.example.test/unrecorded)';
  const prior = () => '## Comparison with the checked claim\n\nSee the paper.\n\n## Search record\n\n' + note;
  input.package.citationUrls = [input.outreach.question.url];
  options.reviewReadme = async () => assert.fail('must stop before editorial review');
  options.author = (request, meter) =>
    meter.request(1, async () => {
      const output = modelOutput(request);
      Object.assign(output.documents, { 'PRIOR_ART.md': prior() });
      return { output, spendMicrousd: 1 };
    });
  await assert.rejects(runPublication(options), /PRIOR_ART.md contains a citation outside/);
  note = 'Private file bytes.';
  input.exclusions.privateFileSha256 = [createHash('sha256').update(prior()).digest('hex')];
  await assert.rejects(runPublication(options), /private material/);
  assert.ok(!events.includes('git') && !events.includes('replay'));
});

for (const verdict of ['approved', 'rejected', 'unavailable', 'quotes-withheld'] as const)
  test('CH-55532: one comparison and search record, evidence and owner-only address help · ' + verdict, async (t) => {
    const { options, input, records, github, stagedFiles, lines } = await fixture(t);
    const answer = 'For every integer n ≥ 3 the commutator has infinite order.';
    const comparison = 'Ferudun (2026) established infiniteness in seven divisibility families.';
    const explanation = 'The checked claim covers every period at least three.';
    const title = 'Kourovka Notebook 17.80';
    const headline = "Couldn't find any record of someone else doing this proof/solution on the internet.";
    const note = "Couldn't check: I read 11.18 but could not locate the other entry.";
    const raw = [headline, '', 'Related work:', '- Related work. ' + priorPreprint.url, '', note, note].join('\n');
    const source = 'https://arxiv.org/abs/1401.0300';
    const journal = {
      title: 'On the existence of Engel pairs in certain linear groups',
      year: 2016,
      authors: ['S. G. Quek', 'K. B. Wong', 'P. C. Wong'],
      url: 'https://research.monash.edu/en/publications/engel',
    };
    const earlier = {
      ...journal,
      title: 'On n-Engel pair satisfying certain conditions',
      year: 2014,
      url: 'https://research.monash.edu/en/publications/pair',
    };
    input.runNumber = 45;
    input.literature = [
      priorPreprint,
      { ...priorPreprint, url: 'https://papers.example.test/author-page' },
      suppliedDOI,
      { ...journal, url: 'https://www.semanticscholar.org/paper/engel' },
      journal,
      { ...earlier, url: 'https://www.researchgate.net/publication/pair' },
      earlier,
    ];
    input.package.citationUrls = [source, ...input.literature.map(({ url }) => url)];
    input.outreach.question.url = source;
    input.outreach.claim = { kind: 'proof', statement, scope: { kind: 'full' }, outcome: 'standard_met' };
    input.outreach.papers = [{ text: 'Notebook Editor', authors: [{ name: { start: 0, end: 15 } }] }];
    input.outreach.searchLimits = [
      'One or more searches accessed a source only through abstracts.',
      'One or more searches accessed a source only through snippets.',
      'One or more searches could not access a source.',
      'A paywall limited access to a source.',
      'Part of the search could not be completed.',
      'Direct lookups were rate-limited for OpenAlex.',
      'Direct lookups were rate-limited for Semantic Scholar.',
      'Mathlib had local archive inspection limits.',
    ];
    input.selection = { ...input.selection, verifyCheckId: fixtureId(11), noveltyCheckId: fixtureId(12) };
    options.readAttempts = async () => [
      {
        ...publicationAttempt(),
        result: 'standard_met',
        title,
        latestVerification: { ...publicationAttempt().latestVerification!, id: input.selection.verifyCheckId },
        latestNovelty: {
          id: input.selection.noveltyCheckId,
          checkedAt: date + 'T11:00:00.000Z',
          verdict: 'prior_partial',
          headline: raw,
          relatedWork: priorPreprint.title,
          distinction: 'partial progress',
          paperLimit: 'Only an abstract was available for the requested DOI.',
        },
      },
    ];
    options.author = (request, meter) =>
      meter.request(1, async () => {
        const output = modelOutput(request);
        output.documents['README.md'] = output.documents['README.md'].replace(
          /^> [^\n]*\n\nThe source asks[^\n]*/mu,
          '**' + answer + '** The proof uses a presentation.'
        );
        const section = '## Comparison with the checked claim\n\n' + comparison + '\n\n' + explanation;
        const record = '## Search record\n\n> ' + raw.replaceAll('\n', '\n> ');
        Object.assign(output.documents, {
          'PRIOR_ART.md':
            '# Prior art\n\n' + (verdict === 'approved' ? record + '\n\n' + section : section + '\n\n' + record),
        });
        return { output, spendMicrousd: 1 };
      });
    options.reviewReadme = async ({ candidate }) => {
      const review = candidate as { outreachQuotes: object; readme: string };
      assert.deepEqual(review.outreachQuotes, { answer, comparison });
      assert.ok(review.readme.includes(answer) && review.readme.includes(comparison));
      // 0.1.14: the README passed and only its quotes did not.
      return verdict === 'quotes-withheld'
        ? { verdict: 'approved', quotesWithheld: true, spendMicrousd: 0 }
        : { verdict, spendMicrousd: 0 };
    };
    const publish = github.publish.bind(github);
    github.publish = async (...args) => {
      const root = args[1].root;
      const evidence = await readFile(join(root, 'evidence/novelty.txt'), 'utf8');
      assert.ok(evidence.includes(raw));
      assert.ok(evidence.includes(priorPreprint.title + '\npartial progress'));
      for (const { url } of input.literature!) assert.ok(evidence.includes(url), url);
      const manifest = await readFile(join(root, 'PACKAGE_SHA256SUMS'), 'utf8');
      assert.ok(manifest.includes(createHash('sha256').update(evidence).digest('hex') + '  evidence/novelty.txt'));
      assert.doesNotMatch(await readFile(join(root, 'SOURCE_SHA256SUMS'), 'utf8'), /novelty\.txt/u);
      return publish(...args);
    };
    assert.equal(await runPublication(options), 0);
    const readme = stagedFiles().get('README.md')!;
    const prior = stagedFiles().get('PRIOR_ART.md')!;
    for (const display of [readme, prior]) {
      assert.equal(display.split(priorPreprint.title).length, 2);
      assert.equal(display.split(suppliedDOI.url).length, 2);
      assert.equal(display.split(journal.url).length, 2);
      assert.equal(display.split(earlier.url).length, 2);
      assert.doesNotMatch(
        display,
        /author-page|full\.pdf|researchgate|semanticscholar|Couldn't check|I read 11\.18|One or more searches/
      );
    }
    assert.ok(
      prior.startsWith('# Prior art\n\n## Comparison with the checked claim\n\n' + comparison + '\n\n' + explanation)
    );
    assert.ok(prior.includes('no earlier complete proof') && prior.includes(headline));
    assert.doesNotMatch(prior, /found partial results|full search record/iu);
    assert.match(prior, /flagged related work/);
    assert.match(prior, /inaccessible.*paywall.*could not be completed/);
    assert.equal(prior.match(/^## Search record$/gmu)?.length, 1);
    assert.match(prior, /Rate limits affected OpenAlex and Semantic Scholar\./);
    assert.match(prior, /1 reviewer note\b/);
    assert.match(prior, /evidence\/novelty\.txt/);
    const record = publicationRecordSchema.parse(records[0]!.record);
    const email = record.email!;
    assert.deepEqual(email.to, [{ name: 'Notebook Editor', email: null }]);
    assert.equal(email.addressGuide, 'kourovka');
    assert.match(email.body, /https:\/\/coldharvest\.io\/run\/45\b/);
    assert.doesNotMatch(email.body, /^Lean-checked$|correspondence note|#page=2/mu);
    assert.equal(email.body.includes('“' + answer + '”'), verdict === 'approved');
    assert.equal(email.body.includes('“' + comparison + '”'), verdict === 'approved');
    if (verdict === 'approved') assert.doesNotMatch(email.body, /related or weaker prior work/);
    assert.match(email.body, /I make no claim of priority/);
    assert.equal(readme.includes(comparison), verdict === 'approved' || verdict === 'quotes-withheld');
    assert.equal(
      lines.some(
        (line) =>
          line.startsWith('The README passed scope review, but its quoted sentences did not:') &&
          line.endsWith('The email draft quotes no README sentence.')
      ),
      verdict === 'quotes-withheld'
    );
    assert.ok(email.body.endsWith('Best regards,\n' + authorName));
    const root = await mkdtemp(join(tmpdir(), 'publication-address-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const step of ['new', 'reopen']) {
      const lines: string[] = [];
      await savePublicationHandoff(
        root,
        {
          async line(text) {
            lines.push(text);
          },
          async path() {},
        },
        record
      );
      assert.match(lines.join('\n'), /Kourovka editors.*1401\.0300#page=2/, step);
    }
  });

test('outreach-only metadata preserves every byte of the existing paid authoring request', async (t) => {
  const before = await fixture(t);
  const after = await fixture(t);
  const secondary = 'https://doi.org/10.1000/secondary';
  for (const { input } of [before, after]) {
    input.recordedCitations = { urls: [secondary], originals: [{ url: secondary, title: 'The original paper' }] };
  }
  before.input.outreach.sourceCitations = [secondary];
  after.input.outreach.sourceCitations = [];
  after.input.outreach.paperTitle = 'Different byline lookup metadata';
  before.input.package.citationUrls = [
    before.input.outreach.question.url,
    secondary,
    'https://example.org/resolved-secondary',
  ];
  after.input.package.citationUrls = [after.input.outreach.question.url, secondary];
  after.input.outreach.searchLimits = ['Only abstracts were available.'];
  const runner = after.options.runner;
  after.options.runner = {
    async run(work, entry, signal) {
      assert.match(
        await readFile(join(work, 'PRIOR_ART.md'), 'utf8'),
        /## Search limits\s+- Only abstracts were available/
      );
      return runner.run(work, entry, signal);
    },
  };
  assert.equal(await runPublication(before.options), 0);
  assert.equal(await runPublication(after.options), 0);
  assert.deepEqual(after.requests[0]!.context.originalQuestion, before.requests[0]!.context.originalQuestion);
  assert.equal(JSON.stringify(after.requests[0]), JSON.stringify(before.requests[0]));
  assert.doesNotMatch(after.records[0]!.record.email!.body, /Only abstracts were available/);
});

test('About keeps a complete result with its qualifiers or names the checked topic and points to the statement', () => {
  const claim = {
    kind: 'proof',
    statement: 'True',
    scope: { kind: 'full', covered: 'Only finite planar graphs.' },
  } as const;
  const result = {
    reviewedResult: 'Every graph admits this coloring.',
    title: 'Graph coloring',
    claim,
    statementReview: 'Every graph admits this coloring. Only finite planar graphs.',
  };
  const about = publicationAbout(result, true, []).description;
  assert.match(about, /Every graph admits this coloring.*Only finite planar graphs/);
  const long = publicationAbout(
    { ...result, reviewedResult: 'Only for ' + 'bounded weights and '.repeat(60) + 'finite planar graphs.' },
    true,
    []
  ).description;
  assert.ok(long.length <= 350);
  assert.match(long, /Graph coloring.*formal statement.*Native evaluation/);
  assert.doesNotMatch(long, /bounded weights|Only finite planar graphs/);
  const condition = 'The graph is planar.';
  const qualified = {
    ...result,
    statementReview: result.reviewedResult + ' ' + condition,
    claim: {
      ...claim,
      scope: { ...claim.scope, covered: 'Every graph admits this coloring.', assumptions: [condition] },
    },
  };
  assert.match(
    publicationAbout(qualified, false, []).description,
    /Every graph admits this coloring.*The graph is planar/
  );
  const overflow = publicationAbout(
    { ...qualified, reviewedResult: result.reviewedResult.repeat(14) },
    true,
    []
  ).description;
  assert.doesNotMatch(overflow, /Every graph|The graph is planar/);
  assert.match(overflow, /Graph coloring.*formal statement.*Scope: full.*Native evaluation/);
  const stale = 'Still awaiting verification.';
  const unconfirmed = publicationAbout(
    {
      ...qualified,
      reviewedResult: stale,
      claim: { ...claim, scope: { ...claim.scope, covered: stale, assumptions: [stale] } },
    },
    false,
    []
  ).description;
  assert.doesNotMatch(unconfirmed, /awaiting verification/);
});

test('the private repository receives the scoped result and deduplicated subject topics from the selected check', async (t) => {
  const { options, github } = await fixture(t);
  const publish = github.publish;
  let set = 0;
  github.publish = async (...args) => {
    assert.deepEqual(args[4]?.about, {
      description:
        'Lean-checked. Partial answer. Target: CH-40: A scoped question. See the checked statement for the result and its hypotheses.',
      topics: ['lean4', 'mathlib', 'formal-proof', 'graph-theory', 'combinatorics', 'algebra-number-theory'],
    });
    return publish(...args);
  };
  github.confirmTopics = async (pushed, topics) => {
    assert.equal(pushed.repo, repo);
    assert.equal(pushed.githubRepositoryId, 100);
    assert.deepEqual(topics, [
      'lean4',
      'mathlib',
      'formal-proof',
      'graph-theory',
      'combinatorics',
      'algebra-number-theory',
    ]);
    set++;
  };
  assert.equal(await runPublication(options), 0);
  assert.equal(set, 1);
});

test('presents only the eligible latest verification and novelty combinations', async (t) => {
  const { options, picks, events } = await fixture(t);
  const attempt = publicationAttempt();
  const prior = {
    id: 'novelty-a',
    verdict: 'prior_partial' as const,
    checkedAt: date,
    relatedWork: 'Earlier work.',
    distinction: 'A distinct claim.',
  };
  options.readAttempts = async () => [
    { ...attempt, id: 'inconclusive' },
    { ...attempt, id: 'no-prior', latestNovelty: { id: 'novelty-a', checkedAt: date, verdict: 'no_prior_found' } },
    { ...attempt, id: 'standard', result: 'standard_met', latestNovelty: prior },
    { ...attempt, id: 'partial', latestNovelty: prior },
    { ...attempt, id: 'prior-found', latestNovelty: { id: 'novelty-a', checkedAt: date, verdict: 'prior_found' } },
    { ...attempt, id: 'missing-novelty', latestNovelty: null },
    { ...attempt, id: 'superseded', latestVerification: { id: 'verify-later', checkedAt: date, passed: false } },
  ];
  const choose = options.ui.choose;
  options.ui.choose = async (message, values, initial, signal) => {
    await choose(message, values, initial, signal);
    return null;
  };
  assert.equal(await runPublication(options), 2);
  assert.deepEqual(
    picks[0]?.map(({ value }) => value),
    ['inconclusive', 'no-prior', 'standard']
  );
  assert.deepEqual(events, ['pick']);
});

test('one recorded Lean pass with a known missing search offers its exact selector without guessing', async (t) => {
  const { options, events } = await fixture(t);
  const rows: string[] = [];
  const commands: unknown[] = [];
  const attempt = {
    ...publicationAttempt(),
    latestNovelty: null,
    localEvidenceAvailable: true,
    missingSearch: true,
  };
  options.ui.card = async (card) => {
    rows.push(card.title);
  };
  options.ui.outro = async (next) => {
    commands.push(next);
  };
  const reads: (string | undefined)[] = [];
  options.attemptSelector = async (id) => {
    assert.equal(id, attempt.id);
    return '1234abcd';
  };
  options.readAttempts = async (_, id) => {
    reads.push(id);
    // Older publications should not displace the one action that can unblock this result.
    return id
      ? [attempt]
      : [attempt, { ...publicationAttempt(), id: 'published', earlierRepos: ['https://github.com/example/earlier'] }];
  };
  assert.equal(await runPublication(options), EXIT.ok);
  assert.deepEqual(reads, [undefined, attempt.id]);
  assert.deepEqual(rows, ['CH-40 needs an earlier-work search']);
  assert.deepEqual(commands, [{ label: 'Search for earlier work on this result', command: 'ch novelty 1234abcd' }]);
  for (const attempts of [
    [attempt, { ...attempt, id: 'other' }],
    [{ ...attempt, localEvidenceAvailable: false }],
    [{ ...attempt, latestVerification: { ...attempt.latestVerification!, needsRecheck: true } }],
    [{ ...attempt, latestVerification: null }],
    [{ ...attempt, publicationBlock: 'Cannot publish here.' }],
    [{ ...attempt, missingSearch: false }],
    [{ ...attempt, latestNovelty: { id: 'prior', checkedAt: date, verdict: 'prior_found' as const } }],
  ]) {
    options.readAttempts = async () => attempts;
    assert.equal(await runPublication(options), EXIT.ok);
  }
  assert.equal(commands.length, 1);
  assert.deepEqual(events, []);
});

test('publish refreshes stale search history before suggesting another check', async (t) => {
  const { options, lines, events } = await fixture(t);
  const stale = { ...publicationAttempt(), latestNovelty: null, missingSearch: true, localEvidenceAvailable: true };
  const read: (string | undefined)[] = [];
  let picked = '';
  options.ui.card = async () => {
    assert.fail('No search should be suggested');
  };
  options.ui.outro = async () => {
    assert.fail('No further provider work should be offered');
  };
  options.ui.choose = async (_message, choices) => {
    picked = choices[0]!.value;
    return null;
  };
  options.readAttempts = async (_, id) => {
    read.push(id);
    return [id ? { ...publicationAttempt(), localEvidenceAvailable: true, missingSearch: false } : stale];
  };
  assert.equal(await runPublication(options), EXIT.usage);
  assert.deepEqual(read, [undefined, stale.id]);
  assert.equal(picked, stale.id);
  options.readAttempts = async (_, id) => {
    if (id) throw new Error('offline');
    return [stale];
  };
  assert.equal(await runPublication(options), EXIT.ok);
  assert.match(lines.at(-1)!, /Could not confirm.*ch sync/);
  assert.deepEqual(events, []);
});

test('a private push names the GitHub owner before confirmation and offers the draft after handoff', async (t) => {
  const { options, events, lines } = await fixture(t);
  const cards: string[] = [];
  options.ui.card = async (card) => {
    cards.push(JSON.stringify(card));
  };
  options.attemptSelector = async (id) => {
    assert.equal(id, 'attempt-a');
    return 'CH-40';
  };
  options.promptSlug = async ({ initialValue }) => {
    assert.match(cards.at(-1)!, /Documents ready.*GitHub owner.*synthetic-author.*Private/);
    assert.ok(!lines.includes('Creating private repository…'));
    return initialValue;
  };
  options.ui.outro = async (action) => {
    assert.equal(events.at(-1), 'acknowledge');
    events.push('reopen');
    assert.deepEqual(action, { label: 'Reopen the email draft', command: 'ch publish draft CH-40' });
  };
  assert.equal(await runPublication(options), EXIT.ok);
  assert.match(cards.at(-1)!, /Pushed to a private GitHub repository.*https:\/\/github.com\/synthetic-author/);
  assert.deepEqual(events.slice(-3), ['draft', 'acknowledge', 'reopen']);
});

test('no candidate explains both reasons without selection, login, evidence or a provider call', async (t) => {
  const { options, events, lines } = await fixture(t);
  const attempt = publicationAttempt();
  options.readAttempts = async () => [{ ...attempt, latestVerification: null }];
  assert.equal(await runPublication(options), 0);
  options.readAttempts = async () => [{ ...attempt, latestNovelty: null }];
  // #156 B5: the hint names the command this run was invoked by.
  options.commandName = 'npx coldharvest';
  assert.equal(await runPublication(options), 0);
  assert.deepEqual(events, []);
  assert.deepEqual(lines, [
    'Nothing to publish. No attempt has a passed verification. Run ch sync to refresh the local check history.',
    'Nothing to publish. No passed verification has a qualifying novelty check. Run npx coldharvest sync to refresh the local check history.',
  ]);
});

test('an unavailable source or unresolved push is excluded before authoring', async (t) => {
  const { options, events, lines } = await fixture(t);
  for (const publicationBlock of [
    'The checked project adopted external Lean source without recorded redistribution permission.',
    'A saved private repository for this attempt still has an unconfirmed push.',
  ]) {
    options.readAttempts = async () => [{ ...publicationAttempt(), publicationBlock }];
    assert.equal(await runPublication(options), 0);
    assert.equal(lines.at(-1), 'Nothing to publish. ' + publicationBlock);
  }
  assert.deepEqual(events, []);
});

test('an attempt solved on another machine names the folders to copy there, then sync and publish', async (t) => {
  const { options, events, lines } = await fixture(t);
  const block = 'This attempt was solved on another machine.';
  const elsewhereCopy = {
    folders: ['verification/account/verify-abc', 'verification/account/own/attempt'],
    stateRoot: '/state/coldharvest/release',
  };
  const target = publicationAttempt().target;
  // Another attempt's block is listed first; the heading is the reason the advice answers.
  options.readAttempts = async () => [
    { ...publicationAttempt(), id: 'other', publicationBlock: 'Reconcile its saved recovery files.' },
    { ...publicationAttempt(), publicationBlock: block, elsewhereCopy },
  ];
  assert.equal(await runPublication(options), 0);
  assert.deepEqual(lines, [
    'Nothing to publish. ' + block,
    'To publish from the machine that solved it, copy each folder below from this machine’s ColdHarvest state folder to the same place under that machine’s, keeping its permissions (for example with rsync -a). Every copied file and folder, and any folder you create above them there, must stay private to you: chmod 700 for folders and 600 for files.',
    'This machine’s ColdHarvest state folder: ' + elsewhereCopy.stateRoot,
    ...elsewhereCopy.folders.map((folder) => 'Folder for ' + target + ': ' + folder),
    'Then, on the machine that solved it, run',
    'ch sync',
    'and then',
    'ch publish --all',
  ]);
  // The installed command's adapter forwards the exact-path renderer, so the paths are shown verbatim.
  const shown: [string, string | undefined][] = [];
  const adapted = publicationWorkflowUi(
    {
      ...options.ui,
      path: async (value: string, label?: string) => {
        shown.push([value, label]);
      },
    },
    { env: {}, stdout: new PassThrough() as never }
  );
  lines.length = 0;
  assert.equal(await runPublication({ ...options, ui: adapted }), 0);
  assert.deepEqual(shown, [
    [elsewhereCopy.stateRoot, 'This machine’s ColdHarvest state folder:'],
    ...elsewhereCopy.folders.map((folder) => [folder, 'Folder for ' + target + ':'] as [string, string]),
  ]);
  assert.deepEqual(events, []);
});

test('a refused link in the publication inputs is named with its field and reason, and nothing is created', () => {
  const address = new PublicationReferenceRefusal('https://example.org/paper?key=abc#frag', 'address');
  address.where = 'the publication input field novelty.summary';
  assert.deepEqual(address.lines(), [
    'Publication stopped before anything was created. A link in the publication input field novelty.summary cannot be published: it is not a valid shareable web address, or it carries a credential or signature. It is not shown.',
  ]);
  // Only the host is shown: a credential in the path, user or an encoded query never is.
  for (const reference of [
    'https://api.example.com/v1/sk-abcdefghijklmnopqrstuv/data?X-Amz-Signature=x',
    'https://u:pw@host:99999/x?X-Amz-Signature=1',
    'https://example.org/paper%3FX-Amz-Signature%3Dsecretvalue',
    's3://bucket/key?X-Amz-Signature=1',
  ])
    for (const line of new PublicationReferenceRefusal(reference, 'address').lines())
      assert.doesNotMatch(line, /sk-|pw|secretvalue|bucket|Signature|example|host/);
  const hidden = new PublicationReferenceRefusal('https://example.org/SECRET', 'private');
  assert.ok(hidden.lines().every((line) => !line.includes('SECRET') && !line.includes('example.org')));
});

test('replay setup requires a usable fresh route or an accepted saved draft before dispatch', async (t) => {
  const { options, events } = await fixture(t);
  let hasLocalReceipt = false;
  options.checkAuthorAccess = (binding) => {
    if (binding && hasLocalReceipt) return;
    throw new Error('Missing provider key.');
  };
  options.prepareReplay = async () => {
    events.push('setup');
  };
  await assert.rejects(runPublication(options), /Missing provider key/);
  assert.ok(!events.includes('evidence') && !events.includes('setup') && !events.includes('model'));
  hasLocalReceipt = true;
  options.recoverAuthors = async function* () {
    yield {
      spendMicrousd: 2_250_000,
      author: (draft, meter) =>
        meter.request(2_250_000, async () => {
          events.push('saved');
          const output = modelOutput(draft);
          output.documents['README.md'] = output.documents['README.md'].replace(/^```lean\n[\s\S]*?^```$/m, '');
          assert.ok(!output.documents['README.md'].includes(statement));
          return { output, spendMicrousd: 2_250_000 };
        }),
    };
  };
  options.ui.confirm = async () => false;
  await assert.rejects(runPublication(options), /Missing provider key/);
  assert.ok(!events.includes('setup'));
  options.ui.confirm = async () => true;
  assert.equal(await runPublication(options), 0);
  assert.deepEqual(
    events.filter((event) => ['setup', 'saved', 'model'].includes(event)),
    ['setup', 'saved']
  );
});

test('the author route check runs only after consent, and its stop precedes proof preparation', async (t) => {
  const { options, events } = await fixture(t);
  const certify = options.certifyProof;
  options.certifyProof = async (root, signal) => {
    events.push('certify');
    return certify(root, signal);
  };
  options.checkAuthorRoute = async () => {
    events.push('route-check');
  };
  options.ui.confirm = async () => false;
  assert.equal(await runPublication(options), EXIT.ok);
  assert.ok(!events.includes('route-check') && !events.includes('certify'));
  options.ui.confirm = async () => true;
  options.checkAuthorRoute = async () => {
    events.push('route-check');
    throw new PublicationStopError(
      'Anthropic rejected the subscription for the publication route check: Credit balance is too low.',
      'Route check: $0.000000 API-equivalent',
      'Nothing was drafted, reviewed or published.',
      'Fix the provider account.'
    );
  };
  await assert.rejects(runPublication(options), /Credit balance is too low/);
  const after = events.slice(events.lastIndexOf('pick'));
  assert.ok(after.includes('route-check'));
  assert.ok(!after.includes('certify') && !after.includes('model') && !after.includes('create'));
});

test('N3: an ineligible publication prints the service message as is before any route, login or paid work', async (t) => {
  const { options, events, lines, requests } = await fixture(t);
  const asked: unknown[] = [];
  const message = publicationIneligibilityText.novelty_verdict;
  options.checkEligibility = async (selection) => {
    asked.push(selection);
    return message;
  };
  options.resolveRoute = async () => {
    throw new Error('The route was read for an ineligible publication.');
  };
  options.connectGitHub = async () => {
    throw new Error('GitHub was connected for an ineligible publication.');
  };
  assert.equal(await runPublication(options), EXIT.setup);
  assert.equal(lines.at(-1), message);
  assert.equal(asked.length, 1);
  assert.equal(requests.length, 0);
  assert.ok(!events.includes('model') && !events.includes('create'));
});

test('N3: eligibility is read again before the paid draft and at the repository boundary; a change stops there', async (t) => {
  const message = publicationIneligibilityText.owner_correction_prior_found;
  // A publication that stays eligible: every read it makes.
  const clean = await fixture(t);
  let total = 0;
  clean.options.checkEligibility = async () => (total++, null);
  assert.equal(await runPublication(clean.options), 0);
  assert.ok(total >= 3, String(total));
  // #156 N3R2-1: a correction made during the prompts stops before the paid draft.
  {
    const { options, events, lines, requests } = await fixture(t);
    let reads = 0;
    options.checkEligibility = async () => (++reads === 1 ? null : message);
    assert.equal(await runPublication(options), EXIT.setup);
    assert.equal(reads, 2);
    assert.equal(requests.length, 0);
    assert.ok(!events.includes('model') && !events.includes('create'));
    assert.equal(lines.at(-1), message);
  }
  // One made after the draft still creates nothing.
  {
    const { options, events, lines } = await fixture(t);
    let reads = 0;
    options.checkEligibility = async () => (++reads < total ? null : message);
    assert.equal(await runPublication(options), EXIT.setup);
    assert.equal(reads, total);
    assert.ok(events.includes('model'), 'the eligible publication was drafted');
    assert.ok(!events.includes('create'));
    assert.equal(lines.at(-1), message);
  }
});

test('a failed independent check stops before the paid author and leaves repository creation untouched', async (t) => {
  const { options, events, requests } = await fixture(t);
  options.certifyProof = async (root) => {
    assert.ok((await readFile(join(root, 'Verification.lean'))).byteLength > 0);
    throw new Error('Independent proof check failed.');
  };
  await assert.rejects(runPublication(options), /Independent proof check failed/);
  assert.equal(requests.length, 0);
  assert.ok(!events.includes('create'));
});

test('declining the newest saved draft offers older paid work before asking for fresh access', async (t) => {
  const { options, events } = await fixture(t);
  const prompts: string[] = [];
  options.recoverAuthors = async function* () {
    for (const price of [3_000_000, 1_000_000]) {
      yield {
        spendMicrousd: price,
        author: (draft, meter) =>
          meter.request(price, async () => {
            events.push('saved ' + price);
            return { output: modelOutput(draft), spendMicrousd: price };
          }),
      };
    }
  };
  options.checkAuthorAccess = (context) => {
    assert.ok(context, 'must not need a fresh key');
  };
  options.ui.confirm = async (prompt) => {
    prompts.push(prompt);
    return prompts.length === 2;
  };
  assert.equal(await runPublication(options), 0);
  // #179 W8l: a subscription's saved drafts are offered without their spend.
  assert.match(prompts[0]!, /draft 1, newest first/);
  assert.match(prompts[1]!, /draft 2, newest first/);
  assert.ok(prompts.every((prompt) => !prompt.includes('$')));
  assert.ok(events.includes('saved 1000000') && !events.includes('model'));
});

test('rejects control characters in the route before requesting paid confirmation', async (t) => {
  const { options, events } = await fixture(t);
  options.resolveRoute = async () => ({ ...route, model: 'fixture\nforged confirmation' });
  await assert.rejects(runPublication(options), /unsafe model identifier/);
  assert.deepEqual(events, ['pick']);
});

test('unsupported default route, missing GitHub login, and mismatched evidence stop before model dispatch', async (t) => {
  const { options, input, events, lines } = await fixture(t);
  const resolveRoute = options.resolveRoute;
  options.resolveRoute = async () => publicationRoute(null, [route]);
  await assert.rejects(runPublication(options), /one publication route/);
  assert.deepEqual(events, ['pick']);
  options.resolveRoute = resolveRoute;
  const connect = options.connectGitHub;
  options.connectGitHub = async () => {
    throw new Error('Run gh auth login');
  };
  await assert.rejects(runPublication(options), /gh auth login/);
  assert.deepEqual(events, ['pick', 'pick']);
  options.connectGitHub = connect;
  input.selection.verifyCheckId = 'different';
  await assert.rejects(runPublication(options), /evidence differs/);
  assert.deepEqual(events, ['pick', 'pick', 'pick', 'login', 'evidence']);
  assert.ok(lines.every((line) => line === publicationWarning));
});

for (const consent of [false, true]) {
  test('authoring spend can stay unmeasured only with explicit review consent: ' + consent, async (t) => {
    const { options, records, lines } = await fixture(t);
    const reviewPrompts: string[] = [];
    let reviews = 0;
    options.ui.confirm = async (prompt) => {
      if (!prompt.startsWith('Run a new README scope review')) return true;
      reviewPrompts.push(prompt);
      // #179 W8l: a subscription's question says no amount.
      assert.doesNotMatch(prompt, /\$/);
      return consent;
    };
    options.reviewReadme = async (_input, remaining) => {
      reviews++;
      assert.equal(remaining, 12_000_000);
      assert.equal(reviewPrompts.length, 1);
      return { verdict: 'approved', spendMicrousd: 250_000 };
    };
    options.author = async (draft, meter) =>
      meter.request(15_000_000, async () => ({
        output: modelOutput(draft),
        spendMicrousd: null,
        observedEstimateMicrousd: 3_000_000,
        acceptedSubmission: true,
      }));
    assert.equal(await runPublication(options), 0);
    assert.equal(reviewPrompts.length, 1);
    assert.equal(reviews, Number(consent));
    assert.equal(records[0]?.record.spendUsd, null);
    assert.ok(!lines.some((line) => line.includes('$')), lines.join('\n'));
  });
}

test('unconfirmed author teardown permits the checked record without another paid call', async (t) => {
  const { options, records, lines } = await fixture(t);
  options.ui.confirm = async (prompt) => {
    assert.doesNotMatch(prompt, /Run a new README scope review/);
    return true;
  };
  options.reviewReadme = async () => assert.fail('The author process may still be running.');
  options.author = async (draft, meter) =>
    meter.request(15_000_000, async () => ({
      output: modelOutput(draft),
      spendMicrousd: null,
      acceptedSubmission: true,
      authorSessionMayBeRunning: true,
    }));
  assert.equal(await runPublication(options), 0);
  assert.equal(records[0]?.record.spendUsd, null);
  assert.match(lines.join('\n'), /did not confirm it stopped/);
  options.authorStopUnconfirmed = async () => true;
  options.recoverAuthors = async function* () {
    // An unsuccessful or over-budget call need not yield a reusable draft.
  };
  options.author = async () => assert.fail('An unconfirmed session needs separate confirmation.');
  options.ui.confirm = async (prompt) => {
    assert.match(prompt, /Confirm the previous native author sessions have stopped/);
    return false;
  };
  assert.equal(await runPublication(options), 0);
  assert.equal(records.length, 1);
  assert.match(lines.join('\n'), /A previous native author session did not confirm it stopped/);
});

test('usage admission bounds every dispatch and counts multiple settled requests', async (t) => {
  const { options, records } = await fixture(t);
  options.reviewReadme = async () => assert.fail('scope review cannot spend after this draft');
  options.author = async (request, meter) => {
    await meter.request(10_000_000, async () => ({ output: null, spendMicrousd: 9_000_000 }));
    return meter.request(6_000_000, async () => ({ output: modelOutput(request), spendMicrousd: 6_000_000 }));
  };
  assert.equal(await runPublication(options), 0);
  assert.equal(records[0]?.record.spendUsd, 15);
});

test('an underfunded saved draft is skipped before the proof is certified', async (t) => {
  const { options, lines } = await fixture(t);
  options.recoverAuthors = async function* () {
    yield { spendMicrousd: 14_750_000, author: async () => assert.fail('underfunded draft') };
  };
  options.ui.confirm = async (prompt) => {
    assert.equal(prompt, 'Draft the documents and review the README?');
    return false;
  };
  options.certifyProof = async () => assert.fail('proof certification ran for an unusable draft');
  assert.equal(await runPublication(options), 0);
  assert.match(lines.join('\n'), /insufficient remaining allowance/);
});

test('a saved review for different prose cannot bypass the exact quote before certification', async (t) => {
  const { options, lines } = await fixture(t);
  options.recoverAuthors = async function* () {
    yield {
      executionId: 'old',
      spendMicrousd: 14_000_000,
      author: (request, meter) =>
        meter.request(14_000_000, async () => ({
          output: modelOutput(request),
          spendMicrousd: 14_000_000,
        })),
    };
  };
  options.savedReviewSpend = async () => ({ spendMicrousd: 100_000, hasPassingReview: true });
  options.reviewAdmission = async (input) => {
    assert.equal((input.candidate as { proposal: unknown }).proposal, null);
    return { spendMicrousd: 100_000, hasPassingReview: false, canRun: false, availableMicrousd: 900_000 };
  };
  options.certifyProof = async () => assert.fail('ineligible draft cannot certify the proof');
  options.ui.confirm = async (prompt) => {
    assert.equal(prompt, 'Draft the documents and review the README?');
    return false;
  };
  assert.equal(await runPublication(options), 0);
  assert.match(lines.join('\n'), /no matching passing review/);
});

test('a provisionally matching legacy review still requires the certified fingerprint to match', async (t) => {
  const { options, events } = await fixture(t);
  options.recoverAuthors = async function* () {
    yield {
      executionId: 'legacy',
      spendMicrousd: 1000,
      author: (request, meter) =>
        meter.request(2000, async () => ({ output: modelOutput(request), spendMicrousd: 1000 })),
    };
  };
  options.reviewAdmission = async (_input, _ceiling, _binding, _id, unknown) => ({
    spendMicrousd: 100,
    hasPassingReview: false,
    canRun: false,
    needsCertification: unknown === true,
    availableMicrousd: 0,
  });
  options.certifyProof = async () => {
    events.push('certify');
    return 'd'.repeat(64);
  };
  options.reviewReadme = async () => assert.fail('mismatched review cannot be reused or dispatched');
  await assert.rejects(runPublication(options), /needs a new README review and cannot run one/);
  assert.ok(events.includes('certify'));
  assert.ok(!events.includes('create'));
});

test('unaffordable review does not prompt or scan discarded README prose', async (t) => {
  const { options, input, lines, records } = await fixture(t);
  const excluded = 'Private discarded draft paragraph.';
  options.author = (draft, meter) =>
    meter.request(14_000_000, async () => {
      const output = modelOutput(draft);
      output.documents['README.md'] = output.documents['README.md'].replace(
        'The source asks',
        excluded + ' The source asks'
      );
      input.exclusions.privateTexts = [excluded];
      return { output, spendMicrousd: null, observedEstimateMicrousd: 14_000_000, acceptedSubmission: true };
    });
  options.reviewAdmission = async () => ({
    spendMicrousd: 0,
    hasPassingReview: false,
    canRun: false,
    availableMicrousd: 1_000_000,
  });
  options.ui.confirm = async (prompt) => {
    assert.doesNotMatch(prompt, /Run a new README scope review/);
    return true;
  };
  options.reviewReadme = async () => assert.fail('review cannot be admitted');
  assert.equal(await runPublication(options), 0);
  assert.equal(records[0]?.record.spendUsd, null);
  assert.match(lines.join('\n'), /does not cover the README review input and route reserve/);
});

test('private companion bytes stop before README review', async (t) => {
  const { options, input } = await fixture(t);
  options.author = (draft, meter) =>
    meter.request(2000, async () => {
      const output = modelOutput(draft);
      const proof = output.documents['CITATION.cff'];
      input.exclusions.privateFileSha256 = [createHash('sha256').update(proof).digest('hex')];
      return { output, spendMicrousd: 1000 };
    });
  options.reviewReadme = async () => assert.fail('private companion reached reviewer');
  await assert.rejects(runPublication(options), /private material/i);
});

test('a draft equal to a protected README is refused before scope review', async (t) => {
  const { options, input, events } = await fixture(t);
  const output = modelOutput({ context: { author: authorName, copyright: 'Copyright 2026 ' + authorName + '.' } });
  input.exclusions.privateFileSha256 = [createHash('sha256').update(output.documents['README.md']).digest('hex')];
  options.author = (_request, meter) => meter.request(2000, async () => ({ output, spendMicrousd: 1000 }));
  options.reviewReadme = async () => assert.fail('the complete protected document must be found before review');
  await assert.rejects(runPublication(options), /package contains private material/);
  assert.ok(!events.includes('create'));
});

test('a broken link in a retained companion stops before paid scope review', async (t) => {
  const { options, events } = await fixture(t);
  options.author = (request, meter) =>
    meter.request(2000, async () => {
      const output = modelOutput(request);
      const documents: Record<string, string | null> = output.documents;
      documents['PROOF.md'] = 'See [this appendix](missing-companion.md).';
      return { output, spendMicrousd: 1000 };
    });
  options.reviewReadme = async () => assert.fail('a scope review would not repair the companion');
  await assert.rejects(
    runPublication(options),
    /PROOF\.md links to a file outside the staged package or to a missing file/
  );
  assert.ok(!events.includes('create'));
});

for (const measured of [true, false])
  test(
    'an authored README failing deterministic checks keeps the checked-record fallback: measured ' + measured,
    async (t) => {
      const { options, lines, records, stagedFiles } = await fixture(t);
      options.author = (request, meter) =>
        meter.request(2000, async () => {
          const output = modelOutput(request);
          output.documents['README.md'] = output.documents['README.md'].replace(
            'The source asks',
            'See [missing appendix](missing-appendix.md). The source asks'
          );
          return measured
            ? { output, spendMicrousd: 1000 }
            : { output, spendMicrousd: null, observedEstimateMicrousd: 1000, acceptedSubmission: true };
        });
      // #139: no consent is requested for a review that cannot be sent.
      options.ui.confirm = async (prompt) => {
        assert.doesNotMatch(prompt, /Run a new README scope review/);
        return true;
      };
      options.reviewReadme = async () => assert.fail('the authored README cannot be packaged');
      assert.equal(await runPublication(options), 0);
      assert.match(lines.join('\n'), /authored README cannot be sent for scope review/);
      assert.match(lines.join('\n'), /README scope review was unavailable\. Using the checked record/);
      assert.doesNotMatch(stagedFiles().get('README.md') ?? '', /missing-appendix/);
      assert.equal(records.length, 1);
    }
  );

test('a review-only rendering failure before admission keeps the checked-record fallback', async (t) => {
  const { options, lines, records } = await fixture(t);
  let admissions = 0;
  options.author = (request, meter) =>
    meter.request(2000, async () => {
      const output = modelOutput(request);
      // Raw markup inside a dangling README link is refused while rendering the
      // review candidate; the fallback never contains the authored introduction.
      output.documents['README.md'] = output.documents['README.md'].replace(
        'The source asks',
        '[x<sup>2</sup>](#removed) The source asks'
      );
      return { output, spendMicrousd: null, observedEstimateMicrousd: 1000, acceptedSubmission: true };
    });
  options.reviewAdmission = async () => {
    admissions++;
    return { spendMicrousd: 0, hasPassingReview: false, canRun: true, availableMicrousd: 1_000_000 };
  };
  options.ui.confirm = async (prompt) => {
    assert.doesNotMatch(prompt, /Run a new README scope review/);
    return true;
  };
  options.reviewReadme = async () => assert.fail('review-only prose cannot be rendered');
  assert.equal(await runPublication(options), 0);
  assert.equal(admissions, 0);
  assert.match(lines.join('\n'), /authored README cannot be sent for scope review/);
  assert.equal(records.length, 1);
});

test('declining an unmeasured review uses the fallback; accepting runs checks first', async (t) => {
  for (const consent of [false, true]) {
    const { options, records } = await fixture(t);
    const order: string[] = [];
    options.author = (request, meter) =>
      meter.request(2000, async () => ({
        output: modelOutput(request),
        spendMicrousd: null,
        observedEstimateMicrousd: 1000,
        acceptedSubmission: true,
      }));
    options.ui.confirm = async (prompt) => {
      if (/Run a new README scope review/.test(prompt)) order.push('consent');
      return /Run a new README scope review/.test(prompt) ? consent : true;
    };
    options.reviewReadme = async () => {
      order.push('review');
      return { verdict: 'approved', spendMicrousd: 100 };
    };
    assert.equal(await runPublication(options), 0);
    assert.deepEqual(order, consent ? ['consent', 'review'] : ['consent']);
    assert.equal(records.length, 1);
  }
});

test('unusable and over-cap reviews leave older drafts in the picker', async (t) => {
  const { options, records, lines } = await fixture(t);
  options.recoverAuthors = async function* () {
    yield { executionId: 'damaged', spendMicrousd: 500, author: async () => assert.fail('damaged draft') };
    yield { executionId: 'overrun', spendMicrousd: 500, author: async () => assert.fail('over-cap draft') };
    yield {
      executionId: 'usable',
      spendMicrousd: 1000,
      author: (request, meter) =>
        meter.request(2000, async () => ({ output: modelOutput(request), spendMicrousd: 1000 })),
    };
  };
  options.savedReviewSpend = async (_binding, id) => {
    if (id === 'damaged') throw new Error('synthetic bad settlement');
    const spendMicrousd = id === 'overrun' ? 15_000_000 : 50;
    return { spendMicrousd, hasPassingReview: true };
  };
  options.reviewReadme = async (_input, _ceiling, _signal, _binding, confirmNewReview) => {
    assert.equal(typeof confirmNewReview, 'function');
    return { verdict: 'approved', spendMicrousd: 50 };
  };
  assert.equal(await runPublication(options), 0);
  assert.ok(
    lines.some((line) => line.includes('Saved draft 1 has a README review receipt that could not be reconciled'))
  );
  assert.ok(lines.some((line) => line.includes('Saved draft 2 exceeded its README review allowance')));
  assert.equal(records[0]?.record.spendUsd, 0.00105);
});

test('saved draft with an unrecorded link in its omitted author search section is skipped before consent', async (t) => {
  const { options, input, lines, records } = await fixture(t);
  input.package.citationUrls = [input.outreach.question.url];
  options.recoverAuthors = async function* () {
    for (const executionId of ['bad-original', 'older'])
      yield {
        executionId,
        spendMicrousd: 500,
        author: (request, meter) =>
          meter.request(1000, async () => {
            const output = modelOutput(request);
            if (executionId === 'bad-original')
              Object.assign(output.documents, {
                'PRIOR_ART.md': '## Search record\n\n[Other paper](https://papers.example.test/unrecorded)',
              });
            return { output, spendMicrousd: 500 };
          }),
      };
  };
  options.reviewAdmission = async () => ({
    spendMicrousd: 0,
    hasPassingReview: false,
    canRun: true,
    availableMicrousd: 10_000_000,
  });
  const prompts: string[] = [];
  options.ui.confirm = async (prompt) => {
    prompts.push(prompt);
    return true;
  };
  options.reviewReadme = async () => ({ verdict: 'approved', spendMicrousd: 50 });
  assert.equal(await runPublication(options), 0);
  assert.ok(lines.some((line) => line.includes('Saved draft 1 could not be prepared')));
  assert.deepEqual(
    prompts
      .filter((prompt) => prompt.startsWith('Use saved publication documents'))
      .map((prompt) => prompt.match(/draft \d+/u)?.[0]),
    ['draft 2']
  );
  assert.equal(records.length, 1);
});

test('the installed admission path reports unsettled and over-allowance review receipts distinctly', async (t) => {
  const { options, lines, records } = await fixture(t);
  options.recoverAuthors = async function* () {
    for (const executionId of ['unsettled', 'overrun', 'broken'])
      yield {
        executionId,
        spendMicrousd: 500,
        author: (request, meter) =>
          meter.request(1000, async () => ({ output: modelOutput(request), spendMicrousd: 500 })),
      };
    yield {
      executionId: 'fresh',
      spendMicrousd: 1000,
      author: (request, meter) =>
        meter.request(2000, async () => ({ output: modelOutput(request), spendMicrousd: 1000 })),
    };
  };
  options.savedReviewSpend = async () => assert.fail('the installed command supplies reviewAdmission');
  options.reviewAdmission = async (_input, _ceiling, _binding, id) => {
    if (id === 'unsettled') throw new SavedReadmeReviewError('unsettled', 'synthetic unsettled usage');
    if (id === 'overrun') throw new SavedReadmeReviewError('over_allowance', 'synthetic over allowance');
    if (id === 'broken') throw new Error('synthetic manuscript failure');
    return { spendMicrousd: 0, hasPassingReview: false, canRun: true, availableMicrousd: 10_000_000 };
  };
  const prompts: string[] = [];
  options.ui.confirm = async (prompt) => {
    prompts.push(prompt);
    return true;
  };
  options.reviewReadme = async () => ({ verdict: 'approved', spendMicrousd: 50 });
  assert.equal(await runPublication(options), 0);
  const output = lines.join('\n');
  assert.match(output, /Saved draft 1 has a README review receipt that could not be reconciled \(missing capture/);
  assert.match(output, /Saved draft 2 exceeded its README review allowance/);
  assert.match(output, /Saved draft 3 could not be prepared for README review/);
  // A draft with no earlier review reports no saved review spend.
  const reuse = prompts.find((prompt) => prompt.startsWith('Use saved publication documents (draft 4'));
  assert.ok(reuse);
  assert.doesNotMatch(reuse, /Saved scope review spend/);
  assert.equal(records.length, 1);
});

test('the legacy quote-only fingerprint placeholder is not scanned as draft content', async (t) => {
  const { options, input, lines } = await fixture(t);
  delete (input as { verifiedProofExport?: string }).verifiedProofExport;
  input.exclusions.privateTexts = ['0'.repeat(64)];
  options.recoverAuthors = async function* () {
    yield {
      executionId: 'legacy',
      spendMicrousd: 1000,
      author: (request, meter) =>
        meter.request(2000, async () => ({ output: modelOutput(request), spendMicrousd: 1000 })),
    };
  };
  let quoted: string | undefined;
  options.reviewAdmission = async (scopeInput, _ceiling, _binding, _id, unknown) => {
    quoted ??= (scopeInput.approvedRecord as { proofExportSha256: string }).proofExportSha256;
    return { spendMicrousd: 100, hasPassingReview: !unknown, canRun: true, availableMicrousd: 10_000_000 };
  };
  options.certifyProof = async () => 'c'.repeat(64);
  options.reviewReadme = async () => ({ verdict: 'approved', spendMicrousd: 100 });
  options.ui.confirm = async () => true;
  assert.equal(await runPublication(options), 0);
  assert.equal(quoted, '0'.repeat(64));
  assert.doesNotMatch(lines.join('\n'), /could not be prepared/);
});

test('an excluded README field stops even when another README link fails rendering', async (t) => {
  const { options, input, events } = await fixture(t);
  const excluded = 'An exact protected introduction.';
  input.exclusions.privateFileSha256 = [createHash('sha256').update(excluded).digest('hex')];
  options.author = (draft, meter) =>
    meter.request(10, async () => {
      const output = modelOutput(draft);
      output.documents['README.md'] = output.documents['README.md']
        .replace(/The source asks[^\n]*/u, excluded)
        .replace('2. Verify its defining property.', '2. Verify it as in the [missing appendix](missing-appendix.md).');
      return { output, spendMicrousd: 1 };
    });
  options.reviewReadme = async () => assert.fail('no review');
  await assert.rejects(runPublication(options), /protected|private|excluded/i);
  assert.ok(!events.includes('create'));
});

test('an excluded README field stops before a review-only rendering fallback', async (t) => {
  const { options, input, events } = await fixture(t);
  const excluded = 'An exact protected introduction.';
  input.exclusions.privateFileSha256 = [createHash('sha256').update(excluded).digest('hex')];
  options.author = (draft, meter) =>
    meter.request(10, async () => {
      const output = modelOutput(draft);
      output.documents['README.md'] = output.documents['README.md']
        .replace(/The source asks[^\n]*/u, excluded)
        .replace('2. Verify its defining property.', '2. Verify it as [x<sup>2</sup>](#removed).');
      return { output, spendMicrousd: 1 };
    });
  options.reviewReadme = async () => assert.fail('no review');
  await assert.rejects(runPublication(options), /protected|private|excluded/i);
  assert.ok(!events.includes('create'));
});

test('an excluded exact README field never reaches scope review', async (t) => {
  const { options, input, events } = await fixture(t);
  const excluded = 'An exact protected capture.';
  input.exclusions.privateFileSha256 = [createHash('sha256').update(excluded).digest('hex')];
  options.author = (draft, meter) =>
    meter.request(10, async () => {
      const output = modelOutput(draft);
      output.documents['README.md'] = output.documents['README.md'].replace(/The source asks[^\n]*/u, excluded);
      return { output, spendMicrousd: 1 };
    });
  options.reviewReadme = async () => {
    events.push('review');
    return { verdict: 'approved', spendMicrousd: 0 };
  };
  await assert.rejects(runPublication(options), /protected|private|excluded/i);
  assert.ok(!events.includes('review') && !events.includes('create'));
});

test('an unreadable prior scope-review settlement stops publication', async (t) => {
  const { options, events } = await fixture(t);
  options.reviewReadme = async () => {
    throw new Error('Could not read the saved scope review settlement.');
  };
  await assert.rejects(runPublication(options), /Could not read the saved scope review settlement/);
  assert.ok(!events.includes('create'));
});

test('an unfinished scope dispatch cannot publish the fallback README with unsettled spend', async (t) => {
  const { options, events } = await fixture(t);
  options.reviewReadme = async () => {
    throw new Error('The saved README review has an unknown outcome. Run ch publish again.');
  };
  await assert.rejects(runPublication(options), /unknown outcome.*Run ch publish again/);
  assert.ok(!events.includes('create'));
});

test('a measured scope-review overrun stops before GitHub creation', async (t) => {
  const { options, events } = await fixture(t);
  options.reviewReadme = async (_input, remaining) => ({
    verdict: 'approved',
    spendMicrousd: remaining + 1,
  });
  await assert.rejects(runPublication(options), /scope review exceeded the remaining publication allowance/);
  assert.ok(!events.includes('create'));
});

test('unknown, out-of-bound or excessive usage never reaches GitHub creation', async (t) => {
  const { options, events } = await fixture(t);
  for (const measured of [null, NaN, -1, 5_000_001]) {
    options.author = async (request, meter) =>
      meter.request(5_000_000, async () => ({ output: modelOutput(request), spendMicrousd: measured }));
    await assert.rejects(
      runPublication(options),
      measured === 5_000_001 ? /used more than its request admitted/ : /usage could not be measured/
    );
  }
  options.author = async (request, meter) => {
    await meter.request(10_000_000, async () => ({ output: null, spendMicrousd: 9_000_000 }));
    await assert.rejects(
      meter.request(6_000_001, async () => assert.fail('inadmissible dispatch')),
      /cannot admit this request within its bound/
    );
    return modelOutput(request);
  };
  await assert.rejects(runPublication(options), /settled, admitted/);
  options.author = async (_request, meter) =>
    meter.request(15_000_001, async () => assert.fail('inadmissible first dispatch'));
  await assert.rejects(runPublication(options), /cannot admit this request within its bound/);
  assert.ok(!events.includes('replay') && !events.includes('git'));
});

test('unmetered output and overlapping dispatches cannot produce publication artifacts', async (t) => {
  const { options, events } = await fixture(t);
  options.author = async (request) => modelOutput(request);
  await assert.rejects(runPublication(options), /settled, admitted/);
  options.author = async (request, meter) => {
    const first = meter.request(1_000_000, async () => ({ output: modelOutput(request), spendMicrousd: 1 }));
    await assert.rejects(
      meter.request(1_000_000, async () => assert.fail('concurrent dispatch')),
      /one settled/
    );
    return first;
  };
  await assert.rejects(runPublication(options), /settled, admitted/);
  assert.ok(!events.includes('git'));
});

test('known private model context and malformed documents fence later capabilities', async (t) => {
  const { options, input, events } = await fixture(t);
  input.publicEvidence = ['Public excerpt with Private fixture observation'];
  await assert.rejects(runPublication(options), /private material/i);
  assert.ok(!events.includes('model'));
  input.publicEvidence = [];
  options.author = async (request, meter) =>
    meter.request(1, async () => ({
      output: { ...modelOutput(request), documents: { ...modelOutput(request).documents, 'secret.txt': 'Extra' } },
      spendMicrousd: 1,
    }));
  await assert.rejects(runPublication(options), /valid publication documents/);
  assert.ok(!events.includes('replay') && !events.includes('git'));
});

test('invalid proof bytes, private files, failed replay and invalid outreach all stop before GitHub creation', async (t) => {
  const { options, input, events, lines } = await fixture(t);
  const checked = input.package.checked;
  input.package.checked = [{ ...checked[0]!, sha256: 'b'.repeat(64) }, ...checked.slice(1)];
  await assert.rejects(runPublication(options), /SHA-256|hash|changed/i);
  input.package.checked = [
    ...input.package.checked.filter(({ path }) => path !== 'Synthetic/Supporting.lean'),
    source('Synthetic/Supporting.lean', 'Private fixture observation'),
  ];
  await assert.rejects(runPublication(options), /private material/i);
  input.package.checked = checked;
  const runner = options.runner;
  options.runner = {
    async run() {
      return { exitCode: 1, reason: 'Lean could not start a worker thread during the package build.' };
    },
  };
  await assert.rejects(runPublication(options), /verification failed\. Lean could not start a worker thread/);
  options.runner = runner;
  input.outreach.question = {
    ...input.outreach.question,
    url: 'https://papers.example.test/?access_token=private-credential',
  };
  // The original question's link is named and the command ends plainly, without showing the credential.
  lines.length = 0;
  assert.equal(await runPublication(options), EXIT.setup);
  assert.match(
    lines.join('\n'),
    /A link in the original question’s source address contains private text from this attempt’s inputs or your credentials, so it is not shown\./
  );
  assert.doesNotMatch(lines.join('\n'), /private-credential/);
  assert.ok(!events.includes('git'));
  assert.ok(!events.includes('create') && !events.includes('draft') && !events.includes('record'));
  assert.deepEqual(await readdir(options.workParent), []);
});

test('an interrupted replay or cancelled slug exits before create', async (t) => {
  const first = await fixture(t);
  first.options.runner = {
    async run(_root, _entry, signal) {
      assert.equal(signal, first.controller.signal);
      setImmediate(() => first.controller.abort());
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      return { exitCode: null };
    },
  };
  await assert.rejects(runPublication(first.options), /abort/i);
  assert.ok(!first.events.includes('git'));
  const second = await fixture(t);
  second.options.promptSlug = async () => null;
  assert.equal(await runPublication(second.options), 2);
  assert.ok(!second.events.includes('create'));
  assert.ok(!second.lines.includes('Creating private repository…'));
  assert.ok(second.lines.includes('Choose a repository name in an interactive terminal.'));
  assert.equal(second.lines.at(-1), 'Choose a repository name in an interactive terminal.');
});

test('terminal draft failure preserves the confirmed push for recovery', async (t) => {
  const { options, events, github, lines } = await fixture(t);
  options.handoff = async () => {
    throw new Error('Synthetic output failure');
  };
  let applied = false;
  github.confirmTopics = async () => {
    applied = true;
  };
  assert.equal(await runPublication(options), 3);
  // The command and the path each end their own line, with nothing touching either.
  const at = lines.indexOf('The push is recorded. Open its email with coldharvest publish draft attempt-a');
  assert.ok(at >= 0, lines.join('\n'));
  assert.ok(lines[at + 1]!.startsWith('Recovery files are at ' + options.recoveryParent));
  assert.doesNotMatch(lines[at + 1]!, /\.$/);
  assert.equal(applied, true);
  assert.ok(events.includes('record'));
  assert.ok(!events.includes('acknowledge'));
});

test('history failure keeps the push receipt available for recovery and does not acknowledge it', async (t) => {
  const { options, events, drafts, lines } = await fixture(t);
  options.record = async () => {
    events.push('failed-record');
    throw new Error('fixture write failure');
  };
  await assert.rejects(runPublication(options), /Could not record the confirmed push.*Recovery files/);
  assert.ok(events.includes('push') && events.includes('failed-record') && !events.includes('acknowledge'));
  assert.deepEqual(drafts, []);
  const [journal] = await readdir(options.recoveryParent);
  const { attemptId, publication } = JSON.parse(
    await readFile(join(options.recoveryParent, journal!, 'publication-history.json'), 'utf8')
  );
  assert.equal(attemptId, 'attempt-a');
  assert.equal(publication.repo, repo);
  assert.equal(publication.verifyCheckId, 'verify-a');
  assert.equal(publication.noveltyCheckId, 'novelty-a');
  assert.equal(publication.model, route.model);
  assert.equal(publication.spendUsd, 2.25);
  // go-v2.53 (#162): the recovery draft carries the measured time, so a recovered receipt sends the same value.
  assert.ok(Number.isInteger(publication.elapsedMs) && publication.elapsedMs >= 0);
  assert.match(publication.email.subject, /A scoped question/);
  assert.ok(lines.includes('Creating private repository…'));
  assert.equal(lines.filter((message) => message === publicationWarning).length, 1);
  assert.deepEqual(await readdir(options.workParent), []);
});

test('records a confirmed push even if the participant interrupts before history is written', async (t) => {
  const { options, github, controller, events, records } = await fixture(t);
  const publish = github.publish;
  github.publish = async (...args) => {
    const pushed = await publish(...args);
    controller.abort();
    return pushed;
  };
  assert.equal(await runPublication(options), 0);
  assert.equal(records[0]?.record.repo, repo);
  assert.ok(events.indexOf('record') < events.indexOf('acknowledge'));
});

test('go-v2.53: publish says how long it usually takes for its model, and records its own time', async (t) => {
  const { options, lines, records } = await fixture(t);
  const asked: unknown[] = [];
  options.stageEstimate = async (part, configuration) => {
    asked.push({ part, configuration });
    return 'This part takes on average 9 min, and on the slower end, 14 min.';
  };
  assert.equal(await runPublication(options), 0);
  assert.deepEqual(asked, [{ part: 'publish', configuration: { provider: route.provider, model: route.model } }]);
  assert.equal(lines.filter((line) => line.startsWith('Publishing: This part takes')).length, 1);
  assert.ok(
    lines.indexOf('Publishing: This part takes on average 9 min, and on the slower end, 14 min.') <
      lines.indexOf('Creating private repository…')
  );
  assert.ok(Number.isInteger(records[0]?.record.elapsedMs));
  // Without an estimate nothing is said. Time spent waiting on the participant is not part of the publish's time.
  const quiet = await fixture(t);
  quiet.options.stageEstimate = async () => null;
  const confirm = quiet.options.ui.confirm.bind(quiet.options.ui);
  let answered = 0;
  quiet.options.ui.confirm = async (...args: Parameters<typeof confirm>) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    answered++;
    return confirm(...args);
  };
  const before = performance.now();
  assert.equal(await runPublication(quiet.options), 0);
  const wall = performance.now() - before;
  assert.ok(!quiet.lines.some((line) => line.startsWith('Publishing:')));
  assert.ok(answered >= 1);
  const measured = quiet.records[0]!.record.elapsedMs!;
  assert.ok(measured <= wall - answered * 600 + 50, `${measured} vs ${wall} with ${answered} answers`);
});

test('a cancelled history write after a confirmed push keeps the interrupt and recovery receipt', async (t) => {
  const { options, controller, events, lines } = await fixture(t);
  options.record = async () => {
    controller.abort();
    options.signal.throwIfAborted();
  };
  await assert.rejects(runPublication(options), { name: 'AbortError' });
  assert.ok(lines.some((line) => line.includes('Recovery files are at ' + options.recoveryParent)));
  assert.ok(events.includes('push'));
  assert.ok(!events.includes('acknowledge'));
});

test('checks excerpt bytes, structured credentials and inventory metadata before any model dispatch', async (t) => {
  const { options, input, events } = await fixture(t);
  const checked = input.package.checked;
  const excluded = 'A synthetic digest-only observation';
  input.exclusions.privateFileSha256 = [createHash('sha256').update(excluded).digest('hex')];
  input.publicEvidence = [excluded];
  await assert.rejects(runPublication(options), /private material/i);
  input.publicEvidence = [];
  const proof = input.package.proof;
  input.package.proof = { ...proof, statement: excluded };
  await assert.rejects(runPublication(options), /private material/i);
  input.package.proof = proof;
  const claim = input.outreach.claim;
  const docker = '{"auths":{"helper.example.test":{},"private.example.test":{"auth":"opaque fixture"}}}';
  for (const statement of [docker, '<html>Private fixture <b>observation</b></html>']) {
    input.outreach.claim = { ...claim, statement };
    await assert.rejects(runPublication(options), /private material/i);
  }
  input.outreach.claim = claim;
  input.publicEvidence = [docker];
  await assert.rejects(runPublication(options), /private material/i);
  input.publicEvidence = [];
  input.package.checked = [...checked, source('evidence/auth.json', 'synthetic state')];
  await assert.rejects(runPublication(options), /private material/i);
  input.package.checked = [{ ...checked[0]!, sha256: input.exclusions.privateFileSha256[0]! }, ...checked.slice(1)];
  await assert.rejects(runPublication(options), /private material/i);
  assert.ok(!events.includes('model') && !events.includes('git'));
});

test('emits a strict projected wire grammar with a required nullable notice', async (t) => {
  const { options } = await fixture(t);
  options.resolveRoute = async () => publicationRoute('openai', [{ ...route, mode: 'api_key' }]);
  const author = options.author;
  options.author = async (request, meter, signal, binding) => {
    assert.equal(request.outputSchema.$schema, undefined);
    const documents = (request.outputSchema.properties as Record<string, Record<string, unknown>>).documents!;
    assert.deepEqual(new Set(documents.required as string[]), new Set([...publicationDocuments, 'NOTICE']));
    assert.equal(documents.additionalProperties, false);
    const properties = documents.properties as Record<string, Record<string, unknown>>;
    assert.equal(properties['README.md']?.minLength, undefined);
    assert.ok((properties.NOTICE?.anyOf as { type: string }[]).some(({ type }) => type === 'null'));
    return author(request, meter, signal, binding);
  };
  assert.equal(await runPublication(options), 0);
});

test('an invalid model suggestion keeps the checked documents and opens an empty slug prompt', async (t) => {
  const { options, records } = await fixture(t);
  options.author = async (request, meter) =>
    meter.request(1, async () => ({
      output: { ...modelOutput(request), slug: 'x'.repeat(101) },
      spendMicrousd: 1,
    }));
  options.promptSlug = async ({ initialValue }) => {
    assert.equal(initialValue, '');
    return 'checked-result';
  };
  assert.equal(await runPublication(options), 0);
  assert.equal(records[0]?.record.repo, repo);
});

test('wrong citation authors and hidden copyright fail before package replay', async (t) => {
  const { options, events } = await fixture(t);
  options.author = async (request, meter) =>
    meter.request(1, async () => {
      const output = modelOutput(request);
      const citation = JSON.parse(output.documents['CITATION.cff']);
      citation.authors[0]['family-names'] = 'Another Account';
      output.documents['CITATION.cff'] = JSON.stringify(citation);
      return { output, spendMicrousd: 1 };
    });
  await assert.rejects(runPublication(options), /CITATION.*credit the authenticated/);
  options.author = async (request, meter) =>
    meter.request(1, async () => {
      const output = modelOutput(request);
      output.documents['README.md'] = output.documents['README.md'].replace(
        request.context.copyright,
        '\x60\x60\x60\n' + request.context.copyright + '\n\x60\x60\x60'
      );
      return { output, spendMicrousd: 1 };
    });
  await assert.rejects(runPublication(options), /README.*copyright/);
  assert.ok(!events.includes('replay') && !events.includes('git'));
});

test('0.1.12: a formula that lost a LaTeX backslash in the model output stops before package replay', async (t) => {
  const { options, events } = await fixture(t);
  // The owner's CH-55532 README line, as Codex parsed the model's `\qquad` (an invalid JSON escape) into `qquad`.
  const lost = '$$\n[u,v]=u^{-1}v^{-1}uv,qquad [u,{}_0v]=u,qquad\n$$';
  options.author = async (request, meter) =>
    meter.request(1, async () => {
      const output = modelOutput(request);
      output.documents['README.md'] = output.documents['README.md'].replace('```math\nx=x\n```', () => lost);
      return { output, spendMicrousd: 1 };
    });
  await assert.rejects(
    runPublication(options),
    (error: Error) =>
      error.message === 'A formula in README.md lost a LaTeX backslash (qquad) when the model returned it.' &&
      /Run publish again to write new documents/u.test(String((error as { next?: unknown }).next ?? error.stack))
  );
  // A `\frac` whose `\f` became a form feed, in another model-written document, stops too.
  options.author = async (request, meter) =>
    meter.request(1, async () => {
      const output = modelOutput(request);
      Object.assign(output.documents, { 'PROOF.md': 'The ratio is $\\cdot$ and\n\n$$\n\fracab\n$$\n' });
      return { output, spendMicrousd: 1 };
    });
  await assert.rejects(
    runPublication(options),
    /^PublicationStopError: A formula in PROOF\.md lost a LaTeX backslash \(a U\+000C control character\) when the model returned it\./u
  );
  assert.ok(!events.includes('replay') && !events.includes('git'));
});

test('0.1.12: latexBackslashLoss reads model Markdown only, and only formulas for bare names', () => {
  const check = (source: string, document = 'README.md') => latexBackslashLoss({ [document]: source });
  // Intact commands, prose words and text arguments pass.
  assert.equal(check('A quad and a frac in prose.\n\n$$\n\\frac{a}{b}\\qquad\\langle x\\mid y\\rangle\n$$\n'), null);
  assert.equal(check('$$\nx=1 \\text{ for all } y,\\ \\mathrm{sqrt}\n$$\n'), null);
  assert.equal(check('```math\n\\cdot\n```\n'), null);
  // Currency is not a formula; an inline span that uses a command is.
  assert.equal(check('It costs $5 and sqrt $6.\n'), null);
  assert.deepEqual(check('Let $\\alpha cdot \\beta$ hold.\n'), { document: 'README.md', found: 'cdot' });
  assert.deepEqual(check('```math\nx langle y\n```\n'), { document: 'README.md', found: 'langle' });
  // A word that only contains a command name is not one.
  assert.equal(check('$$\n\\mathrm{quadratic}+\\operatorname{fraction} x_{sqrtn}\n$$\n'), null);
  // Lost JSON escapes: \beta → backspace, \rho → CR, \theta → tab (inside a formula).
  assert.deepEqual(check('$$\n\beta\n$$\n'), { document: 'README.md', found: 'U+0008' });
  assert.deepEqual(check('$$\n\rho\n$$\n'), { document: 'README.md', found: 'U+000D' });
  assert.deepEqual(check('$$\n\theta\n$$\n'), { document: 'README.md', found: 'U+0009' });
  // A tab in prose and CRLF line ends are text.
  assert.equal(check('Item\twith a tab.\r\n'), null);
  // Only Markdown documents are read: a build script's control characters are not this rule's concern.
  assert.equal(check('printf "\x07"\n', 'verify.sh'), null);
  // Panel latex-0112-r1. Font and text arguments hold words, nested or not, and a masked argument keeps tokens apart.
  for (const valid of [
    '$$\n\\mathtt{Nat.sqrt}\\,n \\le n\n$$\n',
    '$$\n\\texttt{forall} + \\mathsf{frac}(x) + \\mathit{exists} + \\operatorname*{sqrt}\n$$\n',
    '$$\nx \\text{ there exists a \\textbf{unique} solution}\n$$\n',
    // A tab that indents rows is whitespace; a `%` comment is not a formula.
    '$$\n\\begin{aligned}\n\ta &= b \\\\\n\tc &= d\n\\end{aligned}\n$$\n',
    '```math\nx = y % use quad spacing here\n```\n',
    // An escape sequence in a terminal transcript is not a lost backslash.
    '```text\n\x1b[32mok\x1b[0m\n```\n',
  ])
    assert.equal(check(valid), null, JSON.stringify(valid));
  assert.deepEqual(check('$$\nx\\text{ and }sqrt{2}\n$$\n'), { document: 'README.md', found: 'sqrt' });
  // Inline formulas are read by their delimiters, not by a surviving command.
  assert.deepEqual(check('Let $x neq 0$ hold.\n'), { document: 'README.md', found: 'neq' });
  assert.deepEqual(check('Inline $$[u,v]=uv,qquad x$$ here.\n'), { document: 'README.md', found: 'qquad' });
  assert.deepEqual(check('Let $A\times B$ be.\n'), { document: 'README.md', found: 'U+0009' });
  assert.deepEqual(check('Let $\theta$ vary.'), { document: 'README.md', found: 'U+0009' });
  assert.equal(check('It costs $\t5 and sqrt $6.'), null);
  // REPRODUCE.md is a placeholder the client replaces.
  assert.equal(check('$$\nsqrt{x}\n$$\n\f', 'REPRODUCE.md'), null);
});

test('0.1.14: mathDelimiterUse finds formulas GitHub shows as raw text, outside code and existing math', () => {
  const check = (source: string, document = 'README.md') => mathDelimiterUse({ [document]: source });
  // The owner's CH-55532 PROOF.md.
  assert.deepEqual(check('Let \\(n,m\\ge3\\), and define \\([u,v]=u^{-1}v^{-1}uv\\).\n', 'PROOF.md'), {
    document: 'PROOF.md',
    delimiters: '\\( \\)',
    count: 2,
  });
  // Display brackets hold math when they hold a command, a script, a relation, a plus or a line break.
  assert.deepEqual(check('Then\n\\[\nx^2\n\\]\n'), { document: 'README.md', delimiters: '\\[ \\]', count: 1 });
  assert.equal(check('See \\[\\alpha\\] and \\[x+y\\] here.')?.count, 2);
  assert.equal(check('Both \\(x\\) and \\[x^2\\].')?.delimiters, '\\( \\) and \\[ \\]');
  // Currency dollars are text, as readTree reads them: a formula between two prices is still found.
  assert.equal(check('The cost is $1 for \\(x^2\\) and $2 for something else.\n')?.count, 1);
  // Panel publish-0114-r2: letters standing alone are variables, so a bracket formula needs no command.
  assert.equal(check('Then \\[f(x)\\] and \\[A-B\\] and \\(G\\).\n')?.count, 3);
  for (const valid of [
    // Escaped brackets in prose, GitHub's own math, code and an escaped backslash are not formulas.
    'As noted \\[1\\] and \\[sic\\].\n',
    'Let $n \\ge 3$ and\n\n$$\nx^2\n$$\n',
    'Run `echo \\(x\\)` or\n\n```sh\nprintf "\\(%s\\)"\n```\n',
    '```math\n\\left( x \\right)\n```\n',
    'A literal \\\\(x\\\\) backslash.\n',
    // Panel publish-0114-r1: link destinations, reference definitions and images are not prose.
    'See [Group](https://en.wikipedia.org/wiki/Group_\\(mathematics\\)) and [paper][p].\n\n[p]: https://doi.org/10.1000/xyz\\(2019\\)\n',
    '![A figure](figure\\(1\\).png)\n',
    // Panel publish-0114-r2: a run of letters is escaped prose, as in a copyright credit for a parenthesised name.
    'Copyright 2026 Ada Lovelace \\(she/her\\) and \\(ADA Lab\\), see \\(1\\).\n',
    // Code and link destinations between two currency dollars are still not read.
    'Cost $1 for `\\(x\\)` and [a](https://example.org/a_\\(b\\)) and $2 otherwise.\n',
    // A pair never spans a blank line (LF or CRLF) or two Markdown blocks.
    'Open \\( here.\n\nClose \\) there.\n',
    'Open \\(x here.\r\n\r\nClose y\\) there.\r\n',
    '# Title \\(x\n## Next y\\)\n',
    'An open \\( with no close.\n',
  ])
    assert.equal(check(valid), null, JSON.stringify(valid));
  // A visible link label is still read.
  assert.equal(check('[the case \\(n=3\\)](https://example.org/)')?.count, 1);
  // PRIOR_ART.md's search record is the supplied verbatim record, which the client rebuilds; the comparison is read.
  const record = '## Search record\n\nA source titled On \\(p\\)-groups.\n';
  assert.equal(check('## Comparison with the checked claim\n\nPlain.\n\n' + record, 'PRIOR_ART.md'), null);
  assert.equal(check('## Comparison with the checked claim\n\nFor \\(n\\).\n\n' + record, 'PRIOR_ART.md')?.count, 1);
  // The record's footnotes are kept in the published comparison, so they are read.
  assert.equal(
    check(
      '## Comparison with the checked claim\n\nPlain[^1].\n\n' + record + '\n[^1]: Only for \\(p>3\\).\n',
      'PRIOR_ART.md'
    )?.count,
    1
  );
  assert.equal(check(record, 'README.md')?.count, 1);
  // REPRODUCE.md and non-Markdown files are not read.
  assert.equal(check('\\(x\\)', 'REPRODUCE.md'), null);
  assert.equal(check('\\(x\\)', 'verify.sh'), null);
});

test('0.1.14: math between \\( \\) in the model output stops before package replay', async (t) => {
  const { options, events } = await fixture(t);
  options.author = async (request, meter) =>
    meter.request(1, async () => {
      const output = modelOutput(request);
      Object.assign(output.documents, { 'PROOF.md': 'Let \\(n,m\\ge3\\).\n' });
      return { output, spendMicrousd: 1 };
    });
  await assert.rejects(
    runPublication(options),
    /^PublicationStopError: PROOF\.md writes math between \\\( \\\), which GitHub shows as raw text\./u
  );
  assert.ok(!events.includes('replay') && !events.includes('git'));
});

test('checks the source inventory and private URLs even without outreach before dispatch', async (t) => {
  const { options, input, events, lines } = await fixture(t);
  const { checked } = input.package;
  input.package.checked = checked.filter(({ path }) => path !== 'Verification.lean');
  await assert.rejects(runPublication(options), /must supply the Lake project/);
  input.package.checked = checked;
  input.outreach.papers = [];
  input.outreach.question = {
    ...input.outreach.question,
    url: 'https://papers.example.test/?access_token=private-credential',
  };
  // The original question's link is named and the command ends plainly, without showing the credential.
  lines.length = 0;
  assert.equal(await runPublication(options), EXIT.setup);
  assert.match(
    lines.join('\n'),
    /A link in the original question’s source address contains private text from this attempt’s inputs or your credentials, so it is not shown\./
  );
  assert.doesNotMatch(lines.join('\n'), /private-credential/);
  assert.ok(!events.includes('model') && !events.includes('replay') && !events.includes('git'));
});

test('publish hides published attempts and preselects an unpublished result even with --all', async (t) => {
  const { options, lines } = await fixture(t);
  const published = { ...publicationAttempt(), id: 'older', earlierRepos: [repo] };
  const fresh = publicationAttempt();
  options.readAttempts = async () => [published, fresh];
  const menus: { values: string[]; initial: string }[] = [];
  options.ui.choose = async (_message, choices, initial) => {
    menus.push({ values: choices.map(({ value }) => value), initial: String(initial) });
    return null;
  };
  await runPublication(options);
  await runPublication({ ...options, showPublished: true });
  assert.deepEqual(menus, [
    { values: [fresh.id], initial: fresh.id },
    { values: [fresh.id, published.id], initial: fresh.id },
  ]);
  options.readAttempts = async () => [published];
  assert.equal(await runPublication(options), EXIT.ok);
  assert.equal(menus.length, 2);
  // CH-55532: the hidden result, its attempt and earlier repository are named, with the commands that offer it again.
  assert.deepEqual(lines.slice(-3), [
    'Nothing to publish. Every checked result here was published before:',
    '- CH-40 (attempt older) · ' + repo + ' · ch publish older',
    'To publish one again (for example after deleting its repository), run the command beside it, or ch publish --all to choose.',
  ]);
  // Each row's command uses the selector hints use.
  options.attemptSelector = async () => 'CH-40';
  await runPublication(options);
  assert.equal(lines.at(-2), '- CH-40 (attempt older) · ' + repo + ' · ch publish CH-40');
  delete options.attemptSelector;
  // A published result publish could not offer again (blocked, or its evidence elsewhere) is not listed, and the
  // line says so instead of denying its passed verification.
  for (const unofferable of [
    { ...published, publicationBlock: 'Reconcile its saved recovery files.' },
    { ...published, localEvidenceAvailable: false },
  ]) {
    options.readAttempts = async () => [unofferable];
    await runPublication(options);
    assert.equal(
      lines.at(-1),
      'Nothing to publish. Every checked result here was published before and cannot be published again on this machine as it is. Run ch publish --all to see why.'
    );
  }
  options.readAttempts = async () => [published];
  // #156 B5: the hint names the command this run was invoked by.
  options.commandName = 'coldharvest';
  assert.equal(await runPublication(options), 0);
  assert.match(lines.at(-1)!, /or coldharvest publish --all to choose\.$/);
  // 0.1.11: `publish <selector>` offers only the attempts it resolved to, published or not.
  options.commandName = 'ch';
  const named = (selector: string, ...ids: string[]) => ({ selector, attemptIds: new Set(ids) });
  options.readAttempts = async () => [{ ...published, target: 'CH-41' }, fresh];
  const asked: string[] = [];
  const confirm = options.ui.confirm;
  options.ui.confirm = async (message) => {
    asked.push(message);
    return false;
  };
  // One eligible match in an interactive terminal skips the picker.
  lines.length = 0;
  await runPublication({ ...options, interactive: true, named: named('CH-41', published.id) });
  assert.ok(lines.includes('Publication skipped.'), lines.join('\n'));
  assert.equal(menus.length, 2);
  assert.ok(asked.length >= 1);
  options.ui.confirm = confirm;
  // Without a terminal, the picker is not skipped: it says to choose in an interactive terminal.
  assert.equal(await runPublication({ ...options, named: named('CH-41', published.id) }), EXIT.usage);
  assert.equal(lines.at(-1), 'Choose a publication attempt in an interactive terminal.');
  assert.deepEqual(menus.at(-1), { values: [published.id], initial: published.id });
  // Several matches narrow the picker.
  options.readAttempts = async () => [
    { ...published, target: 'CH-40' },
    fresh,
    { ...fresh, id: 'other', target: 'CH-9' },
  ];
  await runPublication({ ...options, interactive: true, named: named('CH-40', fresh.id, published.id) });
  assert.deepEqual(menus.at(-1)!.values, [fresh.id, published.id]);
  // A named attempt with no result publish can take says so, rather than "no match".
  options.readAttempts = async () => [fresh];
  assert.equal(await runPublication({ ...options, named: named('CH-77', 'unlisted-id') }), EXIT.ok);
  assert.equal(
    lines.at(-1),
    'Nothing to publish for CH-77. It has no solved or partial result that can be checked and published.'
  );
  // A named number given to another target after the listing stops before the paid route check.
  let routeChecks = 0;
  options.checkAuthorRoute = async () => {
    routeChecks++;
  };
  options.readAttempts = async (_signal, selected) =>
    selected ? [{ ...published, target: 'CH-42' }] : [{ ...published, target: 'CH-41' }];
  lines.length = 0;
  assert.equal(
    await runPublication({ ...options, interactive: true, named: named('CH-41', published.id) }),
    EXIT.setup
  );
  assert.equal(routeChecks, 0);
  assert.ok(lines.includes('CH-41 is now CH-42. Run ch publish CH-42 to publish it.'), lines.join('\n'));
  delete options.checkAuthorRoute;
  // Other reasons name the target too.
  options.readAttempts = async () => [{ ...fresh, latestVerification: null }];
  await runPublication({ ...options, named: named('CH-40', fresh.id) });
  assert.match(lines.at(-1)!, /^Nothing to publish for CH-40\. No attempt has a passed verification\./);
  options.ui.choose = async (_message, choices, initial) => {
    menus.push({ values: choices.map(({ value }) => value), initial: String(initial) });
    return null;
  };
  options.commandName = 'ch';
  options.readAttempts = async () => [published, { ...fresh, localEvidenceAvailable: false }];
  await runPublication(options);
  assert.match(lines.at(-1)!, /Run ch verify/);
  options.readAttempts = async () => [published, { ...fresh, publicationBlock: 'Reconcile its saved recovery files.' }];
  await runPublication(options);
  assert.match(lines.at(-1)!, /Reconcile its saved recovery files/);
});

test('distinguishes same-target attempts with otherwise identical picker labels', async (t) => {
  const { options, picks } = await fixture(t);
  options.readAttempts = async () => [publicationAttempt(), { ...publicationAttempt(), id: 'attempt-b' }];
  const choose = options.ui.choose;
  options.ui.choose = async (...args) => {
    await choose(...args);
    return null;
  };
  await runPublication(options);
  assert.match(picks[0]?.[0]?.label ?? '', /attempt-a/);
  assert.match(picks[0]?.[1]?.label ?? '', /attempt-b/);
  options.readAttempts = async () => [
    publicationAttempt(),
    { ...publicationAttempt(), id: 'attempt-b', localEvidenceAvailable: false },
  ];
  await runPublication(options);
  assert.equal(picks[1]?.length, 1);
  assert.doesNotMatch(picks[1]![0]!.label, /Attempt attempt-/);
});

test('a superseding novelty verdict during the slug prompt fences repository creation', async (t) => {
  const { options, events } = await fixture(t);
  options.promptSlug = async ({ initialValue }) => {
    options.readAttempts = async () => [
      {
        ...publicationAttempt(),
        latestNovelty: { id: 'novelty-new', verdict: 'prior_found', checkedAt: date },
      },
    ];
    return initialValue;
  };
  await assert.rejects(runPublication(options), /checks changed/);
  assert.ok(events.includes('replay') && !events.includes('create') && !events.includes('record'));
});

test('reports the exact confirmed receipt when neither persistence write succeeds', async (t) => {
  const { options, github, events } = await fixture(t);
  const publish = github.publish;
  github.publish = async (...args) => {
    const receipt = await publish(...args);
    assert.ok(receipt);
    return { ...receipt, recoveryWarning: 'Could not save the confirmed push receipt.' };
  };
  options.record = async () => {
    throw new Error('full disk');
  };
  await assert.rejects(runPublication(options), (error: unknown) => {
    assert.ok(error instanceof Error);
    for (const value of [
      repo,
      'a'.repeat(40),
      '2026-11-20T00:00:00.000Z',
      'Could not save the confirmed push receipt.',
      options.recoveryParent,
    ]) {
      assert.ok(error.message.includes(value), 'missing ' + value);
    }
    return true;
  });
  assert.ok(!events.includes('draft') && !events.includes('acknowledge'));
});

test('presents the partial outcome, pinned theorem definition and main axiom record independently of helper usage', async (t) => {
  const { options, input } = await fixture(t);
  const pin = 'https://github.com/leanprover-community/mathlib4/blob/' + 'b'.repeat(40) + '/Mathlib/Example.lean';
  const declaration = 'Synthetic.«two  spaces»';
  input.resultFacts = {
    ...input.resultFacts,
    mainDeclaration: declaration,
    importedSource: pin,
    mainUsesNative: false,
    nativeAxioms: ['Synthetic.certificate._native.native_decide.ax_1'],
    axioms: ['propext'],
  };
  input.package.proof = { ...input.package.proof, declarations: [declaration], usesNativeDecide: true };
  input.outreach.question.url =
    'https://papers.example.test/10.0123/Example(1971)?section=[3]&view=full|text&index=\\(a';
  input.resultFacts.reviewedResult +=
    ' See https://oeis.example.test/sequence.\r\n \t\r\nOn statement correspondence: the review covered the named case.';
  input.package.citationUrls = [input.outreach.question.url, pin];
  input.outreach.claim = {
    ...input.outreach.claim,
    outcome: 'partial',
    scope: {
      kind: 'conditional',
      covered: 'Statement correspondence: only the named hypotheses.',
      assumptions: ['On statement correspondence: the original hypotheses apply.'],
    },
  };
  options.author = (request, meter) =>
    meter.request(1, async () => {
      const output = modelOutput(request);
      output.documents['README.md'] = output.documents['README.md']
        .replace('not used.', 'used.')
        .replace('Synthetic.result', declaration)
        .replace('## Proof overview', '    Indented first example.\n\n## Proof overview\n\n    <matrix>\n    a = b');
      Object.assign(output.documents, { 'PROVENANCE.md': 'An unfinished code example\n\n```lean' });
      return { output, spendMicrousd: 1 };
    });
  const runner = options.runner;
  options.runner = {
    async run(work, entry, signal) {
      const readme = await readFile(join(work, 'README.md'), 'utf8');
      assert.match(readme, /Partial answer/);
      assert.match(readme, /Some finite computations were checked by compiled code/);
      assert.match(readme, /Lean compiler and runtime/);
      assert.match(readme, /native evaluation axioms are `Synthetic\.certificate\._native\.native_decide\.ax_1`/);
      const provenance = await readFile(join(work, 'PROVENANCE.md'), 'utf8');
      assert.match(provenance, /## Historical solve record/);
      assert.ok(provenance.includes('\n\nStatement correspondence: only the named hypotheses.'));
      assert.doesNotMatch(readme, /the review covered the named case/);
      assert.ok(!readme.includes('Statement correspondence: only the named hypotheses.'));
      for (const prose of ['the review covered', 'the original hypotheses']) {
        assert.ok(provenance.includes('\n\nOn statement correspondence: ' + prose));
      }
      assert.ok(readme.includes('[Main Lean theorem](<' + pin + '>)'));
      assert.ok(readme.includes('\n    Indented first example.'));
      assert.ok(readme.includes('## Proof overview\n\n    <matrix>\n    a = b'));
      const report = await readFile(join(work, 'VERIFICATION_REPORT.md'), 'utf8');
      assert.ok(report.includes(declaration));
      assert.match(report, /main theorem has no recorded native evaluation axiom/);
      assert.match(report, /Axioms recorded for this declaration: `propext`/);
      assert.match(report, /Local import wrapper/);
      assert.match(
        await readFile(join(work, 'PROVENANCE.md'), 'utf8'),
        /^# Provenance\n\n## README scope review[\s\S]*?## Recorded sources/
      );
      return runner.run(work, entry, signal);
    },
  };
  assert.equal(await runPublication(options), 0);
});

test('publication states the Mac receipt separately from the Linux reproduction host', async (t) => {
  const { options, input } = await fixture(t);
  input.package.proof.verifiedPlatform = 'macOS arm64';
  const runner = options.runner;
  options.runner = {
    async run(work, entry, signal) {
      for (const file of ['README.md', 'VERIFICATION_REPORT.md']) {
        const text = await readFile(join(work, file), 'utf8');
        assert.match(text, /Verified on macOS arm64 with Lean `[^\n]+` and Mathlib revision `[^\n]+`\./);
        assert.match(text, /let readers test reproduction on Linux x86-64/);
      }
      const guide = await readFile(join(work, 'REPRODUCE.md'), 'utf8');
      assert.match(guide, /passing Mac check.*independently test reproduction on Linux x86-64/);
      const script = await readFile(join(work, 'scripts/install-lean.sh'), 'utf8');
      assert.match(script, /Linux x86_64/);
      return runner.run(work, entry, signal);
    },
  };
  assert.equal(await runPublication(options), 0);
});

test('historical solver paragraphs remain intact in provenance', async (t) => {
  const { options, input } = await fixture(t);
  const result = 'The first case holds.\n\nThe second case follows.';
  input.resultFacts.reviewedResult = result;
  input.outreach.statementReview = result;
  const runner = options.runner;
  options.runner = {
    async run(work, entry, signal) {
      const readme = await readFile(join(work, 'README.md'), 'utf8');
      assert.ok(!readme.includes(result));
      assert.ok((await readFile(join(work, 'PROVENANCE.md'), 'utf8')).includes(result));
      return runner.run(work, entry, signal);
    },
  };
  assert.equal(await runPublication(options), 0);
});

test('publication replaces an authored Lean quotation with the checked source and links the exact expanded type', async (t) => {
  const { options, input } = await fixture(t);
  const expanded = Array.from({ length: 766 }, (_, line) => '@OfNat.ofNat.{0} Nat (nat_lit ' + line + ')').join('\n');
  input.package.proof = { ...input.package.proof, statement: expanded, readableStatement: statement };
  const runner = options.runner;
  options.runner = {
    async run(root, entry, signal) {
      const readme = await readFile(join(root, 'README.md'), 'utf8');
      assert.ok(readme.includes(statement));
      assert.ok(!readme.includes('theorem other'));
      assert.ok(!readme.includes(expanded));
      assert.match(readme, /### What Lean checks\s+See the \[checked Lean statement\]\(#the-checked-lean-statement\)/);
      assert.ok(readme.includes('[approved type](evidence/checked-type.txt)'));
      assert.equal(await readFile(join(root, 'evidence/checked-type.txt'), 'utf8'), expanded);
      assert.ok(readme.includes(createHash('sha256').update(expanded).digest('hex')));
      return runner.run(root, entry, signal);
    },
  };
  options.author = (request, meter) =>
    meter.request(1, async () => {
      const output = modelOutput(request);
      output.documents['README.md'] = output.documents['README.md'].replace(
        'The indexed variables',
        '```lean\ntheorem other : True := trivial\n```\n\nThe indexed variables'
      );
      return { output, spendMicrousd: 1 };
    });
  assert.equal(await runPublication(options), 0);
});

test('a valid recorded result cannot mask a conflicting authored trust field', async (t) => {
  const { options, input, events } = await fixture(t);
  input.resultFacts.reviewedResult = 'Statement correspondence: only the finite case is covered.';
  options.author = (request, meter) =>
    meter.request(1, async () => {
      const output = modelOutput(request);
      output.documents['README.md'] = output.documents['README.md'].replace(
        '## Proof overview',
        'Native   evaluation (native_decide) : not used.\n\n## Proof overview'
      );
      return { output, spendMicrousd: 1 };
    });
  await assert.rejects(runPublication(options), /disagrees with the checked evidence/);
  assert.ok(!events.includes('replay') && !events.includes('git'));
});

for (const url of ['https://papers.example.test/v1', 'mailto:reader@example.test']) {
  test('an unrecorded prior-art citation stops replay and repository creation: ' + url, async (t) => {
    const { options, input, events } = await fixture(t);
    input.package.citationUrls = [input.outreach.question.url];
    options.author = (request, meter) =>
      meter.request(1, async () => {
        const output = modelOutput(request);
        Object.assign(output.documents, { 'PRIOR_ART.md': '[Prior result](' + url + ')' });
        return { output, spendMicrousd: 1 };
      });
    await assert.rejects(runPublication(options), /PRIOR_ART.md contains a citation outside/);
    assert.ok(!events.includes('replay') && !events.includes('git'));
  });
}

test('resource-selecting citation fragments keep their recorded identity', async (t) => {
  const { options, input } = await fixture(t);
  input.outreach.question.url = 'https://papers.example.test/#code=verified';
  input.package.citationUrls = [input.outreach.question.url];
  options.author = (request, meter) =>
    meter.request(1, async () => {
      const output = modelOutput(request);
      Object.assign(output.documents, { 'PRIOR_ART.md': '[Paper](https://papers.example.test/#code=different)' });
      return { output, spendMicrousd: 1 };
    });
  await assert.rejects(runPublication(options), /PRIOR_ART.md contains a citation outside/);
});

test('supplies the same client manifest layout used during clean replay', async (t) => {
  const { options, requests } = await fixture(t);
  const runner = options.runner;
  options.runner = {
    async run(work, entry, signal) {
      const citation = JSON.parse(await readFile(join(work, 'CITATION.cff'), 'utf8'));
      assert.equal(citation.title, 'CH-40: A scoped question');
      const readme = await readFile(join(work, 'README.md'), 'utf8');
      assert.ok(readme.startsWith('# CH-40: A scoped question\n'));
      assert.ok(readme.includes('> [Lean-checked](#coldharvest-what-lean-checks)'));
      assert.match(readme, /Main Lean theorem\]\(Synthetic\/Supporting.lean\)/);
      assert.match(readme, /By .*AI assistance/);
      assert.match(readme, /\[Read the proof\]\(PROOF\.md\).*\[Verify independently\]\(REPRODUCE\.md\)[\s\S]*```lean/u);
      const report = await readFile(join(work, 'VERIFICATION_REPORT.md'), 'utf8');
      assert.match(report, /Axioms recorded for this declaration: none/);
      const provenance = await readFile(join(work, 'PROVENANCE.md'), 'utf8');
      assert.match(provenance, /https:\/\/papers.example.test\/v2#section-5/);
      const manifestInstructions = requests[0]!.instructions.find((line) => line.startsWith('SOURCE_SHA256SUMS'));
      assert.ok(manifestInstructions);
      assert.match(manifestInstructions, /relative to the repository root/);
      const lines = (await readFile(join(work, 'SOURCE_SHA256SUMS'), 'utf8')).trimEnd().split('\n');
      for (const line of lines) {
        const hash = createHash('sha256')
          .update(await readFile(join(work, line.slice(66))))
          .digest('hex');
        assert.equal(hash, line.slice(0, 64));
      }
      assert.ok(!(await readdir(work)).includes('original'));
      return runner.run(work, entry, signal);
    },
  };
  assert.equal(await runPublication(options), 0);
});

test('rejects a known oversized source before dispatching the model', async (t) => {
  const { options, input, github, events } = await fixture(t);
  const byteLength = 100 * 1024 * 1024 + 1;
  input.package.checked = [{ ...input.package.checked[0]!, byteLength }, ...input.package.checked.slice(1)];
  github.checkPrerequisites = async (_parent, files, signal) => {
    assert.equal(signal, options.signal);
    assert.ok(files.some((file) => file.path === 'Synthetic/Supporting.lean' && file.byteLength === byteLength));
    throw new Error('GitHub cannot accept a file larger than 100 MiB.');
  };
  await assert.rejects(runPublication(options), /100 MiB/);
  github.checkPrerequisites = async () => {
    throw new Error('Install Git 2.32 or later for private publication.');
  };
  await assert.rejects(runPublication(options), /Git 2.32/);
  assert.ok(!events.includes('model') && !events.includes('replay') && !events.includes('git'));
});

test('refuses signed evidence links before model spend and accepts a shareable reference', async (t) => {
  const { options, input, github, events, lines } = await fixture(t);
  // CH-55532: the refusal ends the command plainly, naming the field, instead of throwing.
  const refused = async () => {
    lines.length = 0;
    assert.equal(await runPublication(options), EXIT.setup);
    assert.match(
      lines.join('\n'),
      /^Publication stopped before anything was created\. A link in the publication input field publicEvidence\[0\]/m
    );
  };
  for (const url of [
    'https://papers.example.test/result?X-Amz-Signature=synthetic-signature',
    'https://papers.example.test/result?X-Goog-Signature=synthetic-signature',
    'https://papers.example.test/result?sig=synthetic-signature',
    '//papers.example.test/result?sig=synthetic-signature',
    '//intranet/result?sig=synthetic-signature',
  ]) {
    input.publicEvidence = ['See ' + url];
    await refused();
  }
  for (const excerpt of [
    '<a href="https://papers.example.test/result?version=2&amp;X-Amz-Signature=synthetic-signature">Source</a>',
    '<img src="/preview?sig=synthetic-signature" alt="Preview">',
    '<img srcset="/plain.svg 1x, /preview,set.svg?sig=synthetic-signature 2x" alt="Preview">',
    ['```lean url="https://files.example.test/proof?sig=synthetic-signature"', 'example : True := trivial', '```'].join(
      '\n'
    ),
    ['```https://files.example.test/proof?sig=synthetic-signature', 'example : True := trivial', '```'].join('\n'),
    '[download](/relative?sig=synthetic-signature)',
    '![download](/relative?sig=synthetic-signature)',
    '[paper](/paper "https://files.example.test/paper?sig=synthetic-signature")',
    '[figure][https://files.example.test/paper?sig=synthetic-signature]\n\n[https://files.example.test/paper?sig=synthetic-signature]: /paper',
    '<video poster="/preview?sig=synthetic-signature"></video>',
    '<form action="/lookup?sig=synthetic-signature"></form>',
    '<video poster="/Private%20fixture%20observation"></video>',
    '<form action="/Private%20fixture%20observation"></form>',
    '[figure][https://files.example.test/Private%20fixture%20observation]\n\n[https://files.example.test/Private%20fixture%20observation]: /paper',
    '[contact](mailto:example@example.test?subject=Private%20fixture%20observation)',
  ]) {
    input.publicEvidence = [excerpt];
    await refused();
  }
  input.publicEvidence = [
    String.raw`{"url":"https:\/\/papers.example.test\/result?label=Private%20fixture%20observation"}`,
  ];
  await refused();
  assert.ok(!events.includes('model'));
  input.publicEvidence = [
    'See https://papers.example.test/result?version=2#lemma-4',
    '{x : Nat //x%2=0}',
    '{x : Nat //[x].length = 1}',
    '[https://arxiv.org]',
    'See [https://arxiv.org].',
    '[https://example.test](https://example.test/paper)',
    '[Source](https://papers.example.test:443)',
    'See <a href="/papers/public">the notes</a>.',
    '![Public plot](/figures/public.svg "A public figure")',
    '<img srcset="/plot,small.svg 1x, /plot,large.svg 2x" alt="Public figure">',
    '[contact](mailto:example@example.test?subject=Public%20question)',
    '```json\n' + String.raw`{"title":"Bounds for $\\binom{n}{k}$"}` + '\n```',
    'The notation `[\\beta]` appears in the result.',
  ];
  options.connectGitHub = async () => ({ ...github, account: { ...github.account, name: 'Acme Inc.' } });
  const author = options.author;
  options.author = async (request, meter, signal, binding) => {
    assert.equal(request.context.copyright, 'Copyright 2026 Acme Inc.');
    return author(request, meter, signal, binding);
  };
  assert.equal(await runPublication(options), 0);
});

test('a selection superseded while the picker is open does not dispatch the author', async (t) => {
  const { options, events } = await fixture(t);
  options.ui.choose = async (_message, _choices, initial) => {
    options.readAttempts = async () => [
      {
        ...publicationAttempt(),
        latestVerification: { id: 'new-check', checkedAt: date, passed: false },
      },
    ];
    return initial;
  };
  await assert.rejects(runPublication(options), /checks changed/);
  assert.ok(!events.includes('model') && !events.includes('git'));
});

test('publication reports an Actions permission warning and retains the successful push', async (t) => {
  const { options, github, records, lines } = await fixture(t);
  const publish = github.publish.bind(github);
  github.publish = async (...args) => {
    const readme = await readFile(join(args[1].root, 'README.md'), 'utf8');
    assert.doesNotMatch(readme, /GitHub Actions|verification workflow|\.github\//iu);
    const receipt = await publish(...args);
    assert.ok(receipt);
    await args[4]?.warn?.('GitHub did not confirm that Actions were disabled.');
    return receipt;
  };
  assert.equal(await runPublication(options), 0);
  assert.ok(lines.includes('GitHub did not confirm that Actions were disabled.'));
  assert.equal(records.length, 1);
});

test('both access modes require explicit route and spend consent before writing documents', async (t) => {
  for (const mode of ['subscription', 'api_key'] as const) {
    const { options, events, lines } = await fixture(t);
    const route = await options.resolveRoute(t.signal);
    options.resolveRoute = async () => ({ ...route, mode });
    options.ui.confirm = async (message) => {
      assert.equal(message, 'Draft the documents and review the README?');
      const shown = lines.join('\n');
      assert.ok(
        shown.includes('OpenAI · ' + route.model + ' · ' + (mode === 'subscription' ? 'subscription' : 'API key'))
      );
      assert.doesNotMatch(publicationWarning, /\bActions\b|incur charges/iu);
      assert.ok(publicationWarnings.every((warning) => !/GitHub Actions|incur charges/i.test(warning)));
      // #179 W8l: an API key says once where it stops; a subscription says no amount.
      if (mode === 'subscription') assert.doesNotMatch(shown, /\$/);
      else assert.match(shown, /^Stops at \$15\.00 of your API key\. A session already running can go past it\.$/m);
      // An API key's route check is paid outside its stop.
      assert.match(
        shown,
        mode === 'subscription' ? /last hour.*small check first\.$/m : /small check first, outside this stop\.$/m
      );
      return false;
    };
    assert.equal(await runPublication(options), 0);
    assert.ok(lines.includes('Publication skipped.'));
    assert.ok(!events.includes('model') && !events.includes('git'));
  }
});

test('workspace reservation fails before model dispatch', async (t) => {
  const { options, events } = await fixture(t);
  const missing = { ...options, workParent: join(options.workParent, 'missing') };
  await assert.rejects(runPublication(missing), /ENOENT/);
  assert.ok(!events.includes('model') && !events.includes('git'));
});

test('cancellation reaches a source reader during staging and cleans up the workspace', async (t) => {
  const { options, input, controller, events } = await fixture(t);
  const nextPath = 'Synthetic/zz-next.lean';
  input.package.checked = [
    ...input.package.checked.slice(1),
    {
      ...input.package.checked[0]!,
      async *open(signal) {
        assert.equal(signal, controller.signal);
        const untilAborted = new Promise<void>((resolve) =>
          signal?.addEventListener('abort', () => resolve(), { once: true })
        );
        setImmediate(() => controller.abort());
        await untilAborted;
        signal?.throwIfAborted();
        yield Buffer.from('-- Exact checked bytes\r\n');
      },
    },
    {
      ...source(nextPath, 'Another public result.'),
      open: () => assert.fail('staging continued after cancellation'),
    },
  ];
  await assert.rejects(runPublication(options), { name: 'AbortError' });
  assert.ok(!events.includes('model') && !events.includes('replay') && !events.includes('git'));
  assert.deepEqual(await readdir(options.workParent), []);
});

test('rejects duplicated citation keys while allowing repeated fields in separate authors', async (t) => {
  const { options, events } = await fixture(t);
  let text: string;
  options.author = (request, meter) =>
    meter.request(1, async () => {
      const output = modelOutput(request);
      output.documents['CITATION.cff'] = text;
      return { output, spendMicrousd: 1 };
    });
  const prefix = '{"cff-version":"1.2.0","title":"A synthetic proof","message":"Cite this",';
  const author = '{"family-names":"Fixture Researcher"}';
  text = prefix + '"authors":[{"family-names":"Wrong account"}],"authors":[' + author + ']}';
  await assert.rejects(runPublication(options), /valid CITATION/);
  text =
    prefix +
    '"authors":[{"family-names":"Wrong account",' +
    String.raw`"family-\u006eames"` +
    ':"Fixture Researcher"}]}';
  await assert.rejects(runPublication(options), /valid CITATION/);
  text = prefix + '"authors":[' + author + ',' + author + ']}';
  await assert.rejects(runPublication(options), /valid CITATION/);
  assert.ok(!events.includes('git'));
  text = prefix + '"authors":[' + author + ',{"family-names":"Fixture Researcher","given-names":"Other"}]}';
  assert.equal(await runPublication(options), 0);
});

test('refuses fenced private JSON and rendered private HTML evidence before dispatch', async (t) => {
  const { options, input, events } = await fixture(t);
  const docker = '{"auths":{"helper.example.test":{},"private.example.test":{"auth":"opaque fixture"}}}';
  input.publicEvidence = ['# Public notes\n\n```json\n' + docker + '\n```'];
  await assert.rejects(runPublication(options), /private material/i);
  input.publicEvidence = ['Public notes:\n\n    ' + docker + '\n'];
  await assert.rejects(runPublication(options), /private material/i);
  input.publicEvidence = ['Public notes: `' + docker + '`'];
  await assert.rejects(runPublication(options), /private material/i);
  input.publicEvidence = ['```YAML\npassword: syntheticword\n```'];
  await assert.rejects(runPublication(options), /private material/i);
  input.publicEvidence = ['```dotenv\nCLIENT_SECRET=syntheticword\n```'];
  await assert.rejects(runPublication(options), /private material/i);
  const privateCode = 'A protected digest-only code excerpt';
  input.exclusions.privateFileSha256 = [
    createHash('sha256')
      .update(privateCode + '\n')
      .digest('hex'),
  ];
  input.publicEvidence = ['Public notes:\n\n```lean\n' + privateCode + '\n```'];
  await assert.rejects(runPublication(options), /private material/i);
  const crlfCode = 'A digest-only excerpt\r\nwith two lines\r\n';
  input.exclusions.privateFileSha256 = [createHash('sha256').update(crlfCode).digest('hex')];
  input.publicEvidence = ['Public notes:\r\n\r\n```text\r\n' + crlfCode + '```'];
  await assert.rejects(runPublication(options), /private material/i);
  input.publicEvidence = ['    ' + crlfCode.replace('with two', '    with two')];
  await assert.rejects(runPublication(options), /private material/i);

  input.publicEvidence = ['See <p>Private <b>fixture</b> observation</p>.'];
  await assert.rejects(runPublication(options), /private material/i);
  assert.ok(!events.includes('model'));
});

test('checks missing and edited source bytes before dispatch and uses each captured source only once', async (t) => {
  const { options, input, events } = await fixture(t);
  const [captured, ...required] = input.package.checked;
  assert.ok(captured);
  input.package.checked = [
    ...required,
    {
      ...captured,
      async *open() {
        await readFile(join(options.workParent, 'missing-input'));
        yield Buffer.alloc(0);
      },
    },
  ];
  await assert.rejects(runPublication(options), /ENOENT/);
  input.package.checked = [...required, { ...captured, sha256: 'b'.repeat(64) }];
  await assert.rejects(runPublication(options), /recorded SHA-256/);
  assert.ok(!events.includes('model'));
  let opened = false;
  input.package.checked = [
    ...required,
    {
      ...captured,
      open(signal) {
        assert.equal(opened, false);
        assert.ok(!events.includes('model'));
        opened = true;
        return captured.open(signal);
      },
    },
  ];
  assert.equal(await runPublication(options), 0);
  assert.equal(opened, true);
});

test('an uncertain repository creation leaves its recovery instruction visible', async (t) => {
  const { options, github, lines } = await fixture(t);
  github.publish = async () => {
    throw new Error('Repository creation could not be confirmed. Recovery files are at /synthetic/recovery.');
  };
  await assert.rejects(runPublication(options), /Recovery files are at \/synthetic\/recovery/);
  assert.equal(lines.filter((line) => line === publicationWarning).length, 1);
  assert.ok(!lines.some((line) => line.startsWith('Pushed ')));
});

test('refuses known private and unreadable staged source bytes before authoring', async (t) => {
  const { options, input, events } = await fixture(t);
  input.package.checked = [
    ...input.package.checked.filter(({ path }) => path !== 'Synthetic/Supporting.lean'),
    source('Synthetic/Supporting.lean', 'Private fixture observation'),
  ];
  await assert.rejects(runPublication(options), /private material/i);
  input.package.checked = [
    ...input.package.checked.filter(({ path }) => path !== 'Synthetic/Supporting.lean'),
    source('evidence/report.pdf', '%PDF-1.7 unreadable public fixture'),
  ];
  await assert.rejects(runPublication(options), /could not be inspected safely/);
  assert.ok(!events.includes('model') && !events.includes('replay') && !events.includes('git'));
  assert.deepEqual(await readdir(options.workParent), []);
});

test('checks the GitHub owner prefix, email and combined Git identity before model dispatch', async (t) => {
  const { options, github, input, events } = await fixture(t);
  for (const protectedIdentity of [
    'https://github.com/' + github.account.login + '/',
    github.account.email,
    github.account.name + ' <' + github.account.email + '>',
  ]) {
    input.exclusions.privateTexts = [protectedIdentity];
    await assert.rejects(runPublication(options), {
      message: 'Publication refused because the package contains private material.',
    });
  }
  assert.ok(!events.includes('model') && !events.includes('replay') && !events.includes('git'));
});

test('an unsupported managed GitHub login is refused before paid confirmation', async (t) => {
  const { options, github, events } = await fixture(t);
  options.connectGitHub = async () => ({ ...github, account: { ...github.account, login: 'researcher_enterprise' } });
  await assert.rejects(runPublication(options), /GitHub account cannot use the current publication repository format/);
  assert.deepEqual(events, ['pick', 'evidence']);
});

test('refuses incomplete proof metadata before model dispatch', async (t) => {
  const { options, input, events } = await fixture(t);
  const proof = input.package.proof;
  for (const malformed of [
    { ...proof, statement: '  ' },
    { ...proof, declarations: [] },
  ]) {
    input.package.proof = malformed;
    await assert.rejects(runPublication(options), /checked Lean statement and at least one verified declaration/);
  }
  assert.ok(!events.includes('model') && !events.includes('git'));
});

for (const [proof, label] of [
  ['NEVER-DISPLAY-ME $x,qquad x$', /PROOF\.md: missing LaTeX backslash/],
  // Panel publish-0114-r1: the delimiter rule has its own fixed label.
  ['Let \\(x_{NEVER-DISPLAY-ME}\\).', /PROOF\.md: math written between \\\( \\\) or \\\[ \\\]/],
] as const)
  test(
    'an author who stops after a rejection leaves a plain rule and measured spend, with no new call · ' +
      proof.slice(0, 4),
    async (t) => {
      const { options, input, events } = await fixture(t);
      const root = await mkdtemp(join(tmpdir(), 'publication-unrepaired-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const provider = await providerNatives(root);
      const profile = profileFixture('solve_preparation');
      Object.assign(profile.model, {
        provider: 'anthropic',
        effort: 'medium',
        modelId: 'claude-sonnet-5-5',
        capabilities: ['isolated_context', 'structured_output'],
      });
      Object.assign(profile.limits, { searchCalls: 0, fetchCalls: 0 });
      const lane = publicationLaneSchema.parse({
        role: 'publish',
        tier: 'frontier',
        instructions: 'Write the documents.',
        defaultCapMicrousd: 15_000_000,
        profile,
      });
      const privacy = await draftPrivacy(input.exclusions);
      options.author = (request, meter, signal) => {
        const executor = () => {
          const adapter = provider.native(join(root, 'executions-' + 'b'.repeat(64)));
          const output = modelOutput(request);
          Object.assign(output.documents, { 'PROOF.md': proof });
          adapter.answer = () => ({ kind: 'publish', ...output });
          const usage = {
            input_tokens: 10,
            output_tokens: 20,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          };
          adapter.scenario = {
            mode: 'no_retrieval',
            toolCalls: 0,
            finalText: 'Done.',
            finalCostUsd: 0.25,
            searchUsage: usage,
            submitUsage: usage,
            modelUsage: {
              'claude-sonnet-5-5': {
                inputTokens: 20,
                outputTokens: 40,
                cacheReadInputTokens: 0,
                cacheCreationInputTokens: 0,
                webSearchRequests: 0,
              },
            },
          };
          return adapter;
        };
        return publicationAuthor(lane, executor, privacy)(request, meter, signal);
      };
      await assert.rejects(runPublication(options), (stop) => {
        assert.ok(stop instanceof PublicationStopError, String(stop));
        assert.match(stop.message, label);
        assert.doesNotMatch(stop.message, /NEVER-DISPLAY-ME/);
        assert.match(stop.spent, /0\.25/);
        assert.match(stop.next, /new paid draft/);
        return true;
      });
      assert.equal((await provider.audits()).filter(({ kind }) => kind === 'dispatch').length, 1);
      assert.ok(!events.includes('create') && !events.includes('push'));
    }
  );

// #143: provider account errors in the native author session are reported in the provider's words, with the
// zero spend the stream proves, and nothing reaches GitHub.
for (const [error, status, text, said] of [
  [
    'billing_error',
    400,
    'Your credit balance is too low to access the Anthropic API.',
    /Anthropic rejected the subscription for the publication author: Your credit balance is too low to access the Anthropic API\. Add credit/,
  ],
  [
    'authentication_error',
    401,
    'Invalid bearer token',
    /Anthropic rejected the subscription credentials for the publication author: Invalid bearer token\. Sign in again/,
  ],
  [
    'model_not_found',
    404,
    'model: claude-sonnet-5-5 was not found',
    /Anthropic does not offer claude-sonnet-5-5 to this subscription for the publication author: model: claude-sonnet-5-5 was not found\. Check the model access/,
  ],
] as const)
  test(
    'an author-session ' + error + ' stops publication with the provider message and proven zero spend',
    async (t) => {
      const { options, input, events } = await fixture(t);
      const root = await mkdtemp(join(tmpdir(), 'publication-account-error-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const provider = await providerNatives(root);
      const profile = profileFixture('solve_preparation');
      profile.model.provider = 'anthropic';
      profile.model.effort = 'medium';
      profile.model.modelId = 'claude-sonnet-5-5';
      profile.model.capabilities = ['isolated_context', 'structured_output'];
      profile.limits.searchCalls = 0;
      profile.limits.fetchCalls = 0;
      const lane = publicationLaneSchema.parse({
        role: 'publish',
        tier: 'frontier',
        instructions: 'Write the documents.',
        defaultCapMicrousd: 15_000_000,
        profile,
      });
      const executions = join(root, 'executions-' + 'b'.repeat(64));
      const executor = () => {
        const adapter = provider.native(executions);
        adapter.scenario = { mode: 'account_error', accountError: { error, status, text } };
        return adapter;
      };
      const author = publicationAuthor(lane, executor, await draftPrivacy(input.exclusions));
      options.author = async (request, meter, signal) => {
        events.push('model');
        return author(request, meter, signal);
      };
      const stopped = await runPublication(options).then(
        () => assert.fail('publication must stop'),
        (error: unknown) => error
      );
      assert.ok(stopped instanceof PublicationStopError, String(stopped));
      assert.match(stopped.message, said);
      assert.doesNotMatch(stopped.message, /could not be measured/);
      assert.equal(stopped.spent, 'nothing');
      assert.match(stopped.kept, /No repository was created/);
      assert.match(stopped.next, /choose the other publication author/);
      assert.ok(events.includes('model') && !events.includes('create') && !events.includes('push'));
      assert.equal((await provider.audits()).filter(({ kind }) => kind === 'dispatch').length, 1);
      // The saved stream ended with its own final result: no stale stop acknowledgement is asked for.
      assert.equal(await publicationAuthorStopUnconfirmed(root, t.signal), false);
    }
  );

test('refuses missing toolchain pins before model dispatch', async (t) => {
  const { options, input, events } = await fixture(t);
  const proof = input.package.proof;
  for (const missing of ['leanVersion', 'mathlibRevision'] as const) {
    input.package.proof = { ...proof, [missing]: '  ' };
    await assert.rejects(runPublication(options), /verified Lean and Mathlib toolchain pins/);
  }
  assert.ok(!events.includes('model') && !events.includes('git'));
});

test('a signed URL in an authored document stops before replay or GitHub creation', async (t) => {
  const { options, events } = await fixture(t);
  options.author = (request, meter) =>
    meter.request(1, async () => {
      events.push('model');
      const output = modelOutput(request);
      output.documents['README.md'] = output.documents['README.md'].replace(
        'The source asks',
        'See https://files.example.test/file?X-Amz-Signature=synthetic-fixture. The source asks'
      );
      return { output, spendMicrousd: 1 };
    });
  await assert.rejects(runPublication(options), /shareable URL/);
  assert.ok(events.includes('model') && !events.includes('replay') && !events.includes('git'));
});

test('publication checks the original subject label before normalizing a GitHub topic', async (t) => {
  const { options, input, events } = await fixture(t);
  input.subjects = ['Private fixture observation'];
  await assert.rejects(runPublication(options), /private material/);
  assert.ok(!events.includes('model') && !events.includes('create') && !events.includes('push'));
});

for (const mode of [
  'previous-opening',
  'editorial',
  'mixed-version',
  'previous-json',
  'mixed-json',
  'legacy-long',
  'legacy-whitespace',
  'legacy-quoted-helper',
  'released-guidance',
  'mixed-guidance',
] as const) {
  test(
    'saved publication authoring requires its intact native cost capture and honors legacy estimates: ' + mode,
    async (t) => {
      const { options, input, requests } = await fixture(t);
      if (mode === 'legacy-long') {
        const full =
          'module\nimport Main\nprivate def localValue : Nat := 1\n-- ' +
          'A'.repeat(42 * 1024) +
          '\ntheorem restated : True := True.intro\n';
        const expanded = '∀ (n : Nat), ' + 'True ∧ '.repeat(6000) + 'True';
        input.package.checked = input.package.checked.map((file) =>
          file.path === 'Verification.lean' ? source(file.path, full) : file
        );
        input.package.proof = {
          ...input.package.proof,
          statement: expanded,
          readableStatement: publicationRestatement(Buffer.from(full), 'restated'),
          restatementDeclaration: 'restated',
        };
        input.outreach.claim = { kind: 'proof', statement: expanded, scope: { kind: 'full' } };
      } else if (mode === 'legacy-whitespace') {
        const full = 'module\nimport\tMain\nopen  scoped BigOperators\ntheorem restated : True := True.intro\n';
        const excerpt = publicationRestatement(Buffer.from(full), 'restated');
        assert.match(excerpt, /theorem restated : True$/u);
        assert.equal(publicationRestatement(Buffer.from(full), 'restated', true), full.trimEnd());
        input.package.checked = input.package.checked.map((file) =>
          file.path === 'Verification.lean' ? source(file.path, full) : file
        );
        input.package.proof = {
          ...input.package.proof,
          statement: 'True',
          readableStatement: excerpt,
          restatementDeclaration: 'restated',
        };
        input.outreach.claim = { kind: 'proof', statement: 'True', scope: { kind: 'full' } };
      } else if (mode === 'legacy-quoted-helper') {
        const full =
          'module\nnamespace A\ntheorem restated : True := True.intro\nend A\ntheorem «unrelated.helper» : True := True.intro\n';
        assert.equal(publicationRestatement(Buffer.from(full), 'A.restated'), full.trimEnd());
        assert.equal(
          publicationRestatement(Buffer.from(full), 'A.restated', true),
          'namespace A\ntheorem restated : True'
        );
        input.package.checked = input.package.checked.map((file) =>
          file.path === 'Verification.lean' ? source(file.path, full) : file
        );
        input.package.proof = {
          ...input.package.proof,
          statement: 'True',
          readableStatement: full.trimEnd(),
          restatementDeclaration: 'A.restated',
        };
        input.outreach.claim = { kind: 'proof', statement: 'True', scope: { kind: 'full' } };
      }
      assert.equal(await runPublication(options), 0);
      const draft = requests[0]!;
      const oldContext =
        mode === 'legacy-long'
          ? publicationRecoveryContexts(draft).find((ctx) =>
              ctx.proof.statement.startsWith('Statement omitted from the author input')
            )
          : mode === 'legacy-whitespace'
            ? publicationRecoveryContexts(draft).find((ctx) => ctx.proof.statement === 'True')
            : mode === 'legacy-quoted-helper'
              ? publicationRecoveryContexts(draft).find(
                  (ctx) => ctx.proof.statement === 'namespace A\ntheorem restated : True'
                )
              : draft.context;
      assert.ok(oldContext);
      if (mode === 'legacy-long') {
        assert.match(oldContext.proof.statement, /^Statement omitted from the author input/);
        assert.match(draft.context.proof.statement, /theorem restated : True/);
        assert.ok(!oldContext.sourceEvidence?.included.some(({ path }) => path === 'Verification.lean'));
        assert.deepEqual(oldContext.sourceEvidence, draft.context.sourceEvidence);
      }
      if (mode === 'legacy-quoted-helper') {
        assert.equal(draft.context.proof.statement, 'True');
        assert.equal(oldContext.proof.statement, 'namespace A\ntheorem restated : True');
      }
      if (mode === 'legacy-whitespace') {
        assert.equal(oldContext.proof.statement, 'True');
        assert.match(draft.context.proof.statement, /theorem restated : True$/u);
      }
      const previousInstructions = draft.instructions.filter(
        (line) => ![...publicationAuthorGuidance, ...publicationStandaloneGuidance].some((added) => line === added)
      );
      const savedDraft = {
        ...draft,
        context: oldContext,
        instructions:
          // 0.1.12–0.1.13 issued the backslash and PRIOR_ART guidance without 0.1.14's two lines; never the reverse.
          mode === 'released-guidance'
            ? draft.instructions.filter((line) => !publicationStandaloneGuidance.some((added) => line === added))
            : mode === 'mixed-guidance'
              ? draft.instructions.filter((line) => !publicationAuthorGuidance.some((added) => line === added))
              : mode === 'mixed-json'
                ? draft.instructions.map((line) =>
                    line === publicationMathInstruction ? previousPublicationMathInstruction : line
                  )
                : mode === 'mixed-version'
                  ? // Never issued: the earlier opening with 0.1.10's display-math line.
                    previousInstructions.map((line) =>
                      line === publicationReadmeInstructions[0] ? previousPublicationReadmeOpening : line
                    )
                  : mode === 'editorial' || mode === 'previous-opening'
                    ? // These openings were issued before 0.1.10, with the earlier display-math line.
                      previousInstructions.map((line) =>
                        line === publicationReadmeInstructions[0]
                          ? mode === 'editorial'
                            ? editorialPublicationReadmeOpening
                            : previousPublicationReadmeOpening
                          : line === publicationMathInstruction
                            ? previousPublicationMathInstruction
                            : line
                      )
                    : previousInstructions,
      };
      if (
        mode === 'editorial' ||
        mode === 'previous-opening' ||
        mode === 'mixed-version' ||
        mode === 'released-guidance' ||
        mode === 'mixed-guidance'
      )
        assert.notDeepEqual(savedDraft.instructions, draft.instructions);
      const root = await mkdtemp(join(tmpdir(), 'publication-saved-cost-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const provider = await providerNatives(root);
      const profile = profileFixture('solve_preparation');
      profile.model.provider = 'anthropic';
      profile.model.effort = 'medium';
      profile.model.modelId = 'claude-sonnet-5-5';
      profile.model.capabilities = ['isolated_context', 'structured_output'];
      profile.limits.searchCalls = 0;
      profile.limits.fetchCalls = 0;
      const lane = publicationLaneSchema.parse({
        role: 'publish',
        tier: 'frontier',
        instructions: 'Write the documents.',
        defaultCapMicrousd: 15_000_000,
        profile,
      });
      const executions = join(root, 'executions-' + 'a'.repeat(64));
      const executor = () => {
        const adapter = provider.native(executions);
        adapter.scenario = { mode: 'no_retrieval', toolCalls: 0, retryNotices: 1, finalCostUsd: 2 };
        adapter.answer = () => ({ kind: 'publish', ...modelOutput(draft) });
        return adapter;
      };
      const signal = t.signal;
      const privacy = await draftPrivacy(input.exclusions);
      await publicationAuthor(lane, executor, privacy)(
        savedDraft,
        {
          request: async (_ceiling, dispatch) => {
            const charge = await dispatch();
            assert.equal(charge.spendMicrousd, null);
            assert.equal(charge.acceptedSubmission, true);
            return charge.output;
          },
        },
        signal
      );
      assert.ok(privacy.authoringExecutionId);
      const history = {
        lane,
        executor,
        root: executions,
        signal,
        draft,
        privacy: () => draftPrivacy(input.exclusions),
        attribution: publicationAttribution(draft.context.author, options.now.getUTCFullYear()),
      };
      // A prompt mixing versions that were never issued together is not recovered.
      const recovered = mode === 'mixed-version' || mode === 'mixed-json' || mode === 'mixed-guidance' ? 0 : 1;
      assert.equal(
        (await Array.fromAsync(savedPublicationAuthors({ ...history, draft: undefined }))).length,
        recovered
      );
      assert.equal((await Array.fromAsync(savedPublicationAuthors(history))).length, recovered);
      if (!recovered) return;
      if (mode === 'legacy-long') {
        const changed = {
          ...draft,
          context: {
            ...draft.context,
            checked: draft.context.checked.map((item) => ({ ...item, sha256: 'a'.repeat(64) })),
          },
        };
        assert.equal((await Array.fromAsync(savedPublicationAuthors({ ...history, draft: changed }))).length, 0);
      }
      const directory = join(executions, privacy.authoringExecutionId);
      assert.equal(await publicationAuthorStopUnconfirmed(root, signal), false);
      const outcome = join(directory, 'outcome.json');
      const oldBinding = join(root, 'executions-' + 'b'.repeat(64));
      const missingReview = 'b2560a12-785b-4d0c-a0b9-19f9d8e12345';
      const marker = join(directory, 'readme-review-' + missingReview + '.json');
      await writeFile(marker, JSON.stringify(missingReview), { mode: 0o600 });
      assert.equal(await publicationAuthorStopUnconfirmed(root, signal), true);
      const reviewCapture = join(directory, missingReview);
      await mkdir(reviewCapture);
      assert.equal(await publicationAuthorStopUnconfirmed(root, signal), true);
      await writeFile(join(reviewCapture, 'prepared.json'), '{}', { mode: 0o600 });
      assert.equal(await publicationAuthorStopUnconfirmed(root, signal), true);
      await rename(marker, marker + '.retained');
      assert.equal(await publicationAuthorStopUnconfirmed(root, signal), false);

      await rename(executions, oldBinding);
      assert.equal(await publicationAuthorStopUnconfirmed(root, signal), true);
      assert.equal((await Array.fromAsync(savedPublicationAuthors(history))).length, 0);
      await rename(oldBinding, executions);
      await rename(outcome, outcome + '.saved');
      assert.equal(await publicationAuthorStopUnconfirmed(root, signal), true);
      assert.equal((await Array.fromAsync(savedPublicationAuthors(history))).length, 0);
      await rename(outcome + '.saved', outcome);
      await legacyPublicationSpend(directory, 100);
      const [older] = await Array.fromAsync(savedPublicationAuthors(history));
      assert.equal(older?.spendMicrousd, 2_000_000);
      await legacyPublicationSpend(directory, 100, true);
      const [oldest] = await Array.fromAsync(savedPublicationAuthors(history));
      assert.equal(oldest?.spendMicrousd, 2_000_000);
      const stdout = join(directory, 'stdout.ndjson');
      await rename(stdout, stdout + '.saved');
      assert.equal((await Array.fromAsync(savedPublicationAuthors(history))).length, 0);
      await rename(stdout + '.saved', stdout);
      await appendFile(stdout, '\n');
      assert.equal((await Array.fromAsync(savedPublicationAuthors(history))).length, 0);
      assert.equal((await provider.audits()).filter(({ kind }) => kind === 'dispatch').length, 1);
    }
  );
}

test('the original paid package clearance covers normalized topics and outreach', async (t) => {
  const { options, input, events } = await fixture(t);
  let original: string | undefined;
  options.packageScanned = async (inventory) => {
    if (original && inventory !== original) throw new Error('Original clearance differs.');
    original = inventory;
    return true;
  };
  assert.equal(await runPublication(options), 0);
  const subjects = input.subjects;
  for (const change of ['topics', 'email']) {
    events.length = 0;
    if (change === 'topics') input.subjects = ['A new subject'];
    else {
      input.subjects = subjects!;
      input.outreach.papers = [{ text: 'New Recipient', authors: [{ name: { start: 0, end: 13 } }] }];
    }
    await assert.rejects(runPublication(options), /Original clearance differs/);
    assert.ok(!events.includes('create') && !events.includes('push'));
  }
});

test('the scanned package survives a private suggested name and failed replay', async (t) => {
  const { options, input, events } = await fixture(t);
  const phrase = 'synthetic-private-phrase';
  input.exclusions.privateTexts = [phrase];
  let placement: 'document' | 'slug' | 'clear' = 'document';
  options.author = (request, meter) =>
    meter.request(1, async () => {
      const output = modelOutput(request);
      if (placement === 'document')
        output.documents['README.md'] = output.documents['README.md'].replace(
          'The source asks',
          phrase + '. The source asks'
        );
      if (placement === 'slug') output.slug = phrase;
      return { output, spendMicrousd: 1 };
    });
  options.packageScanned = async (inventory, suggestion) => {
    assert.match(inventory, /^[a-f0-9]{64}$/);
    assert.equal(Boolean(suggestion), placement === 'clear');
    events.push('cleared');
    return Boolean(suggestion);
  };
  options.promptSlug = async ({ initialValue }) => {
    assert.equal(initialValue, '');
    return 'replacement-name';
  };
  await assert.rejects(runPublication(options), /private material/i);
  assert.ok(!events.includes('cleared') && !events.includes('replay'));
  placement = 'slug';
  assert.equal(await runPublication(options), 0);
  assert.ok(events.includes('push'));
  events.length = 0;
  options.runner.run = async () => {
    events.push('replay');
    return { exitCode: 1 };
  };
  placement = 'clear';
  await assert.rejects(runPublication(options), /verification failed/i);
  assert.deepEqual(
    events.filter((event) => ['cleared', 'replay', 'git'].includes(event)),
    ['cleared', 'replay']
  );
});

test('a partial checked record result cites its incumbent and retains its restricted scope', async (t) => {
  const { options, input, requests, github, drafts } = await fixture(t);
  const record = {
    sourceVersion: 'Dataset 1.0',
    incumbent: 'The incumbent is a lower bound of 10 on the full domain.',
    comparison: null,
  };
  input.outreach.question = { ...input.outreach.question, location: 'Table 2, row 3', record };
  input.outreach.claim = {
    kind: 'proof',
    statement: 'The stronger bound holds for the four specified inputs.',
    scope: {
      kind: 'partial',
      covered: 'The four specified inputs.',
      remaining: 'The other four inputs fall outside this formalization.',
    },
    outcome: 'partial',
  };
  input.outreach.searchLimits = ['A cited source could be read only through its abstract.'];
  const publish = github.publish.bind(github);
  github.publish = async (parent, checked, suggest, prompt, preflight) => {
    const readme = await readFile(join(checked.root, 'README.md'), 'utf8');
    assert.match(readme, /Standing record.*Table 2, row 3, Dataset 1.0/);
    assert.match(readme, /Partial answer/);
    assert.match(await readFile(join(checked.root, 'PROVENANCE.md'), 'utf8'), /The other four inputs fall outside/);
    assert.match(readme, /### Standing record\n\nThe incumbent is a lower bound of 10/);
    assert.doesNotMatch(readme.split('### What Lean checks')[1]!, /The incumbent is a lower bound/);
    assert.doesNotMatch(readme, /earlier equivalent or stronger record/);
    const prior = await readFile(join(checked.root, 'PRIOR_ART.md'), 'utf8');
    assert.match(prior, /could be read only through its abstract/);
    return publish(parent, checked, suggest, prompt, preflight);
  };
  assert.equal(await runPublication(options), 0);
  assert.deepEqual(requests[0]!.context.originalQuestion.record, record);
  assert.match(requests[0]!.instructions.join('\n'), /A partial result supports only its recorded scope/);
  assert.match(drafts[0]!, /addresses only part of the original question/);
  assert.doesNotMatch(drafts[0]!, /Table 2|The other four inputs fall outside/);
});

test('a terminal with cards: the select counts earlier repositories, one card warns, a known failure ends on a stop card', async (t) => {
  const { options, events, picks } = await fixture(t);
  options.showPublished = true;
  options.readAttempts = async () => [
    { ...publicationAttempt(), earlierRepos: ['https://github.com/synthetic-author/earlier'] },
  ];
  const cards: { tone: string; title: string; rows: readonly unknown[] }[] = [];
  options.ui.card = async (card) => {
    cards.push(card);
  };
  options.unreadBylines = () => ['https://example.org/unread-paper'];
  options.author = async (request, meter) =>
    meter.request(5_000_000, async () => ({ output: modelOutput(request), spendMicrousd: null }));
  assert.equal(await runPublication(options), EXIT.setup);
  // #92 B6: the select label stays short; the URLs are in the card.
  assert.match(picks[0]![0]!.label, / · 1 earlier repository$/);
  assert.doesNotMatch(picks[0]![0]!.label, /https:/);
  const [intro, stop] = cards;
  assert.equal(intro?.tone, 'info');
  const rows = JSON.stringify(intro?.rows);
  assert.doesNotMatch(rows, /\bActions\b|incur charges/iu);
  for (const warning of publicationWarnings) assert.ok(rows.includes(warning), warning);
  assert.match(rows, /"label":"Earlier repository","value":"https:\/\/github.com\/synthetic-author\/earlier"/);
  assert.match(rows, /"label":"Byline not read","value":"https:\/\/example.org\/unread-paper/);
  assert.doesNotMatch(rows, /\(s\)/);
  assert.doesNotMatch(rows, /\$/);
  assert.equal(stop?.tone, 'stop');
  assert.equal(stop?.title, 'Publication stopped');
  const stopped = JSON.stringify(stop?.rows);
  assert.match(stopped, /usage could not be measured/);
  // #179 W8l: what was spent stays in the stop's record, not on its card.
  assert.doesNotMatch(stopped, /"label":"Spent"/);
  assert.match(stopped, /No repository was created/);
  assert.ok(!events.includes('create'));
});

test('a publication stop card says what happened and what to do, not what was spent; typed errors keep their handling', async (t) => {
  const { options } = await fixture(t);
  const cards: { rows: readonly unknown[] }[] = [];
  options.ui.card = async (card) => {
    cards.push(card);
  };
  // #179 W8l: what a stop spent is not on its card.
  const spent = () => JSON.stringify(cards.at(-1)?.rows).match(/"label":"Spent"|\$\d/)?.[0];
  // A measured request above its admission is spent, not nothing.
  options.author = async (request, meter) =>
    meter.request(1_000, async () => ({ output: modelOutput(request), spendMicrousd: 5_000 }));
  assert.equal(await runPublication(options), EXIT.setup);
  assert.equal(spent(), undefined);
  // A dispatch that failed after admission has unavailable usage beside what settled before it.
  options.author = async (_request, meter) => {
    await meter.request(10_000, async () => ({ output: null, spendMicrousd: 4_787 }));
    return meter.request(10_000, async () => {
      throw new Error('synthetic provider failure');
    });
  };
  assert.equal(await runPublication(options), EXIT.setup);
  assert.equal(spent(), undefined);
  // A measured request whose receipt could not be saved is spent, not unavailable.
  options.author = async (_request, meter) =>
    meter.request(10_000, async () => {
      throw new PublicationMeasuredError('Could not save the publication usage receipt.', 4_787);
    });
  assert.equal(await runPublication(options), EXIT.setup);
  assert.equal(spent(), undefined);
  assert.match(JSON.stringify(cards.at(-1)?.rows), /Run publish again/);
  // A failure before any request reaches the provider repeats: the card does not advise a plain retry.
  options.author = async () => {
    throw new Error('The publication prompt does not fit its bound.');
  };
  assert.equal(await runPublication(options), EXIT.setup);
  assert.equal(spent(), undefined);
  assert.match(JSON.stringify(cards.at(-1)?.rows), /Nothing was sent to the provider/);
  // A typed error is not a known stop: it keeps its own handling.
  const count = cards.length;
  options.author = async () => {
    throw new TypeError('synthetic defect');
  };
  await assert.rejects(runPublication(options), TypeError);
  assert.equal(cards.length, count + 1);
});

test('scoped publication retains the question and solve restrictions alongside the verified conclusion', async (t) => {
  const { options, input, records } = await fixture(t);
  input.outreach.question.assumptions = 'The graph is finite.';
  input.outreach.claim.scope = {
    kind: 'unknown',
    verificationKind: 'conditional',
    covered: 'Directed graphs.',
    assumptions: ['The graph is nonempty.'],
    formalDisclosure: [
      'Checked conclusion: A reduction exists.',
      'Assuming: Published Theorem 2.',
      'Outside the Lean statement: The analogous independence assertion is open.',
    ],
  };
  const expected = [
    'A reduction exists.',
    'Published Theorem 2',
    'Directed graphs.',
    'The graph is nonempty.',
    'The graph is finite.',
  ];
  const runner = options.runner;
  options.runner = {
    async run(work, entry, signal) {
      const readme = await readFile(join(work, 'README.md'), 'utf8');
      assert.match(readme, /Published Theorem 2/);
      const omitted = 'The analogous independence assertion is open.';
      assert.equal(readme.split(omitted).length, 2);
      assert.ok(readme.includes('### Outside the Lean statement\n\n' + omitted));
      for (const line of readme.split('\n').filter((line) => line.startsWith('# ') || line.startsWith('> '))) {
        assert.ok(!line.includes(omitted));
      }
      assert.doesNotMatch(readme, /Scope stated by the solver:/);
      assert.match(readme, /### Original question assumptions/);
      const report = await readFile(join(work, 'VERIFICATION_REPORT.md'), 'utf8');
      for (const line of ['A reduction exists.', 'Published Theorem 2']) {
        for (const document of [readme, report]) assert.ok(document.includes(line));
      }
      const provenance = await readFile(join(work, 'PROVENANCE.md'), 'utf8');
      for (const line of ['Directed graphs.', 'The graph is nonempty.']) {
        assert.ok(provenance.includes(line) && !readme.includes(line) && !report.includes(line));
      }
      assert.ok(provenance.includes(input.resultFacts.reviewedResult));
      assert.match(provenance, /Directed graphs/);
      return runner.run(work, entry, signal);
    },
  };
  assert.equal(await runPublication(options), 0);
  const body = records[0]!.record.email!.body;
  assert.match(body, /coverage of the original question undetermined/);
  for (const text of expected) assert.ok(!body.includes(text), text);
});

function textContent(node: Element | ElementContent): string {
  return node.type === 'text' ? node.value : node.type === 'element' ? node.children.map(textContent).join('') : '';
}

for (const format of ['structured', 'legacy disclosure', 'legacy full match'] as const) {
  test('only the permitted publication sections contain each record marker — ' + format, async (t) => {
    const { options, input, github } = await fixture(t);
    const approved =
      'ApprovedConclusionMarker. ' + 'An approved clause remains visible. '.repeat(30) + 'LastApprovedClause.';
    const premise = 'ApprovedPremiseMarker.';
    const omitted = 'OmittedClaimMarker.';
    const reference = 'https://papers.example.test/conditional';
    const scoped = format !== 'legacy full match';
    input.resultFacts.reviewedResult = 'SolverAssertionMarker.';
    input.outreach.claim = {
      kind: 'proof',
      statement,
      scope: {
        kind: 'partial',
        covered: 'SolverCoverageMarker.',
        assumptions: ['SolverAssumptionMarker.'],
        remaining: 'SolverRemainingMarker.',
      },
    };
    input.outreach.question.assumptions = 'QuestionAssumptionMarker.';
    input.outreach.reviewedSummary = { result: 'ReviewerSummaryMarker.', hypotheses: 'ReviewerConditionsMarker.' };
    input.outreach.statementReview = 'Publication result: RejectedSummaryMarker.\nPublication hypotheses: none';
    input.outreach.collectionCredit = {
      collection: 'Example Collection',
      entry: '4.2',
      posers: [],
      editors: ['Recorded Editor'],
    };
    input.package.proof.statement = '∀ (ApprovedTypeMarker : Nat), ApprovedTypeMarker = ApprovedTypeMarker';
    if (scoped) {
      const scope = {
        checked: approved,
        omissions: [{ kind: 'independence' as const, claim: omitted }],
        hypotheses: [
          {
            binders: [1],
            statement: premise,
            paper: 'RecordedPaperMarker',
            theorem: 'Theorem 1',
            edition: '2020',
            url: reference,
          },
        ],
      };
      if (format === 'structured') input.formalScope = scope;
      input.outreach.claim.scope.verificationKind = 'conditional';
      input.outreach.claim.scope.formalDisclosure = verificationScopeDetails(scope).map(
        ({ label, value }) => label + ': ' + value
      );
      input.package.citationUrls = [input.outreach.question.url, reference];
    }
    options.author = (request, meter) =>
      meter.request(1, async () => {
        const output = modelOutput(request);
        output.documents['README.md'] =
          output.documents['README.md']
            .replace(/^# [^\n]+/u, '# ModelHeadingMarker')
            .replace(/^> [^\n]+/mu, '> ModelHeadlineMarker.')
            .replace(
              '## Proof overview',
              '### [**What Lean checks**][heading-ref]\n\nModelConclusionMarker.\n\n# AdditionalReportHeadingMarker\n\nReportIntroductionMarker.\n\n## Proof overview'
            )
            .replace(
              '## Discovery and novelty-checking summary',
              '## Discovery and novelty-checking summary\n\nModelVerdictMarker: prior work proves this exact result.'
            ) + '\n[heading-ref]: PROOF.md\n';
        return { output, spendMicrousd: 1 };
      });
    const publish = github.publish.bind(github);
    github.publish = async (...args) => {
      const root = args[1].root;
      const parse = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);
      const sections = new Map<string, string>();
      for (const file of ['README.md', 'PROVENANCE.md', 'VERIFICATION_REPORT.md']) {
        const md = await readFile(join(root, file), 'utf8');
        let section = '';
        for (const block of parse.runSync(parse.parse(md)).children) {
          if (block.type !== 'element') continue;
          if (/^h[1-6]$/u.test(block.tagName)) section = textContent(block);
          const key = file + '/' + section;
          sections.set(key, (sections.get(key) ?? '') + '\n' + textContent(block));
        }
      }
      const locations = (marker: string, file?: string) =>
        [...sections]
          .filter(([key, value]) => (!file || key.startsWith(file + '/')) && value.includes(marker))
          .map(([key]) => key);
      for (const marker of [
        'SolverAssertionMarker',
        'SolverCoverageMarker',
        'SolverAssumptionMarker',
        'SolverRemainingMarker',
      ]) {
        assert.deepEqual(locations(marker), ['PROVENANCE.md/Historical solve record'], marker);
      }
      for (const marker of [
        'ReviewerSummaryMarker',
        'ReviewerConditionsMarker',
        'RejectedSummaryMarker',
        'ModelHeadingMarker',
        'ModelHeadlineMarker',
        'ModelConclusionMarker',
        'ModelVerdictMarker',
      ]) {
        assert.deepEqual(locations(marker), [], marker);
      }
      const readme = 'README.md';
      assert.deepEqual(locations('QuestionAssumptionMarker', readme), ['README.md/Original question assumptions']);
      if (scoped) {
        assert.deepEqual(locations(approved, readme), ['README.md/What Lean checks']);
        assert.deepEqual(locations(premise, readme), ['README.md/Cited published theorems']);
        assert.deepEqual(locations(omitted, readme), ['README.md/Outside the Lean statement']);
      } else assert.ok(locations('ApprovedTypeMarker', readme).includes('README.md/What Lean checks'));
      const markdown = await readFile(join(root, readme), 'utf8');
      assert.equal(markdown.split('\n')[0], '# Example Collection 4.2: A scoped question');
      assert.equal(
        markdown.split('\n').find((line) => line.startsWith('> ')),
        '> [' + (scoped ? 'Lean-checked under a cited hypothesis' : 'Lean-checked') + '](#coldharvest-what-lean-checks)'
      );
      assert.deepEqual(locations('The search was incomplete.', readme), ['README.md/Prior work']);
      return publish(...args);
    };
    assert.equal(await runPublication(options), 0);
  });
}

for (const kind of ['conditional', 'core', 'unconditional'] as const) {
  test('the approved README sections survive conflicting author prose (' + kind + ')', async (t) => {
    const conclusion = 'Every graph G has the stated finite cover.';
    const scope = 'Graphs and alphabets are sets.';
    const condition = 'Fix a group G. It is finite. Fix a field K. It is finite.';
    const premise = 'Every graph embeds into an abelian group.';
    const reference = 'https://papers.example.test/embedding';
    const omitted = 'The corresponding assertion over classes follows informally.';
    const parts: string[][] = [];
    for (const adversarial of [false, true]) {
      const { options, input, github } = await fixture(t);
      input.resultFacts.reviewedResult = conclusion;
      input.outreach.statementReview = [conclusion, scope, condition].join(' ');
      input.outreach.claim = {
        kind: 'proof',
        statement,
        scope: {
          kind: 'full',
          covered: scope,
          assumptions: [condition],
          ...(kind === 'unconditional' ? {} : { verificationKind: kind }),
        },
      };
      if (kind !== 'unconditional') {
        input.formalScope = {
          checked: conclusion,
          omissions: kind === 'core' ? [{ kind: 'provability', claim: omitted }] : [],
          hypotheses:
            kind === 'conditional'
              ? [
                  {
                    binders: [1],
                    statement: premise,
                    paper: 'A. Researcher, Graphs',
                    theorem: 'Theorem 2',
                    edition: '2014',
                    url: reference,
                  },
                ]
              : [],
        };
        input.package.citationUrls = [input.outreach.question.url, reference];
        input.outreach.claim.scope.formalDisclosure = verificationScopeDetails(input.formalScope).map(
          ({ label, value }) => label + ': ' + value
        );
      }
      options.author = (request, meter) =>
        meter.request(1, async () => {
          const output = modelOutput(request);
          const manuscript = output.documents['README.md'];
          if (adversarial) {
            output.documents['README.md'] =
              manuscript
                .replace(
                  '> There is a graph with no single-vertex reduction satisfying the bounds.',
                  '> A model claims this for every class.'
                )
                .replace(
                  '## Proof overview',
                  [
                    '### [**WHAT Lean—checks?!**][review-note]',
                    'A conflicting model conclusion.',
                    '### Scope and assumptions',
                    'A model removed the finiteness restriction.',
                    '## [TrUsT—model!](VERIFICATION_REPORT.md)',
                    'A conflicting model trust claim.',
                    '### Cited published theorems',
                    'A fictional theorem.',
                    '### What is argued informally',
                    'A false informal claim.',
                    '### [**Outside the Lean statement**][review-note]',
                    'A false model omission.',
                    '## Proof overview',
                  ].join('\n\n')
                )
                .replace(
                  '## The checked Lean statement',
                  '## The checked Lean statement\n\nConflicting model quote.\n\n## Encoding notes'
                ) + '\n[review-note]: VERIFICATION_REPORT.md\n';
          } else {
            output.documents['README.md'] = manuscript
              .replace(/^> There is a graph[^\n]+\n\n/mu, '')
              .replace('## The checked Lean statement', '## Encoding notes');
          }
          return { output, spendMicrousd: 1 };
        });
      const publish = github.publish.bind(github);
      github.publish = async (...args) => {
        const readme = await readFile(join(args[1].root, 'README.md'), 'utf8');
        const parser = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);
        const nodes = parser.runSync(parser.parse(readme)).children;
        const blocks = nodes.filter((node) => node.type === 'element');
        const section = (name: string) => {
          const pos = blocks.findIndex((n) => /^h[23]$/u.test(n.tagName) && textContent(n) === name);
          assert.ok(pos >= 0, name);
          const lines: string[] = [];
          for (const block of blocks.slice(pos + 1)) {
            if (/^h[23]$/u.test(block.tagName)) break;
            lines.push(textContent(block));
          }
          return lines.join('\n');
        };
        assert.equal(blocks.filter((n) => textContent(n) === 'What Lean checks').length, 1);
        const box = textContent(blocks.find((n) => n.tagName === 'blockquote')!).trim();
        assert.ok(!box.includes(conclusion));
        assert.ok(section('What Lean checks').includes(kind === 'unconditional' ? statement : conclusion));
        for (const line of [scope, condition]) assert.ok(!readme.includes(line), line);
        if (kind === 'conditional') {
          assert.ok(section('Cited published theorems').includes(premise));
          assert.equal(box, 'Lean-checked under a cited hypothesis');
          assert.ok(readme.includes(reference));
        } else if (kind === 'core') {
          assert.equal(section('Outside the Lean statement'), omitted);
          assert.ok(!box.includes(omitted));
          assert.ok(!textContent(blocks[0]!).includes(omitted));
          assert.equal(readme.split(omitted).length, 2);
        }
        assert.doesNotMatch(
          readme,
          /conflicting model|model removed|model claims|fictional theorem|false informal claim|false model omission/iu
        );
        parts.push([
          box,
          section('What Lean checks'),
          textContent(blocks[0]!),
          section('Trust model'),
          section('The checked Lean statement'),
        ]);
        return publish(...args);
      };
      assert.equal(await runPublication(options), 0);
    }
    assert.deepEqual(parts[0], parts[1]);
  });
}

test('the README omits missing approved prose and never substitutes a reviewer summary', async (t) => {
  for (const scoped of [false, true]) {
    const { options, input, github } = await fixture(t);
    const restriction = 'Both sequences are finite.';
    const approved = 'Two finite sequences with the given coordinates agree.';
    const rejected = 'All sequences agree.';
    input.resultFacts.reviewedResult = approved;
    input.outreach.claim = { kind: 'proof', statement, scope: { kind: 'full', assumptions: [restriction] } };
    input.outreach.reviewedSummary = { result: rejected, hypotheses: 'none' };
    input.outreach.statementReview = 'Publication result: ' + rejected + '\nPublication hypotheses: none';
    if (scoped) {
      input.formalScope = {
        checked: approved,
        hypotheses: [],
        omissions: [{ kind: 'provability', claim: 'The corresponding provability assertion follows informally.' }],
      };
      input.outreach.claim.scope.verificationKind = 'core';
    }
    const publish = github.publish.bind(github);
    github.publish = async (...args) => {
      const readme = await readFile(join(args[1].root, 'README.md'), 'utf8');
      assert.ok(!readme.includes(rejected));
      assert.ok(!readme.includes('Publication result:') && !readme.includes('Publication hypotheses:'));
      assert.ok(readme.includes('### What Lean checks'));
      assert.equal(readme.includes(approved), scoped);
      assert.ok(!readme.includes(restriction));
      assert.ok(readme.includes(statement));
      return publish(...args);
    };
    assert.equal(await runPublication(options), 0);
  }
});
async function checkCh74Scope(t: TestContext, mode: 'approved' | 'rejected') {
  const { options, input, github, records } = await fixture(t);
  const file = (name: string) => readFile(new URL('./fixtures/publication/ch74/' + name, import.meta.url), 'utf8');
  const record = JSON.parse(await file('records.json'));
  const original = record.target.documentedStatus.sources[0];
  const entry = publicationCollectionEntry(record.target.title, original.title, original.locator)!;
  const credit = printedCollectionCredit(
    entry,
    'Editors: E. I. Khukhro and V. D. Mazurov',
    await file('entry.txt'),
    false,
    'Kourovka Notebook'
  )!;
  assert.ok(credit.editors.includes('E. I. Khukhro'));
  const lean = await file('Verification.lean');
  // CH-74's archived PROOF.md predates 0.1.14 and writes math between \( \) and \[ \], which submit now refuses.
  // The draft here is the same text in GitHub's $…$ and $$ form.
  const archivedProof = (await file('PROOF.md'))
    .replace(/^\\[[\]]$/gmu, '$$$$')
    .replace(/\\\(([^\n]*?)\\\)/gu, (_match, formula: string) => '$' + formula + '$');
  const [main, restatement, witness] = record.declarations.map((d: { declaration: string }) => d.declaration);
  input.package.checked = input.package.checked.map((item) =>
    item.path === 'Verification.lean' ? source(item.path, lean) : item
  );
  input.package.proof = {
    ...input.package.proof,
    readableStatement: publicationRestatement(Buffer.from(lean), restatement),
    restatementDeclaration: restatement,
    declarations: [main, restatement, witness],
  };
  input.resultFacts = {
    ...input.resultFacts,
    reviewedResult: record.solve.claim,
    mainDeclaration: main,
    axioms: record.declarations[0].axioms,
    witnesses: [witness],
    nonvacuity: 'conditional_witness',
  };
  input.formalScope = record.scope;
  input.outreach.collectionCredit = credit;
  input.outreach.question = {
    url: original.url,
    location: original.locator,
    assumptions: record.target.typeDetails.assumptionsMarkdown,
  };
  input.outreach.statementReview = record.verification.review.note;
  input.outreach.claim = {
    kind: 'proof',
    statement,
    outcome: record.outcome,
    scope: {
      kind: record.solve.scope.coverage,
      verificationKind: 'conditional',
      covered: record.solve.scope.description,
      assumptions: record.solve.scope.assumptions,
      formalDisclosure: verificationScopeDetails(record.scope).map(({ label, value }) => label + ': ' + value),
    },
  };
  assert.equal(record.novelty.length, 2);
  for (const report of record.novelty) assert.equal(report.resultRevisionId, record.verification.resultRevisionId);
  const current = record.novelty.toSorted((a: { checkedAt: string }, b: { checkedAt: string }) =>
    b.checkedAt.localeCompare(a.checkedAt)
  )[0];
  const novelty = publicationNovelty({
    ...current,
    input: { problem: { sources: [], standingRecord: null } },
    providers: current.reports.map((output: object) => ({
      // The archived record keeps only the reports' public fields; coverage and Lean leads were not recorded.
      delivery: { provider: 'openai', output: { coverage: [], ...output, lean: [] } },
    })),
  });
  assert.equal(novelty?.verdict, 'prior_partial');
  assert.equal(novelty.id, 'd9d21519-5a46-4e82-b81c-74135e05e592');
  input.selection = {
    attemptId: record.attemptId,
    verifyCheckId: record.verification.id,
    noveltyCheckId: novelty.id,
  };
  options.readAttempts = async () => [
    {
      id: record.attemptId,
      target: 'CH-' + record.target.targetNo,
      title: record.target.title,
      result: record.outcome,
      earlierRepos: [],
      latestNovelty: novelty,
      latestVerification: {
        id: record.verification.id,
        passed: record.verification.status === 'passed',
        checkedAt: record.verification.checkedAt,
      },
    },
  ];

  const sources = current.reports.flatMap((report: { sources: { url: string }[] }) => report.sources);
  input.literature = sources;
  input.package.citationUrls = [
    original.url,
    ...record.scope.hypotheses.map((ref: { url: string }) => ref.url),
    ...sources.map((source: { url: string }) => source.url),
  ];
  input.recordedCitations = { urls: input.package.citationUrls, originals: [original] };
  input.informalCitations = reviewedProofCitations(
    [
      {
        relativePath: 'PROOF.md',
        source: archivedProof,
        artifact: {
          id: '20000000-0000-4000-8000-000000000001',
          sha256: createHash('sha256').update(archivedProof).digest('hex'),
          byteLength: Buffer.byteLength(archivedProof),
        },
      },
    ],
    publicationScanner({ privateTexts: [], privateFileSha256: [] })
  );
  assert.deepEqual(
    input.informalCitations.map((citation) => citation.locator),
    ['Theorem 1.4', 'Theorems 2.1 and 2.3', 'Theorem 3.14', 'Theorem 1.6', 'Proposition 1.1']
  );

  input.package.citationUrls = [
    ...new Set([...input.package.citationUrls, ...input.informalCitations.map((item) => item.url)]),
  ];
  input.publicEvidence = [
    JSON.stringify({ review: record.verification.review }),
    JSON.stringify({ novelty: current.reports }),
  ];
  const excludedClaim = record.scope.omissions.at(-1).claim;
  const paraphrase =
    'The existence of the requested class is independent of GB + AC, relative to the consistency of a supercompact cardinal.';
  const originalManuscript = await file('manuscript.md');
  const manuscript =
    mode === 'approved'
      ? originalManuscript
      : originalManuscript
          .replace('The answer depends on the set-theoretic universe.', excludedClaim)
          .replace('## Proof overview', '## Proof overview\n\n' + paraphrase);
  options.reviewReadme = async (review) => {
    assert.deepEqual((review.approvedRecord as { collectionCredit: unknown }).collectionCredit, credit);
    if (mode === 'rejected') {
      const { readme } = review.candidate as { readme: string };
      assert.ok(readme.split('## The question and what is proved')[0]!.includes(excludedClaim));
      assert.ok(readme.includes(paraphrase));
    }
    return { verdict: mode, spendMicrousd: 0 };
  };
  options.author = (request, meter) =>
    meter.request(10, async () => {
      assert.equal(request.context.novelty.verdict, 'prior_partial');
      assert.deepEqual(request.context.citationUrls, input.recordedCitations?.urls);
      assert.ok(!request.context.citationUrls.includes('https://doi.org/10.1070/SM1987v057n01ABEH003062'));
      const output = modelOutput(request);
      // The author cites these same papers through URLs in the selected verification and novelty records.
      Object.assign(output.documents, {
        'PROOF.md': archivedProof
          .replaceAll(
            'https://doi.org/10.1070/SM1987v057n01ABEH003062',
            sources.find((s: { title: string }) => s.title === 'Mixed identities and mixed varieties of groups').url
          )
          .replaceAll('https://arxiv.org/pdf/1104.5689)', 'https://arxiv.org/pdf/1104.5689v2)'),
      });
      output.documents['README.md'] = manuscript + '\n' + request.context.copyright + '\n';
      return { output, spendMicrousd: 1 };
    });
  const publish = github.publish.bind(github);
  github.publish = async (...args) => {
    const readme = await readFile(join(args[1].root, 'README.md'), 'utf8');
    const parser = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);
    const blocks = parser.runSync(parser.parse(readme)).children.filter((node) => node.type === 'element');
    const title = textContent(blocks[0]!);
    const box = textContent(blocks.find((b) => b.tagName === 'blockquote')!).trim();
    const outside = blocks.findIndex((b) => b.tagName === 'h3' && textContent(b) === 'Outside the Lean statement');
    assert.ok(outside > 0);
    assert.equal(title, record.target.title);
    assert.equal(box, 'Lean-checked under a cited hypothesis');
    assert.equal(blocks.filter((b) => b.tagName === 'h1').length, 1);
    assert.ok(blocks.some((b) => textContent(b) === record.scope.checked));
    for (const [i, item] of record.scope.omissions.entries()) {
      assert.equal(textContent(blocks[outside + 1 + i]!), item.claim);
      assert.ok(!title.includes(item.claim) && !box.includes(item.claim));
      assert.deepEqual(
        blocks.filter((b) => textContent(b).includes(item.claim)),
        [blocks[outside + 1 + i]]
      );
    }
    assert.doesNotMatch(readme, /Informal proof only|What is argued informally/iu);
    assert.match(readme, /### What Lean checks/);
    const bibliography = readme.split('### Cited published theorems')[1]!.split('## Proof overview')[0]!;
    assert.ok(bibliography.includes('Przeździecki'));
    const reviewed = bibliography.split('### References cited in the reviewed informal proof')[1]!;
    for (const locator of ['Theorem 1.4', 'Proposition 1.1', 'Theorem 1.6', 'Theorems 2.1 and 2.3'])
      assert.ok(reviewed.includes(locator), locator);
    assert.match(reviewed, /not additional checked Lean hypotheses/);
    const provenance = await readFile(join(args[1].root, 'PROVENANCE.md'), 'utf8');
    assert.ok(provenance.includes('[' + input.outreach.question.location + '](<' + input.outreach.question.url + '>)'));
    assert.match(provenance, /### Reviewed informal proof citations/);

    const literature = readme.split('### Publications discussed in the prior-art review')[1]!;
    for (const name of ['Wilson', 'Anashin']) assert.ok(literature.includes(name));
    assert.doesNotMatch(readme, /### Scope and assumptions/);
    const overview = readme.split('## Proof overview')[1]!.split('## Trust model')[0]!;
    const companion = await readFile(join(args[1].root, 'PROOF.md'), 'utf8');
    const outline = [...companion.matchAll(/^ *## (\d+)\. (.+)$/gmu)].map((m) => m[2]!);
    assert.equal(outline.length, 5);
    if (mode === 'approved') {
      for (const [i, step] of outline.entries()) assert.ok(overview.includes(i + 1 + '. ' + step + '. '));
    } else {
      assert.ok(!readme.includes(paraphrase));
      assert.match(overview, /See the \[proof and its mathematical outline\]/);
    }
    assert.ok(readme.includes('The work was directed by ' + authorName));
    assert.ok(readme.includes('[Kourovka Notebook 10.2]'));
    assert.match(readme, /The search found related or weaker prior work/);
    assert.doesNotMatch(
      readme,
      /Checked conclusion:|Outside the Lean statement:|Assumption stated by the solver:|21tkt\.tex|`https?:/iu
    );
    assert.equal(readme.split('```lean\n')[1]?.split('\n```')[0], lean.trimEnd());
    return publish(...args);
  };
  assert.equal(await runPublication(options), 0);
  assert.equal(records[0]?.record.noveltyCheckId, novelty.id);
  const email = records[0]!.record.email!;
  assert.equal(email.subject, 'Lean-checked result: Kourovka Notebook 10.2');
  assert.match(email.body, /Lean-checked under a cited hypothesis/);
  assert.match(
    email.body,
    /The result depends on the stated hypotheses and is Lean-checked only for the formalized part/
  );
  assert.doesNotMatch(email.body, /21tkt\.tex|Scope stated by the solver/);
}

for (const mode of ['approved', 'rejected'] as const)
  test('CH-74 keeps out-of-Lean assertions in their recorded section after ' + mode + ' scope review', (t) =>
    checkCh74Scope(t, mode)
  );

test('README lists a repeated informal citation once and ships the companion the reviewer saw', async (t) => {
  const { options, input, stagedFiles } = await fixture(t);
  const citation = { label: 'Theorem 1.4', locator: 'Theorem 1.4', url: 'https://example.test/paper' };
  input.informalCitations = [
    { ...citation, path: 'PROOF.md' },
    { ...citation, path: 'appendix.md' },
    { ...citation, label: 'Smith, Theorem 1.4', path: 'notes.md' },
  ];
  let reviewed: string | undefined;
  options.reviewReadme = async (scopeInput) => {
    reviewed = (scopeInput.referenceMaterial as { proposedCompanionProof: string }).proposedCompanionProof;
    return { verdict: 'approved', spendMicrousd: 0 };
  };
  assert.equal(await runPublication(options), 0);
  const readme = stagedFiles().get('README.md')!;
  assert.equal(readme.split('- [Theorem 1.4](<https://example.test/paper>)').length, 2);
  const provenance = stagedFiles().get('PROVENANCE.md')!;
  assert.match(provenance, /PROOF\.md.*Theorem 1\.4/u);
  assert.match(provenance, /appendix\.md.*Theorem 1\.4/u);
  assert.doesNotMatch(readme, /Smith, Theorem 1\.4/u);
  assert.ok(reviewed);
  assert.equal(stagedFiles().get('PROOF.md'), reviewed);
});

test('reviewed proof citations keep lettered and Roman locators and read .markdown witnesses', () => {
  const file = (relativePath: string, source: string) => ({
    relativePath,
    source,
    artifact: {
      id: '20000000-0000-4000-8000-000000000003',
      sha256: createHash('sha256').update(source).digest('hex'),
      byteLength: Buffer.byteLength(source),
    },
  });
  const refs = reviewedProofCitations(
    [
      file(
        'witness.markdown',
        '[Theorem A](https://example.test/a), [Proposition IV](https://example.test/iv), ' +
          '[the theorem I proved](https://example.test/word), [Theorem I used](https://example.test/used), ' +
          '[Smith, Theorem B](https://example.test/b) and [Theorem Ab](https://example.test/ab).'
      ),
    ],
    publicationScanner({ privateTexts: [], privateFileSha256: [] })
  );
  assert.deepEqual(
    refs.map(({ path, locator, url }) => [path, locator, url]),
    [
      ['witness.markdown', 'Theorem A', 'https://example.test/a'],
      ['witness.markdown', 'Proposition IV', 'https://example.test/iv'],
      ['witness.markdown', 'Theorem B', 'https://example.test/b'],
    ]
  );
});

test('reviewed proof citations resolve explicit reference links and preserve the full locator and source path', () => {
  const file = (relativePath: string, source: string) => ({
    relativePath,
    source,
    artifact: {
      id: '20000000-0000-4000-8000-000000000002',
      sha256: createHash('sha256').update(source).digest('hex'),
      byteLength: Buffer.byteLength(source),
    },
  });
  const docs = [
    file(
      'solution.txt',
      '[theorem A.1][paper] and [Proposition 2.1(b)](https://example.test/b).\n\n[paper]: https://example.test/a\n'
    ),
    file('PrivateArchive/PROOF.md', '[Theorem 9](https://example.test/p)'),
    file('PROOF.md', 'Theorem 99 without a link. [Theorem 98](../missing).'),
  ];
  const refs = reviewedProofCitations(
    docs,
    publicationScanner({ privateTexts: ['PrivateArchive'], privateFileSha256: [] })
  );
  assert.deepEqual(
    refs.map((ref) => [ref.path, ref.locator, ref.url]),
    [
      ['solution.txt', 'theorem A.1', 'https://example.test/a'],
      ['solution.txt', 'Proposition 2.1(b)', 'https://example.test/b'],
    ]
  );
});

test('reviewed proof citations exclude whole protected files and never truncate ambiguous locators', () => {
  const file = (relativePath: string, source: string) => ({
    relativePath,
    source,
    artifact: {
      id: '20000000-0000-4000-8000-000000000003',
      sha256: createHash('sha256').update(source).digest('hex'),
      byteLength: Buffer.byteLength(source),
    },
  });
  const protectedFile = file('hidden.md', '[Theorem 12](https://example.test/hidden)');
  const labels = [
    'Theorems 2.1–2.3',
    'Theorem 2.1 (iii)',
    'Theorems 1.2, 1.3, and 1.4',
    'Theorem 3.1′',
    'Theorem 3.1-2',
    'Theorem 3.1/3.2',
    'Theorem 4 and Proposition 7',
  ];
  const refs = reviewedProofCitations(
    [
      protectedFile,
      file('private-inputs/PROOF.md', '[Theorem 14](https://example.test/protected-path)'),
      file('nul.md', '[Theorem 12](https://example.test/hidden)\0'),
      file('comment.md', '[paper <!-- Theorem 42 -->](https://example.test/invisible)'),
      file('unused.md', 'Proof.\n\n[^old]: [Theorem 13](https://example.test/unused)'),
      file('footnote.md', 'Proof[^ok].\n\n[^ok]: [Theorem ~~10~~12](https://example.test/corrected)'),
      file(
        'breaks.md',
        '[Theorem  \n2.1](https://example.test/break) [Theorem 1<br>2](https://example.test/html-break)'
      ),
      file('private.md', 'Private fixture observation [Theorem 13](https://example.test/private)'),
      file('rendered-private.md', 'Private *fixture* observation [Theorem 14](https://example.test/private-rendered)'),
      file('math.md', '$$\n[Theorem 15](https://example.test/math-literal)\n$$'),
      file('deleted-html.md', '[Theorem <del>10</del>12](https://example.test/deleted-digits)'),
      file('deleted-link.md', '<del>[Theorem 16](https://example.test/deleted-link)</del>'),
      file(
        'image-label.md',
        '[Theorem 2![(b)](part-b.svg)](https://example.test/image) [Theorem 3![](part.svg)](https://example.test/unlabelled)'
      ),
      file('proof.md', labels.map((label, ix) => '[' + label + '](https://example.test/' + ix + ')').join('\n')),
    ],
    publicationScanner({
      privateFileSha256: [protectedFile.artifact.sha256],
      privateTexts: ['Private fixture observation'],
    })
  );
  assert.deepEqual(
    refs.map(({ locator }) => locator),
    ['Theorem 12', 'Theorem 2.1', 'Theorem 1 2', 'Theorem 2(b)', ...labels]
  );
});

test('the human README source label and exact provenance locator point to the same recorded URL', async (t) => {
  const { options, input, github } = await fixture(t);
  input.outreach.paperTitle = 'Problems in finite groups';
  input.outreach.question.location = 'chapter.tex:45';
  const publish = github.publish.bind(github);
  github.publish = async (...args) => {
    const readme = await readFile(join(args[1].root, 'README.md'), 'utf8');
    const provenance = await readFile(join(args[1].root, 'PROVENANCE.md'), 'utf8');
    const url = input.outreach.question.url;
    assert.ok(readme.includes('[Problems in finite groups](<' + url + '>)'));
    assert.doesNotMatch(readme, /chapter\.tex:45/u);
    assert.ok(provenance.includes('[chapter.tex:45](<' + url + '>)'));
    return publish(...args);
  };
  assert.equal(await runPublication(options), 0);
});

// Checked source and announcement reference: cozuya/ch127-non-tight-bruhat-cover-in-A-n-2 at 48581a0.
test("CH-127 announces Ghebleh's all-n counterexample and displays the checked source restatement", async (t) => {
  const { options, input, github } = await fixture(t);
  const file = await readFile(new URL('./fixtures/publication/ch127/Verification.lean', import.meta.url));
  const main = 'CH127.cyclic_non_tight_cover';
  const restatement = 'Verification.cyclic_non_tight_cover';
  const witness = restatement + '_joint_witness';
  const readable = file.toString();
  const expanded = '@OfNat.ofNat.{0} Nat (nat_lit 4)';
  const doi = 'https://doi.org/10.1016/j.laa.2014.01.002';
  const arxiv = 'https://arxiv.org/abs/2401.15431';
  input.package.checked = input.package.checked.map((item) =>
    item.path === 'Verification.lean' ? source(item.path, file.toString()) : item
  );
  input.package.proof = {
    ...input.package.proof,
    statement: expanded,
    readableStatement: readable,
    restatementDeclaration: restatement,
    declarations: [main, restatement, witness],
  };
  input.resultFacts = {
    ...input.resultFacts,
    mainDeclaration: main,
    axioms: ['propext', 'Classical.choice', 'Quot.sound'],
    witnesses: [witness],
    nonvacuity: 'witnessed',
  };
  input.outreach.question = { url: doi, location: 'Question 11' };
  input.outreach.paperTitle = 'On maximum chains in the Bruhat order of A(n,2)';
  input.outreach.claim = { kind: 'proof', statement: expanded, scope: { kind: 'full' } };
  input.outreach.sourceCitations = [doi, arxiv];
  input.recordedCitations = {
    urls: [doi, arxiv],
    originals: [doi, arxiv].map((url) => ({ url, title: input.outreach.paperTitle! })),
  };
  input.package.citationUrls = [doi, arxiv];
  const title = 'Non-Tight Bruhat Covers in A(n,2): A Negative Answer to Ghebleh’s Question 11';
  const claim =
    'For every n ≥ 4 there are two binary matrices of line sum two joined by a Bruhat cover with an inversion jump of three.';
  input.resultFacts.reviewedResult = claim;
  input.outreach.statementReview = claim;
  options.author = (request, meter) =>
    meter.request(10, async () => {
      assert.deepEqual(request.context.originalQuestion.sources, input.recordedCitations!.originals);
      const output = modelOutput(request);
      output.documents['README.md'] = publicationManuscript(title, claim, main, request.context.copyright, date)
        .replace(
          'The source asks whether the proposed property always holds. The checked construction answers that question in the stated case.',
          'Ghebleh asks in Linear Algebra and its Applications 446 (2014) whether a tight chain connects every comparable pair. Swapping two rows of a cycle matrix gives a counterexample.'
        )
        .replace('Does the property hold in every case?', 'Does every comparable pair admit a tight chain?')
        .replace('x=x', 'ν(A_n)=2n−3,  ν(C_n)=2n')
        .replace('The checked statement', 'The all-n construction')
        .replace('Other cases', 'Classification of all tight pairs')
        .replace(
          '1. Construct the example.',
          '1. Construct the cycle matrix and swap the first two rows. For n = 4 the inversion numbers are 5 and 8.'
        );
      return { output, spendMicrousd: 1 };
    });
  const publish = github.publish.bind(github);
  github.publish = async (...args) => {
    const readme = await readFile(join(args[1].root, 'README.md'), 'utf8');
    assert.deepEqual(
      readme.split('\n').filter((line) => line.startsWith('## ')),
      [
        '## The question and what is proved',
        '## Proof overview',
        '## Trust model',
        '## Reproduce the verification',
        '## Provenance',
        '## Prior work',
        '## License',
        '## The checked Lean statement',
      ]
    );
    assert.ok(readme.startsWith('# CH-40: A scoped question\n\n**By ' + authorName));
    assert.ok(readme.includes('> [Lean-checked](#coldharvest-what-lean-checks)'));
    assert.ok(readme.includes('```lean\n' + readable.trimEnd() + '\n```'));
    for (const text of [
      doi,
      arxiv,
      'For n = 4',
      witness,
      '`propext`, `Classical.choice`, `Quot.sound`',
      createHash('sha256').update(expanded).digest('hex'),
      '[Full expanded Lean type](evidence/checked-type.txt)',
    ])
      assert.ok(readme.includes(text), text);
    assert.doesNotMatch(readme, /recorded coverage|negative control|success standard|result revision/i);
    assert.match(args[4]?.about?.description ?? '', /CH-40: A scoped question/);
    return publish(...args);
  };
  assert.equal(await runPublication(options), 0);
});

test('an unidentified numbered collection falls back to the target number', () => {
  const input = evidence();
  const outreach = {
    ...input.outreach,
    title: 'Bounds for finite groups',
    novelty: { verdict: 'inconclusive' as const, checkedAt: date },
    collectionCredit: {
      collection: 'the cited collection',
      entry: '10.2',
      editors: [],
      posers: [],
    },
  };
  assert.equal(publicationHeadline(input, outreach, 'CH-74').title, 'CH-74: Bounds for finite groups');
});

test('a current-format introduction cannot supply an opening claim box', () => {
  const copyright = 'Copyright 2026 Fixture.';
  const manuscript = publicationManuscript(
    'Working title',
    'All cases are proved.',
    'Synthetic.result',
    copyright,
    date
  );
  assert.ok(!announcementDraft(manuscript, copyright).intro.includes('All cases are proved.'));
  const current = manuscript.replace('## The checked Lean statement', '## Encoding notes');
  assert.throws(() => announcementDraft(current, copyright), /client supplies the opening claim box/);
  assert.ok(
    announcementDraft(current.replace('> All cases are proved.', ''), copyright).body[0]!.includes(
      '> Does the property'
    )
  );
});

test('formatted, overlong and reserved-title proposals leave the rest of the manuscript available', () => {
  const copyright = 'Copyright 2026 Fixture.';
  const original = publicationManuscript('Working title', 'Author claim.', 'Synthetic.result', copyright, date).replace(
    '## The checked Lean statement',
    '## Encoding notes'
  );
  for (const claim of [
    '**Every** finite example.',
    '$n$ is finite.',
    'The value is 2<sup>n</sup>.',
    'Checked conclusion: The finite bound holds.',
    'Line one.\n> Line two.',
    'Every object qualifies.\n>\n> <div>Only a finite subset qualifies.</div>',
    'Every object qualifies.\n>\n> ```lean\n> theorem only_finite : True := trivial\n> ```',
    'A'.repeat(231),
  ]) {
    const draft = announcementDraft(original.replace('> Author claim.', '> Proposed claim: ' + claim), copyright);
    assert.equal(draft.proposal, undefined);
    assert.match(draft.intro, /The source asks/);
  }
  const reserved = original
    .replace('# Working title', '# What Lean checks')
    .replace('> Author claim.', '> Proposed claim: Every finite object has the property.');
  assert.equal(announcementDraft(reserved, copyright).proposal, undefined);
});

test('a discarded manuscript section preserves surviving list nesting and a cited footnote', () => {
  const copyright = 'Copyright 2026 Fixture.';
  const source = publicationManuscript('Working title', 'Author claim.', 'Synthetic.result', copyright, date)
    .replace(
      '1. Construct',
      '  - ## What Lean checks\n\n    Removed assertion.\n\n    ## Example\n\n    Retained explanation.\n\n1. Construct'
    )
    .replace('> Author claim.', '> Author claim.\n>\n> [first]: https://example.test/first')
    .replace('The source asks', 'A [source][first] and citation[^edition]. The source asks')
    .replace(
      '## Proof overview',
      '### What Lean checks\n\n> [^edition]: Edition of the cited paper.\n\n## Proof overview'
    );
  const parsed = announcementDraft(source, copyright);
  assert.ok(!parsed.body.join('\n').includes('Removed assertion.'));
  assert.ok(parsed.definitions.includes('[^edition]: Edition of the cited paper.'));
  assert.ok(parsed.definitions.includes('[first]: https://example.test/first'));
  const blocks = unified().use(remarkParse).parse(parsed.body[1]!).children;
  assert.equal(blocks[0]?.type, 'list');
  assert.ok(blocks[0]?.type === 'list' && blocks[0].children[0]?.children.some((n) => n.type === 'heading'));
  assert.ok(parsed.body[1]!.includes('Retained explanation.'));
});

test('dangling README fragments preserve Unicode footnotes, inert labels and inbound heading links', () => {
  const original = [
    '# Example',
    '',
    '### [Heading label](#removed)',
    '',
    '### [Nested heading[^nested]](#removed)',
    '',
    '[Nested inbound](#nested-heading).',
    '',
    '### [~~Struck heading[^nested]~~](#removed)',
    '',
    '[Struck inbound](#struck-heading).',
    '',
    '[    Indented](#missing) and [second valid](#heading-label).',
    '',
    '[Inbound](#heading-label) and [valid](folder/../README.md#heading-label).',
    'A citation[^erdős]. [https://example.test](#missing) [reader@example.test](#missing).',
    '$20 [price](./folder/../README.md#missing) $30',
    '',
    '[^erdős]: A recorded footnote.',
    '[^nested]: A nested footnote.',
  ].join('\n');
  const cleaned = withoutDanglingReadmeLinks(original);
  assert.doesNotMatch(cleaned, /\]\([^)]*#(?:missing|removed)\)/u);
  assert.match(cleaned, /\$20 price \$30/u);
  assert.match(cleaned, /\[Inbound\]\(#heading-label\)/u);
  const parser = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);
  const links: string[] = [];
  const text: string[] = [];
  function inspect(node: Root | RootContent | ElementContent) {
    if (node.type === 'element' && node.tagName === 'a') links.push(String(node.properties.href ?? ''));
    if (node.type === 'text') text.push(node.value);
    if ('children' in node) node.children.forEach(inspect);
  }
  inspect(parser.runSync(parser.parse(cleaned)));
  assert.ok(links.some((link) => decodeURIComponent(link).includes('erdős')));
  assert.ok(links.includes('#heading-label'));
  assert.ok(links.includes('#nested-heading'));
  assert.ok(links.some((link) => link.includes('fn-nested')));
  assert.match(cleaned, /Nested heading\[\^nested\]/u);
  assert.match(cleaned, /~~Struck heading\[\^nested\]~~/u);
  assert.ok(links.includes('#struck-heading'));
  assert.match(cleaned, /\[second valid\]\(#heading-label\)/u);
  assert.ok(!links.some((link) => /^https?:|^mailto:/u.test(link)));
  assert.ok(text.join('').includes('https://example.test'));
  assert.ok(text.join('').includes('reader@example.test'));
  const companion = withoutDanglingReadmeLinks(
    '[valid](./x/../README.md#heading-label) [dead](/README.md#gone) [local](#not-readme)',
    publicationReadmeAnchors(cleaned)
  );
  assert.equal(companion, '[valid](./x/../README.md#heading-label) dead [local](#not-readme)');
  for (const label of ['x<sup>2</sup>', 'Steps 1<br>2'])
    assert.throws(
      () =>
        withoutDanglingReadmeLinks('[' + label + '](README.md#gone)', publicationReadmeAnchors(cleaned), 'PROOF.md'),
      /raw HTML/
    );
  assert.equal(
    withoutDanglingReadmeLinks('[Steps 1  \n2](README.md#gone)', publicationReadmeAnchors(cleaned), 'PROOF.md')
      .replace(/&#10;/gu, ' ')
      .replace(/\s+/gu, ' '),
    'Steps 1 2'
  );
});

test('removing a dangling link never forms or retargets an adjacent autolink', () => {
  const anchors = publicationReadmeAnchors('# Intro\n');
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);
  type Node = { tagName?: string; properties?: { href?: unknown }; children?: Node[] };
  const hrefs = (node: Node): string[] =>
    (node.tagName === 'a' ? [String(node.properties?.href)] : []).concat(...(node.children ?? []).map(hrefs));
  const links = (source: string) => hrefs(processor.runSync(processor.parse(source)) as Node);
  for (const [source, expected] of [
    ['[site](README.md#gone)@example.org', []],
    ['[x](README.md#gone)bar@example.org', ['mailto:bar@example.org']],
    ['user@[example](README.md#gone).org', []],
    ['[www](README.md#gone).example.com', []],
    ['[http:](README.md#gone)//x.org', []],
    ['See [the intro](README.md#intro) and [gone](README.md#gone).', ['README.md#intro']],
  ] as const) {
    const cleaned = withoutDanglingReadmeLinks(source, anchors, 'PROOF.md');
    assert.deepEqual(links(cleaned), expected, source + ' => ' + cleaned);
  }
  // A lost autolink cannot authorize a new one elsewhere with the same target.
  assert.throws(
    () =>
      withoutDanglingReadmeLinks(
        '[x](README.md#gone)www&#46;example.org\n\n[www](README.md#gone)&#46;example.org',
        anchors,
        'PROOF.md'
      ),
    /cannot remove a link to a missing section/
  );
  // A long plain label is handled in linear time.
  const long = 'a'.repeat(200_000);
  assert.equal(withoutDanglingReadmeLinks('[' + long + '](README.md#gone)', anchors, 'PROOF.md'), long);
  // An ordinary sentence end needs no emphasis.
  assert.equal(withoutDanglingReadmeLinks('[gone](README.md#gone).', anchors, 'PROOF.md'), 'gone.');
  // An adjacent literal URL keeps its own automatic link and gains no other.
  assert.deepEqual(links(withoutDanglingReadmeLinks('x[.](README.md#gone)www.example.com', anchors, 'PROOF.md')), [
    'http://www.example.com',
  ]);
});

test('plain-view README line fragments are never resolved as rendered headings', () => {
  const anchors = publicationReadmeAnchors('# L3\n\n## Intro\n');
  assert.ok(anchors.has('#l3') && anchors.has('#intro'));
  assert.equal(
    withoutDanglingReadmeLinks(
      '[line](README.md?plain=1#L3) [heading](README.md?plain=1#intro) [rendered](README.md#intro)',
      anchors,
      'PROOF.md'
    ),
    'line heading [rendered](README.md#intro)'
  );
  assert.equal(
    withoutDanglingReadmeLinks('# Intro\n\n[self](?plain=1#intro) [rendered](#intro)\n'),
    '# Intro\n\nself [rendered](#intro)\n'
  );
});

test('the generated package resolves companion links to the final README', async (t) => {
  const { options, github } = await fixture(t);
  options.author = (draft, meter) =>
    meter.request(1, async () => {
      const output = modelOutput(draft);
      Object.assign(output.documents, {
        'PROOF.md':
          '# Proof\n\n[Good](other/../README.md#proof-overview) [Dead](./README.md#removed-section). Corrected: [~~10~~12](README.md#old).',
        'REPRODUCE.md': '$$ unclosed discarded placeholder',
      });
      return { output, spendMicrousd: 1 };
    });
  let reviewedProof: string | undefined;
  options.reviewReadme = async (input) => {
    reviewedProof = (input.referenceMaterial as { proposedCompanionProof: string } | undefined)?.proposedCompanionProof;
    assert.match(reviewedProof!, /Corrected: ~~10~~12\./u);
    assert.doesNotMatch(reviewedProof!, /#old|removed-section/u);
    return { verdict: 'approved', spendMicrousd: 0 };
  };
  const publish = github.publish.bind(github);
  github.publish = async (...args) => {
    const proof = await readFile(join(args[1].root, 'PROOF.md'), 'utf8');
    assert.equal(proof, reviewedProof);
    const parser = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);
    const rendered = parser.runSync(parser.parse(proof));
    assert.ok(JSON.stringify(rendered).includes('"tagName":"del"'));
    assert.match(proof, /\[Good\]\(other\/\.\.\/README\.md#proof-overview\) Dead\./u);
    assert.doesNotMatch(proof, /removed-section/u);
    return publish(...args);
  };
  assert.equal(await runPublication(options), 0);
});

test('the status anchor survives model anchors and only resolved README fragments remain linked', async (t) => {
  const { options, github } = await fixture(t);
  options.author = (request, meter) =>
    meter.request(1, async () => {
      const output = modelOutput(request);
      output.documents['README.md'] =
        output.documents['README.md']
          .replace(
            'The source asks',
            [
              '<a NAME="coldharvest-what-lean-checks"></a>',
              '',
              '<a id="other-id">An introductory note.</a> [Limits][scope-ref], [steps](#proof-overview),',
              '[missing](./README.md#obsolete), [example](#example-1). The source asks',
            ].join('\n')
          )
          .replace(
            '## Proof overview',
            [
              '### Example',
              '',
              'One example.',
              '',
              '### Example',
              '',
              'Another example.',
              '',
              '### [Coldharvest  what Lean checks™](#unresolved-collision)',
              '',
              'GitHubSlugCollisionMarker.',
              '',
              '### What Lean ~~checks~~',
              '',
              'WrongDestinationMarker.',
              '',
              '### Scope and assumptions',
              '',
              'RemovedScopeMarker.',
              '',
              '## Proof overview',
            ].join('\n')
          ) + '\n[scope-ref]: #scope-and-assumptions\n';
      return { output, spendMicrousd: 1 };
    });
  const publish = github.publish.bind(github);
  github.publish = async (...args) => {
    const readme = await readFile(join(args[1].root, 'README.md'), 'utf8');
    assert.match(readme, /> \[Lean-checked\]\(#coldharvest-what-lean-checks\)/u);
    assert.equal(readme.match(/<a\b/giu)?.length, 1);
    assert.match(readme, /<a name="coldharvest-what-lean-checks"><\/a>\n\n### What Lean checks/u);
    assert.doesNotMatch(readme, /WrongDestinationMarker|RemovedScopeMarker|GitHubSlugCollisionMarker|other-id/u);
    assert.match(
      readme,
      /An introductory note\. Limits, \[steps\]\(#proof-overview\),\nmissing, \[example\]\(#example-1\)/u
    );
    return publish(...args);
  };
  assert.equal(await runPublication(options), 0);
});

test('announcement links retain query parameters, footnotes and reference definitions around replaced blocks', async (t) => {
  const { options, input, github } = await fixture(t);
  const paper = 'https://papers.example.test/article?volume=9&issue=4';
  input.outreach.sourceCitations = [paper];
  input.package.citationUrls = [paper, input.outreach.question.url];
  options.author = (request, meter) =>
    meter.request(10, async () => {
      const output = modelOutput(request);
      output.documents['README.md'] =
        output.documents['README.md']
          .replace('\n\n>', '\n\n[q]: ' + input.outreach.question.url + '\n\n>')
          .replace('The source asks', 'The [paper][p] presents the [question][q].[^note] The source asks') +
        '\n\n[^note]: A note about the source edition.\n';
      output.documents['README.md'] = output.documents['README.md'].replace(
        '## Proof overview',
        '### What Lean checks\n\n> [p]: ' + paper + '\n\n## Proof overview'
      );
      return { output, spendMicrousd: 1 };
    });
  const publish = github.publish.bind(github);
  github.publish = async (...args) => {
    const readme = await readFile(join(args[1].root, 'README.md'), 'utf8');
    const parser = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);
    const paragraph = parser
      .runSync(parser.parse(readme))
      .children.find(
        (b) => b.type === 'element' && b.tagName === 'p' && textContent(b).startsWith('The paper presents')
      );
    assert.ok(
      paragraph?.type === 'element' &&
        paragraph.children.some(
          (a) => a.type === 'element' && a.tagName === 'a' && textContent(a) === 'paper' && a.properties.href === paper
        )
    );
    assert.ok(readme.includes('[q]: ' + input.outreach.question.url));
    assert.ok(readme.includes('[^note]: A note about the source edition.'));
    assert.ok(readme.includes('(<https://papers.example.test/article?volume=9&amp;issue=4>)'));
    assert.ok(readme.includes('The search was incomplete.'));
    return publish(...args);
  };
  assert.equal(await runPublication(options), 0);
});

test('the longest target and combined scope disclosures fit the actual standalone About field', () => {
  const input = evidence();
  input.package.proof = { ...input.package.proof, usesNativeDecide: true };
  input.outreach.claim = {
    kind: 'proof',
    statement: 'P',
    outcome: 'partial',
    scope: { kind: 'unknown', verificationKind: 'core' },
  };
  const description = publicationHeadline(
    input,
    { ...input.outreach, title: 'A'.repeat(1000), novelty: { verdict: 'inconclusive', checkedAt: date } },
    'CH-40'
  ).description;
  assert.match(description, /Lean-checked \(core claim\).*Partial answer.*unknown.*native Lean.*Target: CH-40/u);
  assert.ok(description.length <= 350);
});

test('go-v2.57: a statement whose fidelity is not a plain match says so in the About field', () => {
  const notes = {
    matches: null,
    stronger: 'The Lean statement proves more than the problem asks.',
    weaker: 'The Lean statement is weaker than the problem asks.',
    different: 'The Lean statement differs from the problem as asked.',
    disputed: 'Whether the Lean statement matches the problem is disputed.',
  } as const;
  for (const [label, note] of Object.entries(notes) as [keyof typeof notes, string | null][]) {
    const input = evidence();
    input.fidelity = { label, unread: [], redraft: null };
    input.package.proof = { ...input.package.proof, usesNativeDecide: true };
    input.outreach.claim = {
      kind: 'proof',
      statement: 'P',
      outcome: 'partial',
      scope: { kind: 'unknown', verificationKind: 'core' },
    };
    // The longest target still fits the About field with the note.
    const { description } = publicationHeadline(
      input,
      { ...input.outreach, title: 'A'.repeat(1000), novelty: { verdict: 'inconclusive', checkedAt: date } },
      'CH-40'
    );
    assert.ok(description.length <= 350, label);
    if (note) assert.ok(description.includes(note), description);
    else assert.doesNotMatch(description, /Lean statement (?:proves|is weaker|differs)|disputed/u);
  }
  // Panel b1-r2: a scope the review did not confirm is not stated as the checked conclusion.
  for (const label of ['matches', 'stronger', 'weaker', 'different', 'disputed'] as const) {
    const input = evidence();
    input.fidelity = { label, unread: [], redraft: null };
    input.formalScope = {
      checked: 'The drafter reads this type as the core claim.',
      omissions: [{ kind: 'provability', claim: 'Provability in the named theory.' }],
      hypotheses: [],
    };
    const { description } = publicationHeadline(
      input,
      { ...input.outreach, novelty: { verdict: 'inconclusive', checkedAt: date } },
      'CH-40'
    );
    assert.equal(
      description.includes('Checked conclusion: The drafter reads this type as the core claim.'),
      label === 'matches' || label === 'stronger',
      label + ': ' + description
    );
  }
});
for (const [kind, disclosure] of [
  ['unknown', 'The scope of this result is unknown.'],
  ['conditional', 'The result is conditional.'],
] as const) {
  test(
    'the claim box and repository description disclose ' + kind + ' coverage without a reviewed summary',
    async (t) => {
      const { options, input, github } = await fixture(t);
      input.outreach.claim.scope = { kind };
      const publish = github.publish.bind(github);
      github.publish = async (...args) => {
        const readme = await readFile(join(args[1].root, 'README.md'), 'utf8');
        assert.ok(readme.includes('> [Lean-checked](#coldharvest-what-lean-checks)'));
        assert.ok(readme.includes(disclosure));
        assert.ok(args[4]?.about?.description.includes(disclosure));
        return publish(...args);
      };
      assert.equal(await runPublication(options), 0);
    }
  );
}

for (const useExcerpt of [true, false]) {
  test('publication keeps the checked source out of authoring with excerpt mode ' + useExcerpt, async (t) => {
    const { options, input, requests, github } = await fixture(t);
    const full =
      [
        'namespace Verification',
        'theorem restated : True := ' + (useExcerpt ? 'trivial' : 'by trivial'),
        'theorem witness : True := by',
        '  -- WitnessOnlyMarker',
        '  trivial',
        'end Verification',
      ].join('\n') + '\n';
    const expanded = 'True';
    const readableStatement = publicationRestatement(Buffer.from(full), 'Verification.restated');
    const authorText = useExcerpt ? 'namespace Verification\ntheorem restated : True' : expanded;
    input.package.proof = {
      ...input.package.proof,
      statement: expanded,
      readableStatement,
      restatementDeclaration: 'Verification.restated',
    };
    input.outreach.claim = { kind: 'proof', statement: expanded, scope: { kind: 'full' } };
    input.package.checked = input.package.checked.map((item) =>
      item.path === 'Verification.lean' ? source(item.path, full) : item
    );
    const publish = github.publish.bind(github);
    github.publish = async (...args) => {
      const readme = await readFile(join(args[1].root, 'README.md'), 'utf8');
      assert.ok(readme.includes(full));
      assert.equal(await readFile(join(args[1].root, 'Verification.lean'), 'utf8'), full);
      return publish(...args);
    };
    assert.equal(await runPublication(options), 0);
    assert.equal(requests[0]?.context.claim.statement, authorText);
    assert.equal(requests[0]?.context.proof.statement, authorText);
    assert.doesNotMatch(JSON.stringify(requests[0]), /WitnessOnlyMarker/);
  });
}

test('a short checked declaration survives a file-sized author excerpt limit', async (t) => {
  const { options, input, requests, github } = await fixture(t);
  const sourceText =
    'module\nimport Main\nprivate def localValue : Nat := 1\n-- ' +
    'A'.repeat(42 * 1024) +
    '\ntheorem restated : True := True.intro\n';
  const excerpt = publicationRestatement(Buffer.from(sourceText), 'restated');
  assert.match(excerpt, /preceding file context omitted\.\ntheorem restated : True$/u);
  assert.equal(publicationRestatement(Buffer.from(sourceText), 'restated', true), sourceText.trimEnd());
  input.package.proof = {
    ...input.package.proof,
    statement: 'True',
    readableStatement: excerpt,
    restatementDeclaration: 'restated',
  };
  input.outreach.claim = { kind: 'proof', statement: 'True', scope: { kind: 'full' } };
  input.package.checked = input.package.checked.map((file) =>
    file.path === 'Verification.lean' ? source(file.path, sourceText) : file
  );
  const publish = github.publish.bind(github);
  github.publish = async (...args) => {
    assert.ok((await readFile(join(args[1].root, 'README.md'), 'utf8')).includes(sourceText));
    assert.equal(await readFile(join(args[1].root, 'Verification.lean'), 'utf8'), sourceText);
    return publish(...args);
  };
  assert.equal(await runPublication(options), 0);
  assert.equal(requests[0]?.context.proof.statement, excerpt);
  assert.ok(Buffer.byteLength(requests[0]!.context.proof.statement) < 1024);
});

test('a large file quotes a declaration after a comment closer from the command token', async (t) => {
  const big = '-- ' + 'A'.repeat(42 * 1024) + '\n';
  const closer = '/- context\n  note -/ public theorem restated : True := True.intro\n';
  // Simple module context quotes the declaration alone.
  const simple = 'module\nimport Main\n' + big + closer;
  assert.equal(publicationRestatement(Buffer.from(simple), 'restated'), 'public theorem restated : True');
  assert.equal(
    publicationRestatement(Buffer.from(simple), 'restated', false, true),
    '  note -/ public theorem restated : True'
  );
  // A local definition makes the short author-only excerpt with its header.
  const sourceText = 'module\nimport Main\nprivate def localValue : Nat := 1\n' + big + closer;
  const excerpt = publicationRestatement(Buffer.from(sourceText), 'restated');
  assert.equal(
    excerpt,
    '-- Checked source excerpt for restated; preceding file context omitted.\npublic theorem restated : True'
  );
  // The #72 excerpt began at the masked line start and is kept only for saved-draft recovery.
  const earlier = publicationRestatement(Buffer.from(sourceText), 'restated', false, true);
  assert.equal(
    earlier,
    '-- Checked source excerpt for restated; preceding file context omitted.\n  note -/ public theorem restated : True'
  );
  // Ordinary indentation still quotes the same bytes as before.
  const indented = 'module\nimport Main\n' + big + '  public theorem restated : True := True.intro\n';
  assert.equal(
    publicationRestatement(Buffer.from(indented), 'restated'),
    publicationRestatement(Buffer.from(indented), 'restated', false, true)
  );
  // A private declaration name cannot be identified from the file; quote it whole.
  const hidden = 'module\nimport Main\n' + big + '-/ private theorem restated : True := True.intro\n';
  assert.equal(publicationRestatement(Buffer.from(hidden), 'Main.restated'), hidden.trimEnd());

  const { options, input, requests } = await fixture(t);
  input.package.proof = {
    ...input.package.proof,
    statement: 'True',
    readableStatement: excerpt,
    restatementDeclaration: 'restated',
  };
  input.outreach.claim = { kind: 'proof', statement: 'True', scope: { kind: 'full' } };
  input.package.checked = input.package.checked.map((file) =>
    file.path === 'Verification.lean' ? source(file.path, sourceText) : file
  );
  const statements: string[] = [];
  options.recoverAuthors = async function* (request) {
    for (const context of publicationRecoveryContexts(request)) statements.push(context.proof.statement);
  };
  assert.equal(await runPublication(options), 0);
  assert.equal(requests[0]?.context.proof.statement, excerpt);
  assert.ok(statements.includes(earlier), 'the #72 excerpt remains a recovery input');
});

test('a draft whose earlier excerpt was the whole file recovers its signature selection', async (t) => {
  const line = '/- ' + 'A'.repeat(40 * 1024) + ' -/ public theorem restated : True := True.intro\n';
  const sourceText = 'module\nimport Main\nprivate def localValue : Nat := 1\n' + line;
  const excerpt = publicationRestatement(Buffer.from(sourceText), 'restated');
  assert.match(excerpt, /omitted\.\npublic theorem restated : True$/u);
  assert.equal(publicationRestatement(Buffer.from(sourceText), 'restated', false, true), sourceText.trimEnd());
  const { options, input, requests } = await fixture(t);
  input.package.proof = {
    ...input.package.proof,
    statement: 'True',
    readableStatement: excerpt,
    restatementDeclaration: 'restated',
    restatementSignature: 'theorem restated : True',
    restatementSignatureNameChecked: true,
  };
  input.outreach.claim = { kind: 'proof', statement: 'True', scope: { kind: 'full' } };
  const signature = 'theorem restated : True';
  const log = Buffer.concat([
    Buffer.from('Checked build.\n\nDeclaration types and transitive axioms:\n'),
    verificationCommandLog({
      args: ['lean', '/audit.lean'],
      outcome: 'exited',
      exitCode: 0,
      stderr: '',
      outputLimited: false,
      stdout: JSON.stringify({
        separateRestatementSignature: true,
        nativeSites: [],
        modules: ['Verification'],
        hasRestatement: true,
        witnessRequired: false,
        witnessed: false,
        declarations: [
          {
            declaration: 'restated',
            role: 'restatement',
            elaboratedType: 'True',
            typeRepresentation: null,
            axioms: [],
          },
        ],
      }),
    }),
    Buffer.from(
      '\nOptional restatement signature receipt:\n' +
        JSON.stringify({ output: { declaration: 'restated', signature }, outcome: 'exited', exitCode: 0 }) +
        '\n'
    ),
  ]);
  input.package.checked = [
    ...input.package.checked.filter(({ path }) => path !== 'Verification.lean' && path !== 'evidence/build.log'),
    source('Verification.lean', sourceText),
    source('evidence/build.log', log.toString('utf8')),
  ];
  const statements: string[] = [];
  options.recoverAuthors = async function* (request) {
    for (const context of publicationRecoveryContexts(request)) statements.push(context.proof.statement);
  };
  assert.equal(await runPublication(options), 0);
  // The current author request uses the short excerpt; the earlier whole-file excerpt
  // was over the limit, so the earlier request used the checked signature.
  assert.equal(requests[0]?.context.proof.statement, excerpt);
  assert.ok(statements.includes(signature), 'the earlier signature selection is a recovery input');
});

test('an unknown large local definition falls back with bounded lexical work', () => {
  const full =
    'module\nimport Main\ndef localValue /- ' +
    'a'.repeat(200_000) +
    ' -/ : Nat := 1 + 1\ntheorem restated : True := True.intro\n';
  assert.equal(publicationRestatement(Buffer.from(full), 'restated'), full.trimEnd());
});

test('guillemets in comments and strings do not make a simple declaration identity ambiguous', () => {
  const statement = 'theorem restated : "«x»" = "«x»"';
  const full = '-- see «Lemma 1»\n' + statement + ' := rfl\n';
  assert.equal(publicationRestatement(Buffer.from(full), 'restated'), statement);
});

for (const [declaration, certifiedType] of [
  ['«A.B».t', 'False → False'],
  ['A.B.t', 'True'],
] as const) {
  test('quoted namespace identity falls back to the certified type: ' + declaration, async (t) => {
    const { options, input, requests, github } = await fixture(t);
    const full = [
      'namespace «A.B»',
      'theorem t : False → False := id',
      'end «A.B»',
      'namespace A.B',
      'theorem t : True := True.intro',
      'end A.B',
      '',
    ].join('\n');
    const readableStatement = publicationRestatement(Buffer.from(full), declaration);
    assert.equal(readableStatement, full.trimEnd());
    assert.equal(publicationRestatement(Buffer.from(full), declaration, true), full.trimEnd());
    input.package.proof = {
      ...input.package.proof,
      statement: certifiedType,
      readableStatement,
      restatementDeclaration: declaration,
    };
    input.outreach.claim = { kind: 'proof', statement: certifiedType, scope: { kind: 'full' } };
    input.package.checked = input.package.checked.map((item) =>
      item.path === 'Verification.lean' ? source(item.path, full) : item
    );
    const publish = github.publish.bind(github);
    github.publish = async (...args) => {
      assert.equal(await readFile(join(args[1].root, 'Verification.lean'), 'utf8'), full);
      return publish(...args);
    };
    assert.equal(await runPublication(options), 0);
    assert.equal(requests[0]?.context.claim.statement, certifiedType);
    assert.equal(requests[0]?.context.proof.statement, certifiedType);
  });
}

for (const nameChecked of [false, true]) {
  test(
    'publication quotes the bound Lean signature, keeps the complete source and puts trust links above the quote' +
      ' (name checked: ' +
      nameChecked +
      ')',
    async (t) => {
      const { options, input, requests, github } = await fixture(t);
      const declaration = 'Verification.restated';
      const signature = 'theorem Verification.restated (n : Nat) : n = n';
      const full = 'module\nimport Main\n' + signature + ' := rfl\n-- WitnessOnlyMarker\n';
      const checked = source('Verification.lean', full);
      const log = Buffer.concat([
        Buffer.from('Checked build.\n\nDeclaration types and transitive axioms:\n'),
        verificationCommandLog({
          args: ['lean', '/audit.lean'],
          outcome: 'exited',
          exitCode: 0,
          stderr: 'diagnostic\nstderr:\ncontinued diagnostic',
          outputLimited: false,
          stdout: JSON.stringify({
            ...(nameChecked ? { separateRestatementSignature: true } : { restatementSignature: signature }),
            nativeSites: [],
            modules: ['Verification'],
            hasRestatement: true,
            witnessRequired: false,
            witnessed: false,
            declarations: [
              {
                declaration,
                role: 'restatement',
                elaboratedType: '∀ (n : Nat), n = n',
                typeRepresentation: null,
                axioms: [],
              },
            ],
          }),
        }),
        ...(nameChecked
          ? [
              Buffer.from(
                '\nOptional restatement signature receipt:\n' +
                  JSON.stringify({ output: { declaration, signature }, outcome: 'exited', exitCode: 0 }) +
                  '\n'
              ),
            ]
          : []),
      ]);
      const recorded = source('evidence/build.log', log.toString('utf8'));
      input.package.checked = [
        ...input.package.checked.filter(({ path }) => path !== checked.path && path !== recorded.path),
        checked,
        recorded,
      ];
      input.package.proof = {
        ...input.package.proof,
        restatementDeclaration: declaration,
        restatementSignature: signature,
        restatementSignatureNameChecked: nameChecked,
      };
      const publish = github.publish.bind(github);
      github.publish = async (...args) => {
        const root = args[1].root;
        const readme = await readFile(join(root, 'README.md'), 'utf8');
        if (nameChecked) {
          assert.ok(readme.includes('```lean\n' + signature + '\n```'));
          assert.doesNotMatch(readme, /WitnessOnlyMarker/);
        } else {
          assert.ok(readme.includes(full));
          assert.doesNotMatch(readme, /Lean reported this signature/);
        }
        assert.equal(await readFile(join(root, 'Verification.lean'), 'utf8'), full);
        const statement = readme.indexOf('## The checked Lean statement');
        const leanBlock = readme.indexOf('```lean\n' + (nameChecked ? signature : 'module'));
        const expanded = readme.indexOf('evidence/checked-type.txt');
        assert.ok(expanded > statement && expanded < leanBlock);
        for (const early of ['## Trust model', '## Reproduce the verification']) {
          const offset = readme.indexOf(early);
          assert.ok(offset >= 0 && offset < statement, early);
        }
        return publish(...args);
      };
      assert.equal(await runPublication(options), 0);
      assert.equal(requests[0]?.context.proof.statement, nameChecked ? signature : input.package.proof.statement);
      assert.doesNotMatch(JSON.stringify(requests[0]), /WitnessOnlyMarker/);
    }
  );
}

test('publication preserves the legacy author request for a long type with no safe source excerpt', async (t) => {
  const { options, input, requests } = await fixture(t);
  const full = 'module\nimport Main\ntheorem restated : True := by\n  -- WitnessOnlyMarker\n  trivial\n';
  const expanded = '∀ (n : Nat), ' + 'True ∧ '.repeat(4700) + 'True';
  input.package.checked = input.package.checked.map((file) =>
    file.path === 'Verification.lean' ? source(file.path, full) : file
  );
  input.package.proof = {
    ...input.package.proof,
    statement: expanded,
    readableStatement: full.trimEnd(),
    restatementDeclaration: 'restated',
  };
  input.outreach.claim = { kind: 'proof', statement: expanded, scope: { kind: 'full' } };
  assert.equal(await runPublication(options), 0);
  const context = requests[0]!.context;
  assert.equal(
    context.proof.statement,
    'Statement omitted from the author input because of its size. The client inserts the complete checked source into the README.'
  );
  assert.equal(context.claim.statement, context.proof.statement);
  assert.doesNotMatch(JSON.stringify(context), /WitnessOnlyMarker/);
});

for (const mode of ['skip', 'typed', 'recorded', 'no-terminal', 'no-byline', 'unreadable-byline'] as const) {
  test('publication uses target-version poser credit independently of the source byline: ' + mode, async (t) => {
    const { options, input, github, records, events } = await fixture(t);
    const editors = ['recorded', 'no-byline', 'unreadable-byline'].includes(mode)
      ? []
      : ['E. I. Khukhro', 'V. D. Mazurov'];
    const recordedNames = ['Anashin, V. S.', 'ジョン・スミス\u0000'];
    const names = mode === 'recorded' ? ['Anashin, V. S.', 'ジョン・スミス\\u{0}'] : ['علی\u200Cرضا'];
    const versionId = '00000000-0000-4000-8000-000000000042';
    input.poserAttribution = publicationPoserAttribution({
      versionId,
      workType: 'open_problem',
      typeDetails: { attributedProblemAuthors: mode === 'recorded' ? recordedNames : ['\u200b'] },
    })!;
    if (editors.length)
      input.outreach.collectionCredit = { collection: 'Kourovka Notebook', entry: '11.3', posers: [], editors };
    input.outreach.papers = editors.map((editor) => ({
      text: editor,
      authors: [{ name: { start: 0, end: editor.length } }],
    }));
    const creditPoser = mode === 'typed' || mode === 'recorded';
    input.outreach.question.location = 'Problem 11.3';
    if (mode === 'typed' || mode === 'unreadable-byline')
      input.outreach.papers = [{ text: 'An unusable byline\u200F', authors: [{ name: { start: 0, end: 19 } }] }];
    options.ui.card = async ({ subject, rows }) => {
      if (subject !== 'Publish · CH-40') return;
      if (mode === 'typed') assert.match(JSON.stringify(rows), /A name you enter will appear in the repository/);
      if (mode === 'no-byline') assert.match(JSON.stringify(rows), /If you skip, no email draft will be written/);
      if (mode === 'typed' || mode === 'unreadable-byline')
        assert.match(JSON.stringify(rows), /The source byline could not be used/);
      events.push('disclosure');
    };
    let prompts = 0;
    options.ui.inputText = async (prompt, initial, validate) => {
      prompts++;
      assert.equal(prompt, 'Who posed this problem? (Enter to skip)');
      assert.equal(initial, '');
      assert.ok(events.includes('disclosure'));
      assert.ok(!events.includes('model'));
      assert.equal(validate(names[0]!), undefined);
      assert.equal(validate(''), undefined);
      assert.match(validate('\u200b') ?? '', /visible name/);
      assert.equal(validate('  Jo\u0301se O’Connor・李  '), undefined);
      for (const character of [
        '\t',
        '\u0000',
        '\u007f',
        '\u0085',
        '\u061c',
        '\u200e',
        '\u200f',
        '\u202a',
        '\u202e',
        '\u2066',
        '\u2069',
      ])
        assert.match(validate(character + names[0]) ?? '', /control characters/);
      assert.equal(validate('𠀀'.repeat(publicationPoserMaxLength / 2)), undefined);
      assert.match(validate('𠀀'.repeat(publicationPoserMaxLength / 2 + 1)) ?? '', /shorter name/);
      return mode === 'typed' ? ' ' + names[0] + ' ' : '';
    };
    options.ui = publicationWorkflowUi(options.ui, {
      env: {},
      stdin: Object.assign(new PassThrough(), { isTTY: mode !== 'no-terminal' }),
      stdout: { isTTY: true, write() {} },
    });
    options.author = async (request, meter) =>
      meter.request(1, async () => {
        events.push('model');
        const output = modelOutput(request);
        const citation = JSON.parse(output.documents['CITATION.cff']);
        citation.message = 'The problem was posed by Wrong Poser.';
        output.documents['CITATION.cff'] = JSON.stringify(citation);
        return { output, spendMicrousd: 1 };
      });
    const reviewReadme = options.reviewReadme;
    options.reviewReadme = async (...args) => {
      assert.deepEqual((args[0].approvedRecord as { poserNames: string[] }).poserNames, creditPoser ? names : []);
      return reviewReadme(...args);
    };
    const publish = github.publish.bind(github);
    github.publish = async (...args) => {
      const readme = await readFile(join(args[1].root, 'README.md'), 'utf8');
      const citation = JSON.parse(await readFile(join(args[1].root, 'CITATION.cff'), 'utf8'));
      assert.ok(!readme.includes('\u0000'));
      for (const text of [readme.replaceAll('\\\\', '\\'), citation.message]) {
        if (creditPoser) assert.doesNotMatch(text, /11\.3/);
        for (const name of names) assert.equal(text.includes(name), creditPoser);
        assert.equal(text.includes('Collection edited by E. I. Khukhro and V. D. Mazurov'), editors.length > 0);
      }
      assert.doesNotMatch(JSON.stringify(citation.authors), /Anashin|Khukhro|Mazurov|علی/);
      assert.doesNotMatch(citation.message, /Wrong Poser/);
      const provenance = await readFile(join(args[1].root, 'PROVENANCE.md'), 'utf8');
      assert.match(provenance.split('## Recorded sources')[1]!, /Problem 11\.3/);
      return publish(...args);
    };
    if (mode === 'unreadable-byline') {
      await assert.rejects(runPublication(options), /Publication outreach requires readable text/);
      assert.equal(prompts, 1);
      assert.ok(!events.includes('model') && !events.includes('git'));
      return;
    }
    assert.equal(await runPublication(options), 0);
    assert.equal(prompts, mode === 'recorded' || mode === 'no-terminal' ? 0 : 1);
    const { record } = records[0]!;
    assert.deepEqual(
      record.ownerProvidedPoser,
      mode === 'typed' ? { name: names[0], targetVersionId: versionId } : undefined
    );
    assert.doesNotMatch(record.email?.body ?? '', /in your paper/);
    const recipients = creditPoser ? names : editors;
    assert.deepEqual(
      record.email?.to,
      recipients.length ? recipients.map((name) => ({ name, email: null })) : undefined
    );
  });
}

test('private or uninspectable recorded poser credit stops before paid drafting', async (t) => {
  const { options, input, events } = await fixture(t);
  const raw = ' Ada\nBrown ';
  const record = (...names: string[]) =>
    publicationPoserAttribution({
      versionId: '00000000-0000-4000-8000-000000000042',
      workType: 'open_problem',
      typeDetails: { attributedProblemAuthors: names },
    })!;
  input.exclusions.privateFileSha256 = [createHash('sha256').update(raw).digest('hex')];
  input.poserAttribution = record(raw);
  await assert.rejects(runPublication(options), /private material/i);
  input.exclusions.privateFileSha256 = [];
  input.exclusions.privateTexts = ['Ada Brown'];
  input.poserAttribution = record('Ada *Brown*');
  await assert.rejects(runPublication(options), /private material/i);
  input.exclusions.privateTexts = ['Ada Brown and Ben Jones'];
  input.poserAttribution = record('Ada Brown', 'Ben Jones');
  await assert.rejects(runPublication(options), /private material/i);
  assert.ok(!events.includes('model') && !events.includes('git'));
});

test('publishing without a readable name records the push and writes no outreach draft', async (t) => {
  const { options, input, drafts, lines, records } = await fixture(t);
  input.outreach.papers = [];
  assert.equal(await runPublication(options), 0);
  assert.equal(records.length, 1);
  assert.equal(records[0]!.record.email, null);
  assert.deepEqual(drafts, []);
  assert.match(lines.join('\n'), /No author or poser could be read from the source\. No draft created or email sent/);
});

test('panel b1-r2: with no outreach draft, an unreadable source byline does not stop publication', async (t) => {
  const { options, input, records, drafts } = await fixture(t);
  input.fidelity = { label: 'disputed', unread: [], redraft: null };
  delete input.poserAttribution;
  input.outreach.papers = [{ text: 'An unusable byline\u200F', authors: [{ name: { start: 0, end: 19 } }] }];
  assert.equal(await runPublication(options), 0);
  assert.equal(records[0]!.record.email, null);
  assert.deepEqual(drafts, []);
  // The same byline still stops a publication that would write a draft.
  const matched = await fixture(t);
  matched.input.fidelity = { label: 'matches', unread: [], redraft: null };
  delete matched.input.poserAttribution;
  matched.input.outreach.papers = input.outreach.papers;
  await assert.rejects(runPublication(matched.options), /Publication outreach requires readable text/);
});

test('go-v2.57: a statement whose fidelity is in question is published with its label and no outreach draft', async (t) => {
  for (const label of ['weaker', 'different', 'disputed', 'stronger'] as const) {
    const { options, input, drafts, lines, records, github } = await fixture(t);
    input.fidelity = { label, unread: [], redraft: null };
    let readme = '';
    const publish = github.publish.bind(github);
    github.publish = async (...args) => {
      readme = await readFile(join(args[1].root, 'README.md'), 'utf8');
      return publish(...args);
    };
    assert.equal(await runPublication(options), 0, label);
    assert.equal(records.length, 1);
    const claimBox = readme.split('\n').find((line) => line.startsWith('> [Lean-checked'))!;
    if (label === 'stronger') {
      // A statement that proves more than asked still counts: its draft is written as before.
      assert.ok(records[0]!.record.email, label);
      assert.match(claimBox, /The Lean statement proves more than the problem asks\./u);
      assert.doesNotMatch(lines.join('\n'), /The statement match is in question/u);
      continue;
    }
    assert.equal(records[0]!.record.email, null, label);
    assert.deepEqual(drafts, []);
    assert.match(lines.join('\n'), /The statement match is in question\. No draft created or email sent\./u);
    assert.doesNotMatch(lines.join('\n'), /No author or poser could be read/u);
    assert.match(claimBox, /The Lean statement (?:is weaker than|differs from)|is disputed/u);
  }
});

test('a second check that never finished is not published as a dispute', async (t) => {
  const { options, input, github } = await fixture(t);
  input.fidelity = { label: 'disputed', unread: [], redraft: null };
  input.secondCheckMissing = 'approved';
  let readme = '';
  const publish = github.publish.bind(github);
  github.publish = async (...args) => {
    readme = await readFile(join(args[1].root, 'README.md'), 'utf8');
    return publish(...args);
  };
  assert.equal(await runPublication(options), 0);
  const claimBox = readme.split('\n').find((line) => line.startsWith('> [Lean-checked'))!;
  assert.match(claimBox, /One model review approved the Lean statement; the second, independent check of it did not/u);
  assert.doesNotMatch(readme, /disputed/u);
});

test('Gyires keeps the 4×4 bound, open general case and native certificate trust visible', async (t) => {
  const { options, input, github } = await fixture(t);
  const main = 'Gyires.gyires_4x4';
  input.package.proof = { ...input.package.proof, declarations: [main], usesNativeDecide: true };
  input.resultFacts = { ...input.resultFacts, mainDeclaration: main, mainUsesNative: true };
  input.outreach.claim = {
    kind: 'proof',
    statement,
    scope: { kind: 'partial', remaining: 'The conjecture for general n remains open.' },
  };
  input.resultFacts.reviewedResult =
    'For 4×4 doubly stochastic matrices the permanent inequality holds, with equality exactly at the matrix whose entries are all ¼.';
  input.outreach.statementReview = input.resultFacts.reviewedResult;
  options.author = (request, meter) =>
    meter.request(10, async () => {
      const output = modelOutput(request);
      output.documents['README.md'] = publicationManuscript(
        'Gyires’ permanent inequality for 4×4 doubly stochastic matrices',
        'For 4×4 doubly stochastic matrices the permanent inequality holds, with equality exactly at the matrix whose entries are all ¼.',
        main,
        request.context.copyright,
        date
      )
        .replace(
          'Does the property hold in every case?',
          'For 4×4 doubly stochastic matrices, does the permanent satisfy this bound? The general-n conjecture remains open.'
        )
        .replace(
          'x=x',
          String.raw`128\,\mathrm{per}(A)^2 \ge 3[\mathrm{per}(AA^T)+\mathrm{per}(A^TA)+2\mathrm{per}(A^2)]`
        );
      return { output, spendMicrousd: 1 };
    });
  const publish = github.publish.bind(github);
  github.publish = async (...args) => {
    const readme = await readFile(join(args[1].root, 'README.md'), 'utf8');
    assert.ok(readme.includes('> [Lean-checked](#coldharvest-what-lean-checks)'));
    const math = readme.split('## The question and what is proved')[1]!.split('## Proof overview')[0]!;
    assert.match(math, /4×4 doubly stochastic matrices/);
    assert.match(math, /general-n conjecture remains open/);
    assert.match(
      await readFile(join(args[1].root, 'PROVENANCE.md'), 'utf8'),
      /The conjecture for general n remains open/
    );
    assert.match(readme, /Lean compiler and runtime/);
    return publish(...args);
  };
  assert.equal(await runPublication(options), 0);
});

for (const [outsideKind, checked, premise, omission, falseClaim] of [
  [
    'independence',
    'The object-level equivalence holds.',
    'ZFC with a supercompact cardinal is consistent.',
    'The equivalence is independent of Gödel–Bernays set theory with choice.',
    'Lean proves independence over Gödel–Bernays set theory with choice.',
  ],
  [
    'relative_consistency',
    'The positive extension is consistent.',
    'PA is consistent.',
    'If PA is consistent, then PA + X is consistent.',
    'If PA is consistent, X is independent of PA.',
  ],
] as const) {
  test('publication never promotes an editorial proposal outside the checked conclusion: ' + outsideKind, async (t) => {
    const { options, input, github } = await fixture(t);
    const reference = 'https://papers.example.test/conditional';
    input.formalScope = {
      checked,
      omissions: [{ kind: outsideKind, claim: omission }],
      hypotheses: [
        {
          binders: [1],
          statement: premise,
          paper: 'Recorded paper',
          theorem: 'Theorem 1',
          edition: '2020',
          url: reference,
        },
      ],
    };
    input.outreach.claim.scope = { kind: 'full', verificationKind: 'conditional', covered: checked };
    input.package.citationUrls = [input.outreach.question.url, reference];
    options.author = (request, meter) =>
      meter.request(1, async () => {
        const output = modelOutput(request);
        output.documents['README.md'] = output.documents['README.md']
          .replace(/^# [^\n]+/u, '# ' + falseClaim)
          .replace(/^> [^\n]+/mu, '> Proposed claim: ' + falseClaim)
          .replace(
            '## The question and what is proved',
            '## The question and what is proved\n\n| Property | Proved in Lean? |\n| --- | --- |\n| ' +
              omission +
              ' | Yes |\n\n| Claim | Lean verification status |\n| --- | --- |\n| ' +
              omission +
              ' | Lean-checked |\n'
          );
        return { output, spendMicrousd: 1 };
      });
    options.reviewReadme = async () => ({ verdict: 'approved', spendMicrousd: 0 });
    const publish = github.publish.bind(github);
    github.publish = async (...args) => {
      const readme = await readFile(join(args[1].root, 'README.md'), 'utf8');
      const opening = readme.split('## The question and what is proved')[0]!;
      assert.ok(!opening.includes(falseClaim));
      assert.match(opening, /Lean-checked under a cited hypothesis/);
      const parser = unified().use(remarkParse).use(remarkGfm).use(remarkRehype);
      const rendered = parser.runSync(parser.parse(readme));
      const blocks = rendered.children.filter((node): node is Element => node.type === 'element');
      assert.ok(blocks.some((block) => textContent(block) === checked));
      assert.ok(blocks.some((block) => textContent(block).includes(premise)));
      assert.ok(blocks.some((block) => textContent(block) === omission));
      assert.ok(
        !blocks.filter((block) => block.tagName === 'table').some((block) => textContent(block).includes(omission))
      );
      const description = args[4]?.about?.description ?? '';
      assert.ok(!description.includes(falseClaim));
      assert.ok(description.includes(checked));
      assert.ok(description.includes(premise));
      assert.ok(description.length <= 350);
      return publish(...args);
    };
    assert.equal(await runPublication(options), 0);
  });
}

test('an explanatory encoding table is not a competing verification inventory', () => {
  const copyright = 'Copyright 2026 Fixture.';
  const manuscript = publicationManuscript('Working title', 'A claim.', 'Synthetic.result', copyright, date).replace(
    '## Proof overview',
    '### Encoding example\n\n| Notation | Meaning |\n| --- | --- |\n| n | Formalized as Fin n |\n\n## Proof overview'
  );
  const draft = announcementDraft(manuscript, copyright);
  assert.match(draft.body[0]!, /Formalized as Fin n/);
});

test('About includes the complete recorded domain and premise when they fit', () => {
  const input = evidence();
  input.formalScope = {
    checked: 'The sequences agree.',
    omissions: [],
    hypotheses: [
      { binders: [1], statement: 'A', paper: 'P', theorem: 'T', edition: '2020', url: 'https://example.test/p' },
    ],
  };
  input.outreach.claim.scope = { kind: 'full', verificationKind: 'conditional', covered: 'Finite sequences only.' };
  const result = publicationHeadline(
    input,
    { ...input.outreach, novelty: { verdict: 'inconclusive', checkedAt: date } },
    'CH-40'
  );
  assert.ok(result.description.includes('The sequences agree.'));
  assert.match(result.description, /Lean hypotheses: A/);
  assert.match(result.description, /Reviewed result scope: Finite sequences only\./);
  input.outreach.claim.scope.covered = 'Restricted domain ' + 'A'.repeat(400);
  const fallback = publicationHeadline(
    input,
    { ...input.outreach, novelty: { verdict: 'inconclusive', checkedAt: date } },
    'CH-40'
  );
  assert.ok(!fallback.description.includes('The sequences agree.'));
  assert.match(fallback.description, /See the checked statement/);
  assert.ok(fallback.description.includes('CH-40') && fallback.description.length <= 350);
});

for (const kind of ['partial', 'unknown'] as const) {
  test('About keeps the reviewed ' + kind + ' answer separate from a conditional checked core', async (t) => {
    const { options, input, github } = await fixture(t);
    input.resultFacts.reviewedResult = 'A wider informal consequence.';
    input.formalScope = {
      checked: 'The finite sequences\n\nagree.',
      omissions: [{ kind: 'provability', claim: 'The wider informal consequence.' }],
      hypotheses: [
        {
          binders: [1],
          statement: 'Existence of A.',
          paper: 'P',
          theorem: 'Theorem 1',
          edition: '2020',
          url: 'https://papers.example.test/p',
        },
      ],
    };
    input.package.citationUrls = [input.outreach.question.url, 'https://papers.example.test/p'];
    input.outreach.claim.scope =
      kind === 'partial'
        ? {
            kind,
            remaining: 'Other cases.',
            covered: 'Finite sequences.',
            assumptions: ['Reviewed condition B.'],
            verificationKind: 'conditional',
          }
        : {
            kind,
            covered: 'Finite sequences.',
            assumptions: ['Reviewed condition B.'],
            verificationKind: 'conditional',
          };
    input.outreach.question.assumptions = 'Original domain C.';
    const publish = github.publish.bind(github);
    github.publish = async (...args) => {
      const about = args[4]?.about?.description ?? '';
      assert.ok(about.length <= 350 && !/\r|\n/u.test(about));
      assert.match(about, /Lean-checked under a cited hypothesis/);
      assert.match(about, kind === 'partial' ? /Partial answer/ : /scope of this result is unknown/);
      assert.match(about, /Checked conclusion: The finite sequences agree\./);
      assert.match(about, /Lean hypotheses: Existence of A\./);
      assert.match(about, /Reviewed result scope: Finite sequences\./);
      assert.match(about, /Reviewed result assumptions: Reviewed condition B\./);
      assert.match(about, /Original question assumptions: Original domain C\./);
      assert.doesNotMatch(about, /wider informal consequence/iu);
      return publish(...args);
    };
    assert.equal(await runPublication(options), 0);
  });
}

test('About does not substitute original-question assumptions for a missing result premise', () => {
  const input = evidence();
  input.formalScope = { checked: 'P holds.', omissions: [], hypotheses: [] };
  input.outreach.question.assumptions = 'None.';
  input.outreach.claim.scope = { kind: 'conditional', covered: 'P holds.' };
  const description = publicationHeadline(
    input,
    { ...input.outreach, novelty: { verdict: 'inconclusive', checkedAt: date } },
    'CH-40'
  ).description;
  assert.doesNotMatch(description, /Checked conclusion:/);
  assert.match(description, /See the checked statement/);
  input.outreach.claim.scope.covered = 'P holds';
  const changedPunctuation = publicationHeadline(
    input,
    { ...input.outreach, novelty: { verdict: 'inconclusive', checkedAt: date } },
    'CH-40'
  ).description;
  assert.doesNotMatch(changedPunctuation, /Checked conclusion:/);
  assert.match(changedPunctuation, /See the checked statement/);
});

test('About fallback identifies a target assertion without calling it the checked conclusion', () => {
  const input = evidence();
  const outreach = {
    ...input.outreach,
    title: 'Every graph has the reduction property. ' + 'X'.repeat(500),
    novelty: { verdict: 'inconclusive' as const, checkedAt: date },
  };
  const short = publicationHeadline(input, outreach, 'CH-40');
  assert.match(short.description, /Target: CH-40\./);
  assert.match(short.description, /See the checked statement/);
  assert.ok(short.description.length <= 350);
  const huge = publicationHeadline(input, outreach, 'CH-40' + 'x'.repeat(500));
  assert.ok(huge.description.length <= 350 && huge.description.includes('CH-40'));
  input.formalScope = { checked: 'There is a finite counterexample.', hypotheses: [], omissions: [] };
  input.outreach.claim.scope = { kind: 'full', covered: 'Full coverage.' };
  assert.match(
    publicationHeadline(input, { ...outreach, claim: input.outreach.claim }, 'CH-40').description,
    /Checked conclusion: There is a finite counterexample/
  );
});

for (const verdict of ['approved', 'rejected', 'unavailable'] as const) {
  test('publication applies the full README scope review: ' + verdict, async (t) => {
    const { options, input, github, events, records } = await fixture(t);
    input.formalScope = {
      checked: 'ApprovedConclusion: the bound holds for finite graphs.',
      omissions: [{ kind: 'provability', claim: 'OutsideMarker: all classes satisfy the bound.' }],
      hypotheses: [],
    };
    const scopeMarkers = ['IntroMarker', 'TableMarker', 'QuoteMarker', 'HeadingMarker', 'ProvenanceMarker'];
    options.author = (request, meter) =>
      meter.request(2000, async () => {
        const output = modelOutput(request);
        output.documents['README.md'] = output.documents['README.md']
          .replace(/^# [^\n]+/mu, '# Short reviewed result')
          .replace(/^> [^\n]+/mu, '> Proposed claim: The bound holds for finite graphs.')
          .replace('The source asks', '[~~ResolvedLabelMarker~~](#missing-section). IntroMarker. The source asks')
          .replace(
            '## The question and what is proved',
            [
              '## The question and what is proved',
              '| Case | Observation |\n| --- | --- |\n| The verified core | TableMarker |',
              '> QuoteMarker',
              '### HeadingMarker',
              'See [the proof](PROOF.md).',
              '### What Lean checks[^h]',
              'FootnotedCollisionMarker',
              '[^h]: NoteEditionMarker.',
              '### Background',
              'This note cites the edition.[^h]',
            ].join('\n\n')
          )
          .replace('## Provenance', '## Provenance\n\nProvenanceMarker.');
        return { output, spendMicrousd: 1000 };
      });
    options.reviewReadme = async (review, ceiling) => {
      assert.ok(!events.includes('create'));
      assert.equal(ceiling, 15_000_000 - 1000);
      const modelInput = JSON.stringify(review.candidate);
      for (const marker of scopeMarkers) assert.ok(modelInput.includes(marker), marker);
      assert.doesNotMatch(modelInput, /Short reviewed result|Proposed claim:/);
      assert.doesNotMatch(modelInput, /FootnotedCollisionMarker|#missing-section/);
      assert.match(modelInput, /~~ResolvedLabelMarker~~/);
      assert.match(modelInput, /ResolvedLabelMarker/);
      assert.match(modelInput, /The checked Lean source is included in the repository/);
      assert.match(JSON.stringify(review.approvedRecord), /ApprovedConclusion.*OutsideMarker/);
      return { verdict, spendMicrousd: 50 };
    };
    const publish = github.publish.bind(github);
    github.publish = async (...args) => {
      const readme = await readFile(join(args[1].root, 'README.md'), 'utf8');
      assert.match(readme, /ApprovedConclusion: the bound holds for finite graphs/);
      assert.match(readme, /### Outside the Lean statement\n\n.*OutsideMarker/);
      assert.doesNotMatch(readme, /FootnotedCollisionMarker/);
      assert.equal(readme.includes('NoteEditionMarker'), verdict === 'approved');
      for (const marker of scopeMarkers) {
        assert.equal(readme.includes(marker), verdict === 'approved', marker);
      }
      assert.ok(readme.startsWith('# CH-40: A scoped question\n'));
      assert.doesNotMatch(
        readme.split('## The question and what is proved')[0]!,
        /Short reviewed result|The bound holds for finite graphs\./
      );
      const provenance = await readFile(join(args[1].root, 'PROVENANCE.md'), 'utf8');
      assert.match(provenance, /## README scope review/);
      return publish(...args);
    };
    assert.equal(await runPublication(options), 0);
    assert.equal(records[0]?.record.spendUsd, 0.00105);
    const email = records[0]!.record.email!;
    assert.equal(email.subject, 'Lean-checked result: A scoped question');
    assert.ok(!email.body.includes('The bound holds for finite graphs.'));
    assert.ok(email.body.includes('a Lean-checked result for A scoped question.'));
    assert.match(email.body, /^Dear /u);
    assert.ok(email.body.endsWith('Best regards,\n' + authorName));
  });
}

test('the copy advice names the check, every approval it reused, the attempt’s other journals and its workspace', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'publish-elsewhere-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const root = join(state, 'verification', 'account');
  const ids = { original: 'a1a1a1a1-1111-4111-8111-111111111111', selected: 'b2b2b2b2-2222-4222-8222-222222222222' };
  const journal = async (name: string, files: Record<string, unknown>) => {
    await mkdir(join(root, name), { recursive: true, mode: 0o700 });
    for (const [file, value] of Object.entries(files))
      await writeFile(join(root, name, file), JSON.stringify(value), { mode: 0o600 });
  };
  await journal('verify-original', {
    'published.json': { id: ids.original },
    'start.json': { attemptId: 'other-attempt' },
    'scope.json': {},
    'approval.json': {},
  });
  await journal('verify-selected', {
    'published.json': { id: ids.selected },
    'start.json': { attemptId: 'attempt' },
    'scope.json': {},
    'approval.json': { reusedApprovalFrom: ids.original },
  });
  await journal('verify-earlier-statement', { 'start.json': { attemptId: 'attempt' }, 'closed.json': {} });
  // Interrupted: copied, it would be resumed on the other machine.
  await journal('verify-interrupted', { 'start.json': { attemptId: 'attempt' } });
  await journal('verify-unrelated', { 'start.json': { attemptId: 'unrelated' } });
  const workspace = join(root, 'own', 'attempt');
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  const signal = new AbortController().signal;
  const copyFrom = async () =>
    publicationElsewhereCopy(
      await publicationJournalInventory(root, signal),
      join(root, 'verify-selected'),
      workspace,
      'attempt'
    );
  const copy = await copyFrom();
  assert.deepEqual(copy, {
    stateRoot: state,
    folders: [
      'verification/account/verify-selected',
      'verification/account/verify-original',
      'verification/account/verify-earlier-statement',
      'verification/account/own/attempt',
    ],
  });
  // A lineage journal missing a record publication reads, or missing here, cannot be copied: no copy is advised.
  await rm(join(root, 'verify-original', 'scope.json'));
  assert.equal(await copyFrom(), null);
  await rm(join(root, 'verify-original'), { recursive: true });
  assert.equal(await copyFrom(), null);
});

test('CH-55532: a JSON evidence record is checked by its strings, so a link before an escaped line break is one link', async () => {
  const { inspectPublicationModelInput } = await import('../src/launch/publish/model.ts');
  const scanner = () => publicationScanner({ privateTexts: [], privateFileSha256: [] });
  // As publish builds it: the source is followed at once by a statement that starts "Let\r\n", escaped in JSON.
  const record = JSON.stringify({
    originalQuestion: {
      source: 'https://arxiv.org/abs/1401.0300',
      statement: 'Let\r\n$[u,\\,_nv]:=[u,\\overbrace{v,\\dots,v}^n]$ be the left-normed commutator.',
    },
  });
  assert.match(record, /1401\.0300","statement":"Let\\r\\n/);
  await inspectPublicationModelInput({ publicEvidence: ['first', record] }, scanner());
  // A link inside a record that cannot be published is still refused, naming the record's field.
  const signed = JSON.stringify({
    originalQuestion: { source: 'https://papers.example.test/result?X-Amz-Signature=synthetic-signature' },
  });
  await assert.rejects(inspectPublicationModelInput({ publicEvidence: ['first', signed] }, scanner()), (error) => {
    assert.ok(error instanceof PublicationReferenceRefusal);
    return true;
  });
  const nested = JSON.stringify({
    notes: ['See [the result](https://papers.example.test/result?sig=synthetic-signature) here.'],
  });
  await assert.rejects(inspectPublicationModelInput({ publicEvidence: [nested] }, scanner()), (error) => {
    assert.ok(error instanceof PublicationReferenceRefusal);
    assert.match(String(error.where), /publicEvidence\[0\]/);
    return true;
  });
  // Only the decoded strings show these: a member name or an overwritten member holding a link that is no address.
  // The refusal names the string's position in its record, never a member name (it is the record's text).
  const bad = '[paper](http://invalid.example:99999)';
  for (const [record, position] of [
    [`{${JSON.stringify(bad)}:1}`, 1],
    [`{"note":${JSON.stringify(bad)},"note":"plain"}`, 2],
  ] as const)
    await assert.rejects(inspectPublicationModelInput({ publicEvidence: [record] }, scanner()), (error) => {
      assert.ok(error instanceof PublicationReferenceRefusal);
      assert.equal(error.where, `the publication input field publicEvidence[0] (JSON string ${position})`);
      assert.doesNotMatch(error.lines().join('\n'), /invalid\.example|paper/);
      return true;
    });
  // A NUL that a paper's text escaped in a record is text, not a binary file.
  await inspectPublicationModelInput(
    { publicEvidence: [JSON.stringify({ excerpt: 'Table\u0000 row from https://arxiv.org/abs/1401.0300' })] },
    scanner()
  );
});

test('CH-55532: display math must be in GitHub’s form, quoted math counts, and a README rule is said plainly', () => {
  const copyright = 'Copyright 2026 Fixture.';
  const readme = publicationManuscript('Working title', 'All cases are proved.', 'Synthetic.result', copyright, date)
    .replace('## The checked Lean statement', '## Encoding notes')
    .replace('> All cases are proved.', '');
  // LaTeX `\[ \]` is not display math GitHub renders, so the rule fails; nothing rewrites the model's text.
  assert.throws(
    () => announcementDraft(readme.replace('```math\nx=x\n```', '\\[\nx=x\n\\]'), copyright),
    /display math in the mathematical section/
  );
  // A formula in a quoted question counts.
  assert.ok(
    announcementDraft(
      readme.replace('```math\nx=x\n```', () => '> $$\n> x=x\n> $$'),
      copyright
    )
  );
  // A formula only in a footnote definition is not shown in the section, so it does not count.
  assert.throws(
    () =>
      announcementDraft(
        readme.replace('```math\nx=x\n```', () => 'See [^f].\n\n[^f]: $$\n    x=x\n    $$'),
        copyright
      ),
    /display math in the mathematical section/
  );
  assert.ok(announcementDraft(readme, copyright));
  const attribution = publicationAttribution('Fixture', 2026);
  const output = modelOutput({ context: attribution });
  output.documents['README.md'] += '\nExtra text after the credit.';
  assert.throws(() => publicationDocumentsForAuthor(output, attribution, 1), PublicationReadmeRuleError);
  // The participant reads a requirement the draft did not meet, never the model's instruction.
  assert.equal(
    new PublicationReadmeRuleError('Explain the mathematics using display math in the mathematical section.').message,
    'The drafted README did not meet a format rule: its mathematics section needs a displayed formula in GitHub’s $$ form.'
  );
  assert.equal(
    new PublicationReadmeRuleError('README.md needs a numbered proof overview.').message,
    'The drafted README did not meet a format rule: it needs a numbered proof overview.'
  );
  assert.match(
    new PublicationReadmeRuleError('Use a Markdown link for a URL in the announcement.').message,
    /a web address in the README must be a Markdown link\.$/
  );
  // The instruction names the $$ form; drafts written under the earlier wording stay recognized.
  assert.ok(publicationReadmeInstructions.includes(publicationMathInstruction));
  assert.match(publicationMathInstruction, /`\$\$`.*GitHub renders.*does not render `\\\[ … \\\]`/);
  assert.notEqual(previousPublicationMathInstruction, publicationMathInstruction);
  assert.ok(!(publicationReadmeInstructions as readonly string[]).includes(previousPublicationMathInstruction));
});

test('0.1.11: publish <selector> resolves over the whole index as verify and publish draft do', async () => {
  const row = (attemptId: string, target: string, targetId: string, extra: object = {}) =>
    ({ attemptId, problem: { target, targetId }, ...extra }) as never;
  const entries = [
    row('aaaaaaaa-0000-4000-8000-000000000001', 'CH-40', 't-40'),
    row('aaaaaaaa-0000-4000-8000-000000000002', 'CH-40', 't-40'),
    // An unlisted problem kept its old number; CH-40 now belongs to another problem.
    row('bbbbbbbb-0000-4000-8000-000000000003', 'CH-40', 't-old', { unlistedAt: '2026-12-10T00:00:00Z' }),
    row('cccccccc-0000-4000-8000-000000000004', 'CH-220193', 't-moved', { formerTargets: ['CH-7'] }),
    row('dddddddd-0000-4000-8000-000000000005', 'CH-50', 't-50a'),
    row('dddddddd-1000-4000-8000-000000000006', 'CH-50', 't-50b'),
  ];
  const resolve = async (selector: string, retained: string[] = []) =>
    resolvePublicationSelector(selector, entries, 'ch', retained);
  assert.deepEqual(
    [...((await resolve('CH-40')) as Set<string>)],
    ['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002']
  );
  assert.equal(await resolve('CH-7'), 'CH-7 is now CH-220193. Run ch publish CH-220193');
  assert.match((await resolve('CH-50')) as string, /^CH-50 may now be another problem’s number/);
  assert.deepEqual([...((await resolve('bbbbbbbb')) as Set<string>)], ['bbbbbbbb-0000-4000-8000-000000000003']);
  assert.deepEqual(
    [...((await resolve('cccccccc-0000-4000-8000-000000000004')) as Set<string>)],
    ['cccccccc-0000-4000-8000-000000000004']
  );
  // A prefix shared by two attempts is refused before eligibility could pick one of them.
  assert.equal(
    await resolve('dddddddd'),
    'This selector matches more than one local attempt. Use a longer prefix or a full attempt ID.'
  );
  // So is a prefix an indexed attempt shares with one known only from a retained publication record.
  assert.equal(
    await resolve('bbbbbbbb', ['bbbbbbbb-9999-4000-8000-000000000009']),
    'This selector matches more than one local attempt. Use a longer prefix or a full attempt ID.'
  );
  assert.equal(
    await resolve('CH-999'),
    'Nothing to publish for CH-999. None of your attempts matches it, on this machine or on the service. Check the CH number or attempt ID.'
  );
  // #179 W8g: an attempt made on another machine is found once the service's attempt list is read again, and only a
  // selector that names nothing indexed reads it.
  const elsewhere = row('eeeeeeee-0000-4000-8000-000000000007', 'CH-60', 't-60');
  let refreshes = 0;
  const fresh = (selector: string) =>
    readPublicationSelector(
      selector,
      async () => entries,
      async () => {
        refreshes++;
        return [...entries, elsewhere];
      },
      'ch'
    );
  assert.deepEqual([...((await fresh('CH-60')) as Set<string>)], ['eeeeeeee-0000-4000-8000-000000000007']);
  assert.deepEqual([...((await fresh('eeeeeeee')) as Set<string>)], ['eeeeeeee-0000-4000-8000-000000000007']);
  assert.equal(refreshes, 2);
  assert.equal((await fresh('CH-40')) instanceof Set, true);
  assert.equal(await fresh('CH-7'), 'CH-7 is now CH-220193. Run ch publish CH-220193');
  assert.equal(refreshes, 2);
  assert.match((await fresh('CH-61')) as string, /^Nothing to publish for CH-61\. None of your attempts matches it/);
  assert.equal(refreshes, 3);
});

test('#179 W8g: publish reads the service’s attempt list into an empty index before it resolves a prefix', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ch-publish-prefix-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls: string[] = [];
  const shown: string[] = [];
  let listed: unknown[] = [{ attemptId: 'eeeeeeee-0000-4000-8000-000000000007' }];
  const publish = () =>
    runPublicationCommand({
      root,
      selector: 'eeeeeeee',
      context: { commandName: 'ch' },
      signal: new AbortController().signal,
      localPaths: async () => new Map(),
      ui: { line: async (text: string) => void shown.push(text) },
      index: {
        readForVerification: async () => {
          calls.push('read');
          return listed;
        },
        // The prefix's uniqueness is checked over the rows that read took in; this one stops the command there.
        publicationAttemptIds: async () => {
          calls.push('ids');
          throw new PublicationHandoffError('Stopped after the prefix check.');
        },
        readPublicationHandoff: async () => null,
      },
    } as never);
  assert.equal(await publish(), EXIT.usage);
  assert.deepEqual(calls, ['read', 'ids']);
  assert.deepEqual(shown, ['Stopped after the prefix check.']);
  // The service lists none of the account's attempts: the prefix names nothing, and no index is said to be missing.
  listed = [];
  calls.length = shown.length = 0;
  assert.equal(await publish(), EXIT.usage);
  assert.deepEqual(calls, ['read']);
  assert.deepEqual(shown, [
    'Nothing to publish for eeeeeeee. None of your attempts matches it, on this machine or on the service. Check the CH number or attempt ID.',
  ]);
});

// go-v2.66: an unread source that may settle the claim has its own headline line, and still leaves the search incomplete.
test('go-v2.66: an unread decisive source keeps the publication search marked incomplete', () => {
  const headline = [
    'No earlier result covering the full claim was found.',
    "Couldn't read a source that may settle this: Synthetic note (https://example.org/note).",
  ].join('\n');
  const novelty = { verdict: 'no_prior_found', relatedWork: null, paperLimit: null, headline } as unknown as Parameters<
    typeof publicationSearchSummary
  >[0];
  assert.match(publicationSearchSummary(novelty), /Parts of the search were incomplete\./);
  assert.equal(conciseSearchLimits({ novelty } as unknown as Parameters<typeof conciseSearchLimits>[0]).notes, 1);
});
