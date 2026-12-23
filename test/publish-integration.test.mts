import { publicationCollectionEntry } from '../src/launch/publish/collection.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fixtureId, outputFixtures } from '@coldharvest/contracts/go-v2/fixtures';
import { postSolveNoveltyOutputSchema } from '@coldharvest/contracts/go-v2';
import { parseArguments } from '../src/args.ts';
import type { NoveltyIndexEntry } from '../src/launch/novelty-index.ts';
import { readOutput } from '../src/launch/output.ts';
import { LaunchServiceError, type LaunchService } from '../src/launch/service.ts';
import {
  includesRetainedExternalSource,
  publicationAttempts,
  matchesPublicationResult,
  publicationQuestionReference,
  publicationSearchLimits,
  publicationNextCommand,
} from '../src/launch/publish/evidence.ts';
import { openPublicationHandoff, publicationHandoffEmail } from '../src/launch/publish/handoff.ts';
import { publicationPrivateInputs } from '../src/launch/publish/evidence-private.ts';
import type { LaunchUpload } from '../src/launch/journal.ts';
import type { LaunchTransfer } from '../src/launch/transfer.ts';
import type { PublicationGitHub } from '../src/launch/publish/github.ts';
import { extractPublicationRecipients } from '../src/launch/publish/outreach.ts';
import {
  publicationPaperFromHtml,
  publicationOutreachSources,
  readPublicationPaper,
  readPublicationPapers,
} from '../src/launch/publish/paper.ts';
import { publicationRecordSchema, type PublicationRecord } from '../src/launch/publish/record.ts';
import {
  acquirePublicationRecoveryLock,
  journalPublicationHandoffs,
  recoverConfirmedPublications,
  syncPublicationRecovery,
} from '../src/launch/publish/recovery.ts';
import { publicationScanner, publicationTextCheck } from '../src/launch/publish/privacy.ts';
import { sourceUrl } from '../src/launch/publish/links.ts';
import { publicationReplayToolchain } from '../src/launch/publish/replay.ts';
import { importsPinnedVerificationModule } from '../src/launch/verification-inputs.ts';
import { verificationSha256 } from '../src/launch/verification-snapshot.ts';
import { publicationSyncCursor, syncPublications } from '../src/launch/publish/sync.ts';

const githubPrefix = 'https://github.com/fixture/';
const attemptId = fixtureId(10);
const resultRevisionId = fixtureId(11);
const record = (slug: string, githubRepositoryId: number): PublicationRecord => ({
  repo: githubPrefix + slug,
  githubRepositoryId,
  commit: 'a'.repeat(40),
  createdAt: '2026-01-01T00:00:00Z',
  visibilityAtCreation: 'private',
  verifyCheckId: fixtureId(20),
  noveltyCheckId: fixtureId(21),
  email: { to: [], subject: 'Synthetic proof', body: 'Synthetic draft' },
  provider: 'openai',
  model: 'gpt-6-astra',
  spendUsd: 0.01,
});

test('publish accepts an exact saved draft selector and an exclusive publication route check', () => {
  assert.deepEqual(parseArguments(['publish']), { ok: true, command: { kind: 'publish' } });
  assert.deepEqual(parseArguments(['check', '--publish']), { ok: true, command: { kind: 'check', publish: true } });
  assert.deepEqual(parseArguments(['publish', 'draft', attemptId]), {
    ok: true,
    command: { kind: 'publish', draftAttemptId: attemptId },
  });
  assert.equal(parseArguments(['publish', 'draft']).ok, false);
  assert.equal(parseArguments(['publish', 'draft', 'unknown']).ok, false);
  assert.equal(parseArguments(['publish', '--yes']).ok, false);
  assert.deepEqual(parseArguments(['publish', '--all', '--formalizer', 'openai']), {
    ok: true,
    command: { kind: 'publish', all: true, formalizer: 'openai' },
  });
  assert.equal(parseArguments(['publish', '--all', '--all']).ok, false);
  assert.equal(parseArguments(['publish', '--all', 'draft', attemptId]).ok, false);
  assert.equal(parseArguments(['check', '--publish', '--verify']).ok, false);
});

test('the standalone publish role validates documents without workflow bindings', () => {
  const output = outputFixtures().publish;
  const context = {
    targetVersionId: null,
    resultRevisionId: null,
    snapshotId: null,
    findingIds: [],
    artifactIds: [],
    offeredTargetIds: [],
    selectedFieldKeys: [],
    producedPaths: [],
  };
  assert.equal(readOutput('publish', output, context).valid, true);
  assert.equal(readOutput('publish', { ...output, documents: {} }, context).valid, false);
});

test('publication protects identified capture bytes and missing private input while public prompt excerpts remain usable', async (t) => {
  const current = verificationSha256('private stream bytes without a capture marker');
  const earlier = verificationSha256('undelivered earlier response bytes');
  const empty = verificationSha256('');
  const privateText = 'Participant-protected text from a pending input';
  const nestedText = 'Pending provider continuation content with a private document excerpt';
  const publicText = 'The exact public prompt can be quoted in public research.';
  const bytes = [
    Buffer.from(
      JSON.stringify({
        body: {
          messages: [
            {
              content: [
                { type: 'text', text: privateText },
                { type: 'tool_result', content: [{ type: 'text', text: nestedText }] },
              ],
            },
          ],
        },
      })
    ),
    Buffer.from(JSON.stringify({ user: publicText })),
    Buffer.from(
      JSON.stringify({
        format: 'launch-execution-evidence-v1',
        captures: [
          { sha256: current, byteLength: 10 },
          { sha256: empty, byteLength: 0 },
        ],
        earlier: [{ captures: [{ sha256: earlier, byteLength: 11 }] }],
      })
    ),
  ];
  const uploads = bytes.map((value, index) => ({
    sha256: verificationSha256(value),
    byteLength: value.length,
    mediaType: 'application/json',
    finalized: index > 0,
    artifact: index > 0 ? { id: fixtureId(index) } : null,
    purpose: index === 2 ? 'provider_evidence' : 'input',
    label: index === 2 ? 'evidence:fixture' : 'input:fixture',
  })) as LaunchUpload[];
  const stored = new Map([[uploads[0]!.sha256, bytes[0]!]]);
  const transfer = {
    store: {
      async find(sha256: string) {
        return stored.get(sha256);
      },
      async read(value: Buffer) {
        return value;
      },
    },
    async download() {
      return bytes[2]!;
    },
  } as unknown as Pick<LaunchTransfer, 'store' | 'download'>;
  const exclusions = await publicationPrivateInputs(transfer, uploads, t.signal);
  assert.deepEqual(new Set(exclusions.texts), new Set([privateText, nestedText]));
  const scanner = publicationScanner({ privateTexts: exclusions.texts, privateFileSha256: exclusions.digests });
  assert.throws(() => scanner.checkDigest(current), /private material/);
  assert.throws(() => scanner.checkDigest(earlier), /private material/);
  assert.doesNotThrow(() => scanner.checkDigest(empty));
  const inspect = scanner.file();
  inspect(publicText);
  inspect();
  stored.set(uploads[0]!.sha256, Buffer.from(JSON.stringify({ messages: [{ content: [{ type: 'unknown' }] }] })));
  await assert.rejects(
    publicationPrivateInputs(transfer, uploads, t.signal),
    /pending private input could not be inspected/
  );
  stored.clear();
  await assert.rejects(publicationPrivateInputs(transfer, uploads, t.signal), /retained private input.*unavailable/);
});

test('publication extracts names and mailboxes actually printed for each paper author', () => {
  const evidence = publicationPaperFromHtml(`<article>
    <div class="ltx_author"><span class="ltx_personname">Printed A</span>
      <a href="mailto:other@example.com">printed@<span>example</span>.com</a></div>
    <div class="ltx_author"><span class="ltx_personname">Printed B</span>
      <a href="mailto:hidden@example.com">Contact</a>
      <a style="display:none" href="mailto:invisible@example.com">invisible@example.com</a></div>
  </article>`);
  assert.deepEqual(extractPublicationRecipients([evidence]), [
    { name: 'Printed A', email: 'printed@example.com' },
    { name: 'Printed B', email: null },
  ]);
});

test('LaTeXML authors retain nested printed emails while cited contributors are left out', () => {
  const evidence = publicationPaperFromHtml(`<article>
    <div class="ltx_creator ltx_role_author"><span class="ltx_personname">Paper Author<br>
      <span class="ltx_contact ltx_role_email">paper@example.com</span></span></div>
    <div itemprop="citation"><span itemprop="author"><span itemprop="name">Cited Author</span>
      <span itemprop="email">cited@example.com</span></span></div>
  </article>`);
  assert.deepEqual(extractPublicationRecipients([evidence]), [{ name: 'Paper Author', email: 'paper@example.com' }]);
});

test('HTML author hints are matched only in a printed byline of the primary article', () => {
  const evidence = publicationPaperFromHtml(`<meta name="citation_author" content="Author, Printed">
    <meta name="citation_author" content="Mentioned Person"><article><header>By Printed Author</header>
    <p>We thank Mentioned Person.</p>
    <div itemprop="comment"><div itemprop="author"><span itemprop="name">Commenter</span>
    <a href="mailto:commenter@example.com">commenter@example.com</a></div></div></article>
    <article><div itemprop="author"><span itemprop="name">Recommended Author</span>
    <a href="mailto:recommended@example.com">recommended@example.com</a></div></article>`);
  assert.deepEqual(extractPublicationRecipients([evidence]), [{ name: 'Printed Author', email: null }]);
});

test('the HTML fallback keeps a full printed compound name and its own address', () => {
  for (const name of ['Gabriel José García Márquez', 'García Márquez, Gabriel José']) {
    const evidence = publicationPaperFromHtml(
      '<meta name="citation_author" content="García Márquez, Gabriel José">' +
        '<article><header>By ' +
        name +
        ' (author@example.org)</header></article>'
    );
    assert.deepEqual(extractPublicationRecipients([evidence]), [{ name, email: 'author@example.org' }]);
  }
});

test('the paper in main supplies authors even when the site header features another article', () => {
  const author = (name: string) => '<div itemprop="author"><span itemprop="name">' + name + '</span></div>';
  const feature = '<article>' + author('Featured Contributor') + '</article>';
  const paper = '<article>' + author('Actual Author') + '</article>';
  const evidence = publicationPaperFromHtml('<header>' + feature + '</header><main>' + paper + '</main>');
  assert.deepEqual(extractPublicationRecipients([evidence]), [{ name: 'Actual Author', email: null }]);
  assert.throws(() => publicationPaperFromHtml('<main>' + feature + paper + '</main>'), /more than one/);
});

test('HTML bylines keep shared contact blocks separate and read explicitly printed authors', () => {
  const shared = publicationPaperFromHtml(
    '<meta name="citation_author" content="Alice Smith"><meta name="citation_author" content="Bob Jones">' +
      '<article><header><p>By Alice Smith and Bob Jones</p><p>Contact: editorial@example.org</p></header></article>'
  );
  assert.deepEqual(extractPublicationRecipients([shared]), [
    { name: 'Alice Smith', email: null },
    { name: 'Bob Jones', email: null },
  ]);
  const plain = publicationPaperFromHtml('<article><header>By Alice Smith (alice@example.org)</header></article>');
  assert.deepEqual(extractPublicationRecipients([plain]), [{ name: 'Alice Smith', email: 'alice@example.org' }]);
  const structured = publicationPaperFromHtml(
    '<article><div itemprop="author"><span itemprop="name">Alice Smith</span>\n' +
      '<span>(alice@example.org)</span></div></article>'
  );
  assert.deepEqual(extractPublicationRecipients([structured]), [{ name: 'Alice Smith', email: 'alice@example.org' }]);
});

test('arXiv falls back to the exact version of the PDF and checks author hints against its printed byline', async (t) => {
  const calls: string[] = [];
  const evidence = await readPublicationPaper(
    'https://arxiv.org/html/2001.00001v3',
    t.signal,
    async (url) => {
      calls.push(url.pathname);
      if (url.pathname.startsWith('/html/')) throw new Error('No HTML rendition');
      if (url.pathname.startsWith('/abs/'))
        return {
          status: 200,
          url,
          headers: { 'content-type': 'text/html' },
          body: Buffer.from(
            '<meta name="citation_author" content="Author, Paper"><meta name="citation_author" content="Name, Unprinted">'
          ),
        };
      return { status: 200, url, headers: { 'content-type': 'application/pdf' }, body: Buffer.from('%PDF-fixture') };
    },
    async (bytes) => {
      assert.equal(bytes.toString(), '%PDF-fixture');
      return { text: 'Paper Title\nPaper Author (paper@example.com)\nAbstract\nUnprinted Name\n', authors: [] };
    }
  );
  assert.deepEqual(calls, ['/html/2001.00001v3', '/abs/2001.00001v3', '/pdf/2001.00001v3']);
  assert.deepEqual(extractPublicationRecipients([evidence]), [{ name: 'Paper Author', email: 'paper@example.com' }]);
});

test('PDF bylines use whole author names and leave unbound mailboxes empty', async (t) => {
  const read = async (url: URL) => ({
    status: 200,
    url,
    headers: { 'content-type': 'application/pdf' },
    body: Buffer.from('%PDF-fixture'),
  });
  for (const [text, expectedAlice] of [
    ['Alice Smith*\nBob Jones\nAbstract\n* Corresponding author: alice@example.com', 'alice@example.com'],
    ['Alice Smith\nBob Jones\nCorresponding author: alice@example.com\nAbstract', null],
  ] as const) {
    const evidence = await readPublicationPaper('https://example.com/paper.pdf', t.signal, read, async () => ({
      text,
      authors: ['Smith, Alice', 'Jones, Bob'],
    }));
    assert.deepEqual(extractPublicationRecipients([evidence]), [
      { name: 'Alice Smith', email: expectedAlice },
      { name: 'Bob Jones', email: null },
    ]);
  }
  const oneHint = await readPublicationPaper('https://example.com/paper.pdf', t.signal, read, async () => ({
    text: 'Alice Smith\nBob Jones (bob@example.com)\nAbstract',
    authors: ['Smith, Alice'],
  }));
  assert.deepEqual(extractPublicationRecipients([oneHint]), [{ name: 'Alice Smith', email: null }]);
  const compound = await readPublicationPaper('https://example.com/paper.pdf', t.signal, read, async () => ({
    text: 'María José de la Cruz (author@example.org)\nAbstract',
    authors: ['de la Cruz, María José'],
  }));
  assert.deepEqual(extractPublicationRecipients([compound]), [
    { name: 'María José de la Cruz', email: 'author@example.org' },
  ]);
  const explicit = await readPublicationPaper('https://example.com/paper.pdf', t.signal, read, async () => ({
    text: 'Paper title\nBy Alice Smith (alice@example.org), Bob Jones (bob@example.org)\nAbstract',
    authors: [],
  }));
  assert.deepEqual(extractPublicationRecipients([explicit]), [
    { name: 'Alice Smith', email: 'alice@example.org' },
    { name: 'Bob Jones', email: 'bob@example.org' },
  ]);
  const partialMetadata = await readPublicationPaper('https://example.com/paper.pdf', t.signal, read, async () => ({
    text: 'Paper title\nBy Alice Smith (alice@example.org) and Bob Jones\nAbstract',
    authors: ['Smith, Alice'],
    contacts: 'Corresponding author: Bob Jones (bob@example.org)\nEditorial office: ignored@example.org',
  }));
  assert.deepEqual(extractPublicationRecipients([partialMetadata]), [
    { name: 'Alice Smith', email: 'alice@example.org' },
    { name: 'Bob Jones', email: 'bob@example.org' },
  ]);
  const combinedHint = await readPublicationPaper('https://example.com/paper.pdf', t.signal, read, async () => ({
    text: 'By Alice Smith, Bob Jones, Carol Taylor\nAbstract',
    authors: ['Alice Smith, Bob Jones'],
    contacts:
      'Alice Smith (editorial@example.org)\nAuthor contact: Bob Jones (bob@example.org)\n\nCorrespondence:\nCarol Taylor (carol@example.org)',
  }));
  assert.deepEqual(extractPublicationRecipients([combinedHint]), [
    { name: 'Alice Smith', email: null },
    { name: 'Bob Jones', email: 'bob@example.org' },
    { name: 'Carol Taylor', email: 'carol@example.org' },
  ]);
  const commaList = await readPublicationPaper('https://example.com/paper.pdf', t.signal, read, async () => ({
    text: 'Alice Smith, Bob Jones, Carol Taylor shared@example.org\nAbstract',
    authors: ['Alice Smith, Bob Jones, Carol Taylor'],
  }));
  assert.deepEqual(extractPublicationRecipients([commaList]), [
    { name: 'Alice Smith', email: null },
    { name: 'Bob Jones', email: null },
    { name: 'Carol Taylor', email: null },
  ]);
});

test('PDF bylines preserve numeric affiliations and an explicitly named first-page contact', async (t) => {
  const read = async (url: URL) => ({
    url,
    status: 200,
    headers: { 'content-type': 'application/pdf' },
    body: Buffer.from('%PDF-fixture'),
  });
  const paper = await readPublicationPaper('https://example.com/paper.pdf', t.signal, read, async () => ({
    text: 'Paper title\nAlice Smith¹, Bob Jones²\nAbstract\nCorrespondence: Alice Smith (alice@example.org)',
    authors: ['Smith, Alice', 'Jones, Bob'],
  }));
  assert.deepEqual(extractPublicationRecipients([paper]), [
    { name: 'Alice Smith', email: 'alice@example.org' },
    { name: 'Bob Jones', email: null },
  ]);
  const combined = await readPublicationPaper('https://example.com/paper.pdf', t.signal, read, async () => ({
    text: 'Paper title\nAlice Smith¹, Bob Jones² (bob@example.org)\nAbstract',
    authors: ['Alice Smith, Bob Jones'],
  }));
  assert.deepEqual(extractPublicationRecipients([combined]), [
    { name: 'Alice Smith', email: null },
    { name: 'Bob Jones', email: 'bob@example.org' },
  ]);
});

test('visible full-name spans keep overlapping authors and shared contact groups distinct', () => {
  const metadata =
    '<meta name="citation_author" content="Mary Ann Smith"><meta name="citation_author" content="Ann Smith">';
  const named = publicationPaperFromHtml(
    metadata +
      '<article><header><p>Mary Ann Smith (mary@example.org)</p><p>Ann Smith (ann@example.org)</p></header></article>'
  );
  assert.deepEqual(extractPublicationRecipients([named]), [
    { name: 'Mary Ann Smith', email: 'mary@example.org' },
    { name: 'Ann Smith', email: 'ann@example.org' },
  ]);
  const shared = publicationPaperFromHtml(
    metadata + '<article><header>Mary Ann Smith and Ann Smith (mary@example.org, ann@example.org)</header></article>'
  );
  assert.deepEqual(extractPublicationRecipients([shared]), [
    { name: 'Mary Ann Smith', email: null },
    { name: 'Ann Smith', email: null },
  ]);
  const container = publicationPaperFromHtml('<article><div class="authors">Alice Smith</div></article>');
  assert.deepEqual(extractPublicationRecipients([container]), [{ name: 'Alice Smith', email: null }]);
  const list = publicationPaperFromHtml(
    '<article><ol class="authors"><li>Alice Smith</li><li>Bob Jones</li></ol></article>'
  );
  assert.deepEqual(extractPublicationRecipients([list]), [
    { name: 'Alice Smith', email: null },
    { name: 'Bob Jones', email: null },
  ]);
  for (const rows of [
    '<p>Alice Smith</p><p>Bob Jones</p>',
    'Alice Smith<br>Bob Jones',
    '<p>Alice Smith</p><p itemprop="affiliation">Example University</p><p>Bob Jones</p>',
  ]) {
    const paper = publicationPaperFromHtml(
      '<article><div class="authors">' + rows + '</div><p>Correspondence: Bob Jones (bob@example.org)</p></article>'
    );
    assert.deepEqual(extractPublicationRecipients([paper]), [
      { name: 'Alice Smith', email: null },
      { name: 'Bob Jones', email: 'bob@example.org' },
    ]);
  }
});

test('an arXiv abstract redirect supplies hints while the PDF supplies the printed contact', async (t) => {
  const browsed: string[] = [];
  const paper = await readPublicationPaper(
    'https://arxiv.org/html/2511.01234v1',
    t.signal,
    async (url) => {
      browsed.push(url.pathname);
      if (url.pathname.startsWith('/pdf/'))
        return { url, status: 200, headers: { 'content-type': 'application/pdf' }, body: Buffer.from('%PDF-fixture') };
      return {
        url: new URL('/abs/2511.01234v1', url),
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: Buffer.from(
          '<meta name="citation_author" content="Alice Smith"><article><header>By Alice Smith</header></article>'
        ),
      };
    },
    async () => ({ text: 'Title\nBy Alice Smith (alice@example.org)\nAbstract', authors: [] })
  );
  assert.deepEqual(browsed, ['/html/2511.01234v1', '/pdf/2511.01234v1']);
  assert.deepEqual(extractPublicationRecipients([paper]), [{ name: 'Alice Smith', email: 'alice@example.org' }]);
});

test('independent arXiv author hints retain each author and the named PDF correspondence', async (t) => {
  const paper = await readPublicationPaper(
    'https://arxiv.org/abs/2511.01234v1',
    t.signal,
    async (url) => {
      const pdf = url.pathname.startsWith('/pdf/');
      return {
        url: pdf ? url : new URL('/abs/2511.01234v1', url),
        status: 200,
        headers: { 'content-type': pdf ? 'application/pdf' : 'text/html' },
        body: Buffer.from(
          pdf
            ? '%PDF-fixture'
            : '<meta name="citation_author" content="Alice Smith"><meta name="citation_author" content="Bob Jones">'
        ),
      };
    },
    async () => ({
      text: 'A paper title\nAlice Smith, Bob Jones\nAbstract\nCorresponding author: Bob Jones (bob@example.org)',
      authors: ['Alice Smith, Bob Jones'],
    })
  );
  assert.deepEqual(extractPublicationRecipients([paper]), [
    { name: 'Alice Smith', email: null },
    { name: 'Bob Jones', email: 'bob@example.org' },
  ]);
});

test('marked author-list HTML keeps independently printed people separate', () => {
  const paper = '<article><div class="authors">Alice Smith and Bob Jones (bob@example.org)</div></article>';
  assert.deepEqual(extractPublicationRecipients([publicationPaperFromHtml(paper)]), [
    { name: 'Alice Smith', email: null },
    { name: 'Bob Jones', email: 'bob@example.org' },
  ]);
  const marked =
    '<article><div class="authors"><span itemprop="author">Alice Smith</span> and ' +
    '<span itemprop="author">Bob Jones</span></div></article>';
  assert.deepEqual(
    extractPublicationRecipients([publicationPaperFromHtml(marked)]).map(({ name }) => name),
    ['Alice Smith', 'Bob Jones']
  );
});

test('printed HTML correspondence only supplies a named byline author', () => {
  const paper = publicationPaperFromHtml(
    '<article><header>By Ada Researcher and Bob Jones</header>' +
      '<p>Correspondence: Ada Researcher (ada@example.org)</p>' +
      '<p>Correspondence: editor@example.org</p>' +
      '<aside><p>Correspondence: Bob Jones (cited@example.org)</p></aside></article>'
  );
  assert.deepEqual(extractPublicationRecipients([paper]), [
    { name: 'Ada Researcher', email: 'ada@example.org' },
    { name: 'Bob Jones', email: null },
  ]);
});

test('an already identified HTML author keeps the address printed inline beside the name', () => {
  const paper = publicationPaperFromHtml(
    '<article><header>By <span itemprop="author">Ada Researcher</span> (ada@example.org)</header></article>'
  );
  assert.deepEqual(extractPublicationRecipients([paper]), [{ name: 'Ada Researcher', email: 'ada@example.org' }]);
});

test('PDF bylines accept delimited numeric markers and a clear author list without metadata', async (t) => {
  const url = 'https://example.org/paper.pdf';
  const read = async (responseUrl: URL) => ({
    url: responseUrl,
    status: 200,
    headers: { 'content-type': 'application/pdf' },
    body: Buffer.from('%PDF-fixture'),
  });
  for (const [text, authors] of [
    ['A paper title\nAlice Smith1, Bob Jones2\nAbstract', ['Alice Smith', 'Bob Jones']],
    ['A paper title\n\nAlice Smith and Bob Jones\n\nAbstract', []],
    ['A paper title\n\nAlice Smith and Bob Jones\n\nAbstract', ['Alice Smith']],
  ] as const) {
    const paper = await readPublicationPaper(url, t.signal, read, async () => ({ text, authors: [...authors] }));
    assert.deepEqual(
      extractPublicationRecipients([paper]).map(({ name }) => name),
      ['Alice Smith', 'Bob Jones']
    );
  }
  const single = await readPublicationPaper(url, t.signal, read, async () => ({
    text: 'A paper title\n\nAlice Smith\n\nAbstract',
    authors: [],
  }));
  assert.deepEqual(extractPublicationRecipients([single]), [{ name: 'Alice Smith', email: null }]);
  const namedTitle = await readPublicationPaper(url, t.signal, read, async () => ({
    text: 'On Ada Lovelace and the analytical engine\nBy Jane Smith\nAbstract',
    authors: ['Ada Lovelace'],
  }));
  assert.deepEqual(extractPublicationRecipients([namedTitle]), [{ name: 'Jane Smith', email: null }]);
  const affiliation = await readPublicationPaper(url, t.signal, read, async () => ({
    text: 'A paper title\n\nAlice Smith\n\nUniversity of Cambridge\n\nAbstract',
    authors: ['Alice Smith'],
  }));
  assert.deepEqual(extractPublicationRecipients([affiliation]), [{ name: 'Alice Smith', email: null }]);
  await assert.rejects(
    readPublicationPaper(url, t.signal, read, async () => ({
      text: 'A Comparison of\nFinite Groups and Infinite Graphs\nAlice Smith\nAbstract',
      authors: [],
    })),
    /Could not read a printed author byline/
  );
});

test('a publisher homepage redirect cannot keep the old question locator reachable', async (t) => {
  const old = 'https://example.org/stale-paper';
  const current = 'https://example.org/paper';
  const bundle = await readPublicationPapers([old, current], t.signal, async (url) => ({
    url: url.href === old ? new URL('/', url) : url,
    status: 200,
    headers: {},
    body: Buffer.from('<article><header>By Printed Author</header></article>'),
  }));
  assert.deepEqual([...bundle.reachableUrls], [current]);
  assert.equal(bundle.unreadPapers, 1);
  assert.deepEqual(
    publicationQuestionReference(
      [
        { url: old, locator: 'Incorrect section' },
        { url: current, locator: null },
      ],
      bundle.reachableUrls,
      bundle.equivalentUrls,
      null
    ),
    { url: current, locator: null }
  );
});

test('a readable DOI redirect keeps the original question reference', async (t) => {
  const doi = 'https://doi.org/10.1111/synthetic';
  const unrelated = 'https://example.org/old-link';
  const unread = 'https://doi.org/10.1111/unreadable';
  const bundle = await readPublicationPapers([unread, unrelated, doi], t.signal, async (url) => ({
    url: new URL('https://example.org/publisher/article'),
    status: 200,
    headers: {},
    body: Buffer.from(
      url.href === unread ? '<article>Unavailable</article>' : '<article><header>By Alice Smith</header></article>'
    ),
  }));
  assert.deepEqual([...bundle.reachableUrls], [doi]);
  assert.equal(bundle.unreadPapers, 2);
  assert.deepEqual(
    publicationQuestionReference(
      [{ url: doi, locator: null }],
      bundle.reachableUrls,
      bundle.equivalentUrls,
      'Question 1'
    ),
    { url: doi, locator: 'Question 1' }
  );
});

test('a publisher redirect needs a canonical identity to retain recipients and its own locator', async (t) => {
  const original = 'https://example.org/recorded-paper';
  const unrelated = 'https://example.org/stale-paper';
  const resolved = 'https://example.org/articles/current';
  const bundle = await readPublicationPapers([unrelated, original], t.signal, async (url) => ({
    url: new URL(resolved),
    status: 200,
    headers: {},
    body: Buffer.from(
      '<link rel="canonical" href="/recorded-paper"><article><header>By ' +
        (url.href === original ? 'Ada Researcher' : 'Unrelated Author') +
        '</header></article>'
    ),
  }));
  assert.equal(bundle.unreadPapers, 1);
  assert.deepEqual(extractPublicationRecipients(bundle.papers), [{ name: 'Ada Researcher', email: null }]);
  assert.deepEqual(
    publicationQuestionReference(
      [{ url: original, locator: 'Question 2' }],
      bundle.reachableUrls,
      bundle.equivalentUrls,
      null
    ),
    { url: resolved, locator: 'Question 2' }
  );
});

test('only a pinned Mathlib import can bypass copied-source admission', () => {
  const commit = 'a'.repeat(40);
  const file = 'Mathlib/Algebra/Test.lean';
  const origin = (repo: string) =>
    ({
      kind: 'existing',
      lead: {
        commit,
        file,
        url: 'https://github.com/' + repo + '/blob/' + commit + '/' + file,
        repository: 'https://github.com/' + repo,
      },
    }) as Parameters<typeof importsPinnedVerificationModule>[0];
  const mathlib = origin('leanprover-community/mathlib4');
  const wrapper = verificationSha256('module\npublic import Mathlib.Algebra.Test\n');
  assert.ok(importsPinnedVerificationModule(mathlib, 'ColdHarvestStatement.lean', wrapper));
  assert.ok(importsPinnedVerificationModule(mathlib, 'ColdHarvestStatement1.lean', wrapper));
  assert.ok(
    !importsPinnedVerificationModule(mathlib, 'ColdHarvestStatement1.lean', verificationSha256('copied source'))
  );
  assert.ok(!importsPinnedVerificationModule(mathlib, file, wrapper));
  assert.ok(
    !importsPinnedVerificationModule(origin('another-owner/private-proof'), 'ColdHarvestStatement.lean', wrapper)
  );
  type Statement = Parameters<typeof includesRetainedExternalSource>[1][number];
  const previous = (relativePath: string, sha256: string, origin: Statement['origin']) =>
    ({ relativePath, source: { sha256 }, origin }) as Statement;
  const adopted = previous(file, wrapper, origin('another-owner/private-proof'));
  assert.ok(
    includesRetainedExternalSource([{ relativePath: 'Retained.lean', artifact: { sha256: wrapper } }], [adopted])
  );
  assert.ok(
    includesRetainedExternalSource(
      [{ relativePath: file, artifact: { sha256: verificationSha256('edited') } }],
      [adopted]
    )
  );
  // #192 W8f: a supplied project shares only a name with the adopted source, which is not carryover; its bytes still are.
  assert.ok(
    !includesRetainedExternalSource(
      [{ relativePath: file, artifact: { sha256: verificationSha256('edited') } }],
      [adopted],
      false
    )
  );
  assert.ok(
    includesRetainedExternalSource([{ relativePath: 'Supplied.lean', artifact: { sha256: wrapper } }], [adopted], false)
  );
  const pinned = previous('ColdHarvestStatement1.lean', wrapper, mathlib);
  assert.ok(
    !includesRetainedExternalSource([{ relativePath: pinned.relativePath, artifact: { sha256: wrapper } }], [pinned])
  );
});

test('the PDF reader keeps ambiguous surname-first metadata and a directly printed sole mailbox', async (t) => {
  const url = 'https://example.com/paper.pdf';
  const read = async (responseUrl: URL) => ({
    url: responseUrl,
    status: 200,
    headers: { 'content-type': 'application/pdf' },
    body: Buffer.from('%PDF-fixture'),
  });
  const name = 'García Márquez, Gabriel José';
  const ambiguous = await readPublicationPaper(url, t.signal, read, async () => ({
    text: 'Paper title\n' + name + ' (author@example.org)\nAbstract',
    authors: [name],
  }));
  assert.deepEqual(extractPublicationRecipients([ambiguous]), [{ name, email: null }]);
  const adjacent = await readPublicationPaper(url, t.signal, read, async () => ({
    text: 'Paper title\nAlice Smith\nalice@example.org\nAbstract',
    authors: ['Alice Smith'],
  }));
  assert.deepEqual(extractPublicationRecipients([adjacent]), [{ name: 'Alice Smith', email: 'alice@example.org' }]);
});

test('marked literal HTML names and serial commas supply unambiguous printed bylines', () => {
  const marked = publicationPaperFromHtml(
    '<article><header><span itemprop="author">Alice Smith</span></header></article>'
  );
  assert.deepEqual(extractPublicationRecipients([marked]), [{ name: 'Alice Smith', email: null }]);
  const list = publicationPaperFromHtml(
    '<article><header>By Alice Smith, Bob Jones, and Carol Davis</header></article>'
  );
  assert.deepEqual(
    extractPublicationRecipients([list]).map(({ name }) => name),
    ['Alice Smith', 'Bob Jones', 'Carol Davis']
  );
});

test('a target-level locator keeps a reachable original question reference', () => {
  const dead = 'https://example.org/unavailable';
  const reachable = 'https://example.org/reachable';
  assert.deepEqual(
    publicationQuestionReference(
      [
        { url: dead, locator: 'Question 2' },
        { url: reachable, locator: null },
      ],
      new Set([reachable]),
      new Map(),
      'Question 2'
    ),
    { url: reachable, locator: 'Question 2' }
  );
});

test('legacy native evidence without an exact axiom inventory requires a fresh check before replay setup', async (t) => {
  const check = { checker: { usesNativeDecide: true } } as Parameters<typeof publicationReplayToolchain>[1];
  await assert.rejects(
    publicationReplayToolchain('/no-toolchain-needed', check, t.signal),
    /fresh verification.*axiom inventory/
  );
});

test('CH-127 publication binds pre-findings verification and go-v2.20 novelty to the same result', () => {
  const scope = { coverage: 'full' as const, assumptions: [], description: 'A cover in the entire Bruhat poset.' };
  const result = { id: fixtureId(127), outcome: 'standard_met' as const, scope };
  const verified = { resultRevisionId: result.id, outcome: result.outcome, statement: 'The cover exists.', scope };
  const novelty = { ...verified, findings: [{ findingId: fixtureId(1), statement: 'A stronger construction.' }] };
  for (const claim of [verified, novelty]) {
    assert.ok(matchesPublicationResult(claim, result));
    assert.equal(matchesPublicationResult({ ...claim, resultRevisionId: fixtureId(74) }, result), false);
    assert.equal(matchesPublicationResult({ ...claim, outcome: 'partial' }, result), false);
    for (const change of [
      { coverage: 'partial' as const },
      { description: 'A smaller poset.' },
      { assumptions: ['Finite case'] },
    ])
      assert.equal(matchesPublicationResult({ ...claim, scope: { ...scope, ...change } }, result), false);
  }
});

test('the picker uses only the latest checks bound to the eligible exact result', () => {
  const otherResult = fixtureId(12);
  const verification = { id: fixtureId(20), status: 'passed', resultRevisionId, checkedAt: '2026-01-01T00:00:00Z' };
  const novelty = {
    id: fixtureId(21),
    verdict: 'inconclusive',
    resultRevisionId,
    checkedAt: '2026-01-01T00:00:00Z',
    input: { problem: { sources: [], standingRecord: null } },
    providers: [{ delivery: { provider: 'openai', output: outputFixtures().novelty_check } }],
  };
  const entry = {
    attemptId,
    problem: { target: 'CH-40', title: 'Synthetic scope' },
    eligibleResultId: resultRevisionId,
    solves: [{ resultRevisionId, review: 'supports', targetMatch: 'exact', outcome: 'partial' }],
    verified: [verification],
    noveltyCheck: [novelty],
  };
  const project = (overrides: Partial<typeof entry> = {}) =>
    publicationAttempts([{ ...entry, ...overrides } as unknown as NoveltyIndexEntry])[0]!;
  assert.equal(project().latestVerification?.id, verification.id);
  assert.equal(project().latestNovelty?.id, novelty.id);
  assert.equal(project().missingSearch, false);
  assert.equal(project({ noveltyCheck: [] }).missingSearch, true);
  assert.equal(project({ noveltyCheck: [{ ...novelty, resultRevisionId: otherResult }] }).missingSearch, true);
  assert.equal(
    project({ noveltyCheck: [novelty, { ...novelty, resultRevisionId: otherResult }] }).missingSearch,
    false
  );
  assert.equal(
    project({ verified: [verification, { ...verification, resultRevisionId: otherResult }] }).latestVerification,
    null
  );
  assert.equal(project({ noveltyCheck: [novelty, { ...novelty, resultRevisionId: otherResult }] }).latestNovelty, null);
  assert.equal(project({ noveltyCheck: [{ ...novelty, verdict: 'prior_partial' }] }).latestNovelty, null);
  // Hardening: a check where no search returned a report cannot say that no record was found.
  const unsearched = [{ delivery: { provider: 'openai', output: null } }] as unknown as typeof novelty.providers;
  assert.equal(project({ noveltyCheck: [{ ...novelty, providers: unsearched }] }).latestNovelty, null);
  assert.equal(project({ noveltyCheck: [{ ...novelty, providers: unsearched }] }).missingSearch, false);
  assert.equal(project({ noveltyCheck: [{ ...novelty, providers: [] }] }).latestNovelty, null);
  // #192 W8f: a check of a supplied formalization is offered as a drafted one is.
  assert.equal(project().publicationBlock, undefined);
  assert.equal(
    publicationNextCommand({ ...entry, noveltyCheck: [{ ...novelty, verdict: 'no_prior_found' }] } as never),
    'publish'
  );
  const supplied = { ...entry, verified: [{ ...verification, formalizer: null }] };
  assert.equal(project(supplied).publicationBlock, undefined);
  assert.equal(
    publicationNextCommand({ ...supplied, noveltyCheck: [{ ...novelty, verdict: 'no_prior_found' }] } as never),
    'publish'
  );
});

test('one unreadable recorded original does not discard authors from the other originals', async (t) => {
  const { papers, unreadPapers, reachableUrls } = await readPublicationPapers(
    ['https://fixture.example.com/catalog', 'https://fixture.example.com/paper'],
    t.signal,
    async (url) => ({
      status: 200,
      url,
      headers: { 'content-type': 'text/html' },
      body: Buffer.from(
        url.pathname === '/catalog'
          ? '<p>Catalog without authors</p>'
          : '<div itemprop="author"><span itemprop="name">Printed Author</span></div>'
      ),
    })
  );
  assert.deepEqual(extractPublicationRecipients(papers), [{ name: 'Printed Author', email: null }]);
  assert.equal(unreadPapers, 1);
  assert.deepEqual([...reachableUrls], ['https://fixture.example.com/catalog', 'https://fixture.example.com/paper']);
  const located = { url: 'https://fixture.example.com/catalog', locator: 'Question 3' };
  const other = { url: 'https://fixture.example.com/paper', locator: null };
  assert.deepEqual(publicationQuestionReference([located, other], reachableUrls, new Map(), null), located);
  assert.deepEqual(publicationQuestionReference([located, other], new Set([other.url]), new Map(), null), other);
  const otherWithLocator = { ...other, locator: 'Section 5' };
  assert.deepEqual(
    publicationQuestionReference([located, otherWithLocator], new Set([other.url]), new Map(), null),
    otherWithLocator
  );
  assert.deepEqual(publicationQuestionReference([other], reachableUrls, new Map(), 'Section 5, Question 1'), {
    url: other.url,
    locator: 'Section 5, Question 1',
  });
});

test('paper lookups validate every recorded link and redirect before the request', async (t) => {
  const privateText = 'private scholarly filter';
  const checkText = publicationTextCheck(publicationScanner({ privateTexts: [privateText], privateFileSha256: [] }));
  const checkUrl = (url: string) => {
    sourceUrl(url, checkText);
  };
  const initial = 'https://example.com/public-paper';
  let requests = 0;
  const reader = async (_url: URL, options: Parameters<import('../src/launch/novelty-http.ts').LookupReader>[1]) => {
    requests++;
    options.beforeRequest!(new URL('https://example.org/paper?q=' + encodeURIComponent(privateText)));
    return assert.fail('A redirect containing private text reached dispatch.');
  };
  await assert.rejects(
    readPublicationPapers([initial, 'https://example.org/paper?token=synthetic'], t.signal, reader, checkUrl),
    /without credentials or private text/
  );
  assert.equal(requests, 0);
  await assert.rejects(
    readPublicationPapers([initial], t.signal, reader, checkUrl),
    /without credentials or private text/
  );
  assert.equal(requests, 1);
});

test('a working arXiv rendition is tracked without marking the recorded broken URL reachable', async (t) => {
  const archived = 'https://arxiv.org/pdf/2001.00001v3';
  const rendered = 'https://arxiv.org/html/2001.00001v3';
  const second = 'https://example.org/paper#question';
  const { reachableUrls, equivalentUrls } = await readPublicationPapers([archived, second], t.signal, async (url) => {
    assert.ok(url.href === rendered || url.href === second);
    return {
      status: 200,
      url,
      headers: { 'content-type': 'text/html' },
      body: Buffer.from('<article><header>By Alice Smith (alice@example.org)</header></article>'),
    };
  });
  assert.deepEqual([...reachableUrls], [second]);
  assert.deepEqual([...equivalentUrls], [[archived, rendered]]);
  const located = { url: archived, locator: 'Question 3' };
  const other = { url: second, locator: 'Question 2' };
  assert.deepEqual(publicationQuestionReference([located, other], reachableUrls, equivalentUrls, null), other);
  assert.deepEqual(publicationQuestionReference([located], reachableUrls, equivalentUrls, null), {
    url: rendered,
    locator: 'Question 3',
  });
});

test('arXiv redirect bodies must belong to the recorded paper version', async (t) => {
  const recorded = 'https://arxiv.org/html/2511.01234v1';
  for (const redirected of ['2511.01234v2', '2511.99999v1']) {
    const result = await readPublicationPapers([recorded], t.signal, async (url) => {
      const valid = url.pathname.startsWith('/pdf/');
      return {
        url: valid ? new URL('/html/2511.01234v1', url) : new URL('/html/' + redirected, url),
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: Buffer.from('<article><header>By ' + (valid ? 'Version Author' : 'Other Author') + '</header></article>'),
      };
    });
    assert.deepEqual(extractPublicationRecipients(result.papers), [{ name: 'Version Author', email: null }]);
    assert.deepEqual([...result.reachableUrls], []);
    assert.deepEqual([...result.equivalentUrls], [[recorded, recorded]]);
  }
});

test('sync sends only matching public identities and continues if one goes private during recording', async (t) => {
  const published = [
    record('private', 1),
    record('limited', 8),
    record('became-private', 4),
    // go-v2.53 (#162): a receipt written since then carries the publish's measured time.
    { ...record('public', 2), elapsedMs: 412_000 },
    record('replaced', 3),
  ];
  const attempt = {
    attemptId,
    published,
    verified: [{ id: fixtureId(20), status: 'passed', resultRevisionId }],
    noveltyCheck: [{ id: fixtureId(21), resultRevisionId }],
  } as unknown as NoveltyIndexEntry;
  const writes: unknown[] = [];
  const service = {
    async call(op: string, _params: unknown, body: typeof written) {
      if (op === 'listAttemptPublications') return { publications: [], next: null };
      writes.push(body);
      if (body.githubRepositoryId === 4) throw new LaunchServiceError('NOT_FOUND', null, 'recordPublicPublication');
      return { publication: { ...body, attemptId }, replayed: false };
    },
  } as Pick<LaunchService, 'call'>;
  const written = {
    repo: githubPrefix + 'public',
    githubRepositoryId: 2,
  };
  const fetcher: typeof fetch = async (input, request) => {
    assert.equal(request?.credentials, 'omit');
    const name = new URL(String(input)).pathname.slice('/repos/'.length);
    if (name.endsWith('/private')) return new Response(null, { status: 404 });
    if (name.endsWith('/limited')) return new Response(null, { status: 451 });
    const ids = new Map([
      ['fixture/public', 2],
      ['fixture/became-private', 4],
    ]);
    return Response.json({ full_name: name, id: ids.get(name) ?? 40, private: false, visibility: 'public' });
  };
  assert.deepEqual(await syncPublications([attempt], service, 'synthetic', t.signal, fetcher), {
    recorded: 1,
    conflicts: 0,
    // C7: the repository that went private before the service's own check is reported, not skipped silently.
    unconfirmed: [githubPrefix + 'became-private'],
    ineligible: [],
    incomplete: true,
    progress: { next: null, retry: [{ attemptId, githubRepositoryId: 8 }] },
  });
  assert.deepEqual(
    writes.map((value) => (value as typeof written).githubRepositoryId),
    [4, 2]
  );
  // The measured time is sent with its own receipt only; an earlier receipt sends none.
  assert.deepEqual(
    writes.map((value) => (value as { elapsedMs?: number }).elapsedMs),
    [undefined, 412_000]
  );
  assert.ok(!Object.hasOwn(writes[0] as object, 'elapsedMs'));
});

test('recovery preserves an uncertain intent and settles independently confirmed pushes exactly once', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'publication-recovery-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pushed = record('pushed', 1);
  const created = record('created', 2);
  const pending = record('pending', 3);
  const uncertainAttemptId = fixtureId(19);
  for (const [publication, status] of [
    [pushed, 'pushed'],
    [created, 'created'],
    [pending, 'pending'],
  ] as const) {
    const directory = path.join(root, 'publication-git-' + status);
    await fs.mkdir(directory, { mode: 0o700 });
    const write = (name: string, data: unknown) =>
      fs.writeFile(path.join(directory, name), JSON.stringify(data), { mode: 0o600 });
    const { createdAt, githubRepositoryId, commit, ...draft } = publication;
    const intent = { repo: publication.repo, commit, visibilityAtCreation: publication.visibilityAtCreation };
    await write('publication-intent.json', intent);
    await write('publication-history.json', {
      attemptId: status === 'pending' ? uncertainAttemptId : attemptId,
      publication: draft,
    });
    if (status === 'pending') continue;
    const receipt = { ...intent, createdAt, githubRepositoryId };
    await write('publication-created.json', receipt);
    if (status === 'pushed') await write('publication-receipt.json', receipt);
  }
  const recovered: PublicationRecord[] = [];
  const index = {
    async recordPublication(_attemptId: string, value: PublicationRecord) {
      const prior = recovered.find((receipt) => receipt.githubRepositoryId === value.githubRepositoryId);
      if (prior) assert.deepEqual(value, prior);
      else recovered.push(value);
    },
  };
  let lookups = 0;
  const connect = async () =>
    ({
      async confirmPushed(value: { githubRepositoryId: number }) {
        lookups++;
        return value.githubRepositoryId === 2;
      },
    }) as PublicationGitHub;
  const notices: string[] = [];
  const drafts: string[] = [];
  const ui = {
    async line(message: string) {
      notices.push(message);
    },
  };
  const handoff = async (_: string, record: PublicationRecord) => {
    assert.ok(record.email);
    drafts.push(record.email.subject);
  };
  assert.deepEqual(await journalPublicationHandoffs(root, attemptId, t.signal), {
    receipts: [pushed],
    unconfirmed: [created],
    incomplete: false,
  });
  assert.deepEqual(await journalPublicationHandoffs(root, uncertainAttemptId, t.signal), {
    receipts: [],
    incomplete: true,
  });
  const draftRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'publication-local-handoff-'));
  t.after(() => fs.rm(draftRoot, { recursive: true, force: true }));
  const local = {
    root: draftRoot,
    signal: t.signal,
    attemptId,
    privateTexts: [],
    ui: { line: async (_s: string) => {}, path: async (_s: string) => {} },
    journals: await journalPublicationHandoffs(root, attemptId, t.signal),
  };
  const select = (publication: PublicationRecord) => ({
    readPublicationHandoff: async () => ({ entry: undefined, publication }),
  });
  const noEmail = publicationRecordSchema.parse({ ...pushed, email: null });
  const emptyRoot = path.join(root, 'no-outreach');
  assert.equal(
    await openPublicationHandoff({
      ...local,
      root: emptyRoot,
      journals: { receipts: [], incomplete: false },
      index: select(noEmail),
    }),
    0
  );
  await assert.rejects(fs.stat(path.join(emptyRoot, 'drafts')), { code: 'ENOENT' });
  assert.equal(await openPublicationHandoff({ ...local, index: select(pushed) }), 3);
  assert.equal(await openPublicationHandoff({ ...local, index: select(publicationRecordSchema.parse(created)) }), 0);
  for (const name of ['publication-intent.json', 'publication-history.json']) {
    const target = path.join(root, 'publication-git-pushed', name);
    const intact = await fs.readFile(target);
    await fs.unlink(target);
    const orphaned = await journalPublicationHandoffs(root, attemptId, t.signal);
    assert.equal(orphaned.incomplete, true);
    assert.equal((await journalPublicationHandoffs(root, attemptId, t.signal, select(pushed))).incomplete, false);
    assert.equal(
      (await journalPublicationHandoffs(root, attemptId, t.signal, select({ ...pushed, commit: 'c'.repeat(40) })))
        .incomplete,
      true
    );
    assert.equal(await openPublicationHandoff({ ...local, journals: orphaned, index: select(pushed) }), 3);
    await fs.writeFile(target, intact, { mode: 0o600 });
  }
  const damagedRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'publication-damaged-intent-'));
  t.after(() => fs.rm(damagedRoot, { recursive: true, force: true }));
  // An active name whose directory could not be restored leaves the ordering unknown,
  // even with an otherwise usable indexed draft.
  const restoredEntry = path.join(damagedRoot, 'publication-git-restored');
  await fs.writeFile(restoredEntry, '', { mode: 0o600 });
  const journals = await journalPublicationHandoffs(damagedRoot, attemptId, t.signal);
  assert.equal(journals.incomplete, true);
  assert.equal(await openPublicationHandoff({ ...local, index: select(pushed), journals }), 3);
  assert.equal((await recoverConfirmedPublications(damagedRoot, index, t.signal, ui)).localFailure, true);
  await fs.unlink(restoredEntry);
  const pendingDirectory = path.join(damagedRoot, 'publication-git-pending');
  await fs.cp(path.join(root, 'publication-git-pending'), pendingDirectory, { recursive: true });
  const intentFile = path.join(pendingDirectory, 'publication-intent.json');
  const originalIntent = JSON.parse(await fs.readFile(intentFile, 'utf8'));
  for (const damaged of ['{', JSON.stringify({ ...originalIntent, repo: 'https://github.com/fixture/changed' })]) {
    await fs.writeFile(intentFile, damaged);
    const stopped = await recoverConfirmedPublications(damagedRoot, index, t.signal, ui, connect);
    assert.equal(stopped.incomplete, true);
    assert.ok(stopped.blockedAttempts.has(uncertainAttemptId));
  }
  const topicsFile = path.join(root, 'publication-git-pushed', 'publication-topics.json');
  const savedPush = JSON.parse(
    await fs.readFile(path.join(root, 'publication-git-pushed', 'publication-receipt.json'), 'utf8')
  );
  await fs.writeFile(topicsFile, JSON.stringify({ push: savedPush, topics: ['lean4'] }), { mode: 0o600 });
  assert.ok((await journalPublicationHandoffs(root, attemptId, t.signal)).receipts.some((p) => p.repo === pushed.repo));
  await fs.writeFile(topicsFile, JSON.stringify({ push: { ...savedPush, commit: 'f'.repeat(40) }, topics: ['lean4'] }));
  await assert.rejects(
    journalPublicationHandoffs(root, attemptId, t.signal),
    /Reconcile the saved publication receipts/
  );
  await fs.unlink(topicsFile);
  const createdFile = path.join(root, 'publication-git-pushed', 'publication-created.json');
  const createdBytes = await fs.readFile(createdFile);
  await fs.unlink(createdFile);
  assert.ok(
    (await journalPublicationHandoffs(root, attemptId, t.signal, select(pushed))).receipts.some(
      (p) => p.repo === pushed.repo
    )
  );
  await fs.writeFile(createdFile, createdBytes, { mode: 0o600 });
  const historyFile = path.join(root, 'publication-git-pushed', 'publication-history.json');
  const intactHistory = await fs.readFile(historyFile);
  const history = JSON.parse(intactHistory.toString());
  await fs.writeFile(historyFile, JSON.stringify({ ...history, topics: [null] }));
  const malformedTopics = await recoverConfirmedPublications(root, index, t.signal, ui);
  assert.ok(malformedTopics.blockedAttempts.has(attemptId));
  assert.deepEqual(await journalPublicationHandoffs(root, attemptId, t.signal), {
    receipts: [pushed],
    unconfirmed: [created],
    incomplete: false,
  });
  await fs.writeFile(historyFile, intactHistory);
  const unrelated = path.join(root, 'publication-git-unknown');
  await fs.mkdir(unrelated, { mode: 0o700 });
  await fs.writeFile(path.join(unrelated, 'publication-history.json'), '{', { mode: 0o600 });
  assert.deepEqual(await journalPublicationHandoffs(root, attemptId, t.signal), {
    receipts: [pushed],
    unconfirmed: [created],
    incomplete: true,
  });
  await fs.rm(unrelated, { recursive: true });
  notices.length = 0;
  const release = await acquirePublicationRecoveryLock(root);
  assert.ok(release);
  try {
    assert.equal(await acquirePublicationRecoveryLock(root), null);
    assert.deepEqual(await journalPublicationHandoffs(root, attemptId, t.signal), { receipts: [], incomplete: true });
    assert.equal((await syncPublicationRecovery(root, index, t.signal, ui)).recovered, 0);
    assert.equal(notices.length, 0);
  } finally {
    await release();
  }
  assert.deepEqual(await recoverConfirmedPublications(root, index, t.signal, ui), {
    recovered: 1,
    incomplete: true,
    blockedAttempts: new Set(),
  });
  assert.ok(notices.some((message) => message.includes('Run coldharvest publish to check the saved GitHub push.')));
  assert.ok(notices.some((message) => message.includes('GitHub creation was unconfirmed')));
  assert.deepEqual(await recoverConfirmedPublications(root, index, t.signal, ui), {
    recovered: 0,
    incomplete: true,
    blockedAttempts: new Set(),
  });
  assert.equal(drafts.length, 0);
  assert.equal(lookups, 0);
  const createdPath = path.join(root, 'publication-git-created', 'publication-created.json');
  const intactCreated = await fs.readFile(createdPath);
  await fs.writeFile(createdPath, '{}');
  await assert.rejects(journalPublicationHandoffs(root, attemptId, t.signal), /Reconcile.*publication-git-created/);
  const unreadable = await recoverConfirmedPublications(root, index, t.signal, { line: ui.line }, connect);
  assert.deepEqual(unreadable.blockedAttempts, new Set([attemptId, uncertainAttemptId]));
  assert.equal(lookups, 0);
  await fs.writeFile(createdPath, intactCreated);
  const unconfirmed = async () => ({ confirmPushed: async () => false });
  assert.deepEqual(await recoverConfirmedPublications(root, index, t.signal, { line: ui.line }, unconfirmed), {
    recovered: 0,
    incomplete: true,
    blockedAttempts: new Set([attemptId, uncertainAttemptId]),
  });
  const failedIndex = {
    async recordPublication() {
      throw new Error('Fixture index unavailable.');
    },
  };
  const blocked = await recoverConfirmedPublications(root, failedIndex, t.signal, { line: ui.line }, connect);
  assert.deepEqual(blocked.blockedAttempts, new Set([attemptId, uncertainAttemptId]));
  assert.deepEqual(await recoverConfirmedPublications(root, index, t.signal, { line: ui.line }, connect), {
    recovered: 1,
    incomplete: true,
    blockedAttempts: new Set([uncertainAttemptId]),
  });
  assert.equal(drafts.length, 0);
  assert.ok((await fs.readdir(root)).includes('publication-git-created'));
  assert.ok(notices.some((message) => message.includes('Open the email draft')));
  // Both pushes now have indexed markers. A lost projection can be recreated,
  // but an incompatible durable receipt must block handoff, topics and cleanup.
  const stillBlocked = await recoverConfirmedPublications(root, failedIndex, t.signal, ui, connect, handoff);
  assert.ok(stillBlocked.blockedAttempts.has(attemptId));
  assert.equal(drafts.length, 0);
  recovered.length = 0;
  await recoverConfirmedPublications(root, index, t.signal, ui, connect, handoff);
  await recoverConfirmedPublications(root, index, t.signal, ui, connect, handoff);
  assert.deepEqual(recovered.map(({ githubRepositoryId }) => githubRepositoryId).sort(), [1, 2]);
  assert.equal(lookups, 2);
  assert.equal(drafts.length, 2);
  assert.equal(drafts[0], 'Synthetic proof');
  assert.deepEqual(await fs.readdir(root), ['publication-git-pending']);
  assert.deepEqual(await recoverConfirmedPublications(root, index, t.signal, ui, connect, handoff), {
    recovered: 0,
    incomplete: true,
    blockedAttempts: new Set([uncertainAttemptId]),
  });
  for (let retry = 0; retry < 2; retry++)
    assert.deepEqual(await recoverConfirmedPublications(root, index, t.signal, ui), {
      recovered: 0,
      incomplete: false,
      blockedAttempts: new Set(),
    });
});

test('sync recognizes matching orphan push markers through the account receipt and preserves unconfirmed remnants', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'publication-orphan-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'publication-git-orphan');
  await fs.mkdir(directory, { mode: 0o700 });
  const full = publicationRecordSchema.parse(record('known-push', 81));
  const { repo, commit, createdAt, githubRepositoryId, visibilityAtCreation } = full;
  const receipt = { repo, commit, createdAt, githubRepositoryId, visibilityAtCreation };
  const marker = path.join(directory, 'publication-receipt.json');
  await fs.writeFile(marker, JSON.stringify(receipt), { mode: 0o600 });
  const index = {
    recordPublication: async () => {
      throw new Error('This push was already recorded');
    },
    readPublicationHandoff: async (
      id: string | null,
      _signal: AbortSignal,
      _journals: readonly PublicationRecord[],
      repoId?: number
    ) => {
      assert.equal(id, null);
      assert.equal(repoId, githubRepositoryId);
      return { entry: undefined, publication: full };
    },
  };
  const ui = { line: async (_line: string) => {} };
  for (const withIntent of [false, true]) {
    if (withIntent)
      await fs.writeFile(
        path.join(directory, 'publication-intent.json'),
        JSON.stringify({ repo, commit, visibilityAtCreation }),
        { mode: 0o600 }
      );
    const settled = await syncPublicationRecovery(root, index, t.signal, ui);
    assert.equal(settled.incomplete, false);
    assert.deepEqual(JSON.parse(await fs.readFile(marker, 'utf8')), receipt);
  }
  await fs.writeFile(marker, JSON.stringify({ ...receipt, commit: 'f'.repeat(40) }));
  assert.equal((await syncPublicationRecovery(root, index, t.signal, ui)).incomplete, true);
});

test('retained push recovers offline and completed topic work survives an undelivered email', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'publication-topic-recovery-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'publication-git-topics');
  await fs.mkdir(directory, { mode: 0o700 });
  const full = publicationRecordSchema.parse(record('known-push', 81));
  const { commit, createdAt, githubRepositoryId, ...draft } = full;
  const intent = { repo: full.repo, commit, visibilityAtCreation: full.visibilityAtCreation };
  const write = (name: string, data: unknown) =>
    fs.writeFile(path.join(directory, name), JSON.stringify(data), { mode: 0o600 });
  await write('publication-intent.json', intent);
  await write('publication-created.json', { ...intent, createdAt, githubRepositoryId });
  await write('publication-history.json', { attemptId, publication: draft, topics: ['lean4'] });
  const index = {
    recordPublication: async () => {},
    readPublicationHandoff: async () => ({ entry: undefined, publication: full }),
  };
  const ui = { line: async (_line: string) => {} };
  const conflictingIndex = {
    ...index,
    readPublicationHandoff: async () => ({ entry: undefined, publication: { ...full, model: 'different' } }),
  };
  const conflict = await syncPublicationRecovery(root, conflictingIndex, t.signal, ui);
  assert.equal(conflict.recovered, 0);
  assert.ok(conflict.blockedAttempts.has(attemptId));
  const offline = await syncPublicationRecovery(root, index, t.signal, ui);
  assert.equal(offline.recovered, 1);
  assert.equal(offline.incomplete, true);
  let topicChecks = 0;
  const connect = async () => ({
    confirmPushed: async () => {
      throw new Error('Unexpected branch lookup');
    },
    confirmTopics: async () => {
      topicChecks++;
    },
  });
  const pending = await recoverConfirmedPublications(root, index, t.signal, ui, connect, async () => {
    throw new Error('Draft busy');
  });
  assert.equal(pending.incomplete, true);
  assert.equal(pending.localFailure, true);
  assert.equal(topicChecks, 1);
  const topicFile = path.join(directory, 'publication-topics.json');
  const marker = await fs.readFile(topicFile, 'utf8');
  for (const invalid of ['{', JSON.stringify({ ...JSON.parse(marker), topics: ['different-topic'] })]) {
    await fs.writeFile(topicFile, invalid);
    const messages: string[] = [];
    const failure = await recoverConfirmedPublications(
      root,
      index,
      t.signal,
      {
        line: async (line) => {
          messages.push(line);
        },
      },
      connect
    );
    assert.ok(failure.localFailure && failure.blockedAttempts.has(attemptId));
    assert.ok(messages.some((line) => line.includes('Reconcile the topic receipt in ' + directory)));
    assert.equal(topicChecks, 1);
  }
  await fs.unlink(path.join(directory, 'publication-intent.json'));
  await fs.unlink(topicFile);
  let deliveries = 0;
  const unresolvedTopics = await recoverConfirmedPublications(root, index, t.signal, ui, connect, async () => {
    deliveries++;
  });
  assert.ok(unresolvedTopics.localFailure && unresolvedTopics.blockedAttempts.has(attemptId));
  assert.equal(deliveries, 1);
  assert.equal(topicChecks, 1);
  await fs.writeFile(topicFile, marker, { mode: 0o600 });
  const done = await recoverConfirmedPublications(root, index, t.signal, ui, connect, async () => {
    deliveries++;
  });
  assert.equal(deliveries, 2);
  assert.equal(done.incomplete, false);
  assert.equal(topicChecks, 1);
  assert.deepEqual(await fs.readdir(root), []);
});

function indexedPublications(published: PublicationRecord[]) {
  return {
    attemptId,
    published,
    verified: [{ id: fixtureId(20), status: 'passed', resultRevisionId }],
    noveltyCheck: [{ id: fixtureId(21), resultRevisionId }],
  } as unknown as NoveltyIndexEntry;
}

test('reopens a private draft from an old push with a long theorem, stale notes and missing addresses', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'publication-email-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const type = 'Finset.filter ' + '(Fin n → Prop) '.repeat(250);
  const publication = record('checked-proof', 42);
  publication.email = {
    to: [{ name: 'A. Author', email: null }],
    subject: 'Lean-checked statement: ' + type,
    body: [
      'Hi A. Author,',
      'Lean 4 checked a proof of this exact statement:',
      type,
      'Scope of the checked result — Three limiting frequencies are 1/2, 1/2, and 0.',
      'Outside the checked scope — This result has not been formally verified.\n\nOriginal question (quoted in earlier notes): https://papers.example.test/other',
      'Repository: ' +
        publication.repo +
        '\nOriginal question (Table 1, Class 10): https://papers.example.test/question',
      'The search on 2026-01-01 found no earlier result for this checked claim within its coverage. The search provides no basis for a novelty claim.',
    ].join('\n\n'),
  };
  const entry = indexedPublications([publication]);
  entry.problem = {
    title: 'Pattern frequen\u00adcies for a consecutive avoidance class',
    sources: [],
  } as unknown as NoveltyIndexEntry['problem'];
  entry.noveltyCheck = [
    {
      ...entry.noveltyCheck[0],
      verdict: 'no_prior_found',
      checkedAt: '2026-01-01T00:00:00Z',
      providers: [
        {
          delivery: {
            provider: 'openai',
            output: postSolveNoveltyOutputSchema.parse({
              ...outputFixtures().novelty_check,
              sources: [
                {
                  url: 'https://papers.example.test/question',
                  title: 'The original paper',
                  authors: null,
                  year: null,
                  relation: 'related',
                  evidenceKind: 'context',
                  evidence: 'Original question.',
                  access: 'abstract',
                },
              ],
              coverage: [
                {
                  material: false,
                  url: 'https://papers.example.test/booklet',
                  kind: 'unavailable',
                  detail: 'The proceedings did not exceed the download size limit.',
                },
                {
                  material: false,
                  url: null,
                  kind: 'incomplete_search',
                  detail: 'OpenAlex returned results, but Semantic Scholar returned HTTP 429. Internal operator note.',
                },
              ],
            }),
          },
        },
      ],
      input: {
        problem: entry.problem,
        lookups: [{ service: 'Semantic Scholar', limitation: 'Rate limited by the service.' }],
        claim: {
          resultRevisionId,
          outcome: 'standard_met',
          statement: 'Three limiting frequencies are 1/2, 1/2, and 0.',
          scope: { coverage: 'full', description: 'Three limiting frequencies are 1/2, 1/2, and 0.' },
        },
      },
    } as unknown as NoveltyIndexEntry['noveltyCheck'][number],
  ];
  const verification = entry.verified![0]!;
  verification.review = { note: entry.noveltyCheck[0]!.input.claim.statement } as typeof verification.review;
  const messages: string[] = [];
  const written: string[] = [];
  const options = {
    root,
    attemptId,
    index: { readPublicationHandoff: async () => ({ entry, publication }) },
    signal: t.signal,
    ui: {
      async line(message: string) {
        messages.push(message);
      },
      async path(file: string) {
        written.push(file);
      },
    },
    privateTexts: [],
  };
  assert.equal(await openPublicationHandoff(options), 0);
  assert.equal(await openPublicationHandoff(options), 0);
  assert.equal(written[0], written[1]);
  assert.ok(messages.includes(publication.repo));
  assert.match(messages.join('\n'), /Add verified email addresses for 1 recipient/);
  assert.doesNotMatch(messages.join('\n'), /Subject:|Finset|Gmail:/);
  const draft = await fs.readFile(written[0]!, 'utf8');
  assert.match(draft, /^To: A\. Author\nSubject: Lean-checked result: Table 1, Class 10/m);
  assert.match(draft, /Three limiting frequencies are 1\/2, 1\/2, and 0/);
  assert.match(draft, /Original question \(Table 1, Class 10\): https:\/\/papers\.example\.test/);
  assert.doesNotMatch(draft, /Finset|not been formally verified|Gmail:|Mailto:/);
  assert.equal((await fs.stat(written[0]!)).mode & 0o777, 0o600);
  assert.match(draft, /only through abstracts\./);
  assert.match(draft, /could not access a source/);
  assert.doesNotMatch(draft, /exceeded the download size limit|OpenAlex rate-limited access/);
  assert.doesNotMatch(draft, /Internal operator note|full search record/);
  assert.match(draft, /rate-limited for Semantic Scholar/);
  assert.match(draft, /Part of the search could not be completed/);
  const originalTitle = entry.problem.title;
  entry.problem.title = 'Earlier reference https://example.org/reference';
  assert.equal(await openPublicationHandoff(options), 0);
  const withLink = await fs.readFile(written.at(-1)!, 'utf8');
  assert.equal(withLink, draft);
  const check = entry.noveltyCheck[0]!;
  const singleProvider = {
    ...check,
    verdict: 'inconclusive',
    providers: [
      {
        delivery: {
          provider: 'openai',
          output: { ...check.providers[0]!.delivery.output!, verdict: 'no_prior_found' },
        },
      },
    ],
  } as typeof check;
  const oneProvider = publicationSearchLimits(singleProvider);
  // A new publication says how much was searched: one provider, and no second.
  assert.ok(
    oneProvider.includes('Only OpenAI searched for earlier proofs, and it found none. No second provider has checked.'),
    oneProvider.join(' ')
  );
  const sourceUrl = 'https://papers.example.test/question';
  const refutation = { sourceVersion: 'Second edition', locator: 'Theorem 3', sourceUrl, bylineUrls: [sourceUrl] };
  const refutationLimits = publicationSearchLimits({
    ...singleProvider,
    input: { ...singleProvider.input, problem: { ...check.input.problem, refutation } },
  });
  assert.match(
    refutationLimits.join(' '),
    /searched for earlier matching disproofs, and it found none\. No second provider has checked\./
  );
  const oldScope = check.input.claim.scope.description;
  await fs.unlink(written[0]!);
  check.input.claim.scope.description = 'Unprinted local evidence.';
  assert.equal(await openPublicationHandoff(options), 0);
  const restricted = await fs.readFile(written.at(-1)!, 'utf8');
  assert.doesNotMatch(restricted, /Unprinted local evidence|Three limiting frequencies/);
  assert.match(restricted, /full hypotheses/);
  await fs.unlink(written.at(-1)!);
  check.input.claim.scope.description = oldScope;
  const missingHistory = { readPublicationHandoff: async () => ({ entry: undefined, publication }) };
  await assert.rejects(
    publicationHandoffEmail(publication, missingHistory, attemptId, t.signal, []),
    /Run coldharvest sync/
  );
  const gaps = publicationSearchLimits({
    ...check,
    verdict: 'inconclusive',
    providers: [...check.providers, { delivery: { output: null } }],
    input: {
      ...check.input,
      lookups: [
        {
          service: 'arXiv',
          limitation:
            'Abstracts and metadata only. The retained results cover only part of the reported matches. Some leads were omitted to fit the lookup input limit.',
        },
        { service: 'zbMATH Open', limitation: 'Bibliographic records only.' },
        { service: 'Mathlib', limitation: 'Three Lean files exceeded the per-file size limit.' },
      ],
    },
  } as typeof check);
  assert.match(gaps.join(' '), /no usable report/);
  assert.match(gaps.join(' '), /arXiv returned abstracts and metadata only/);
  assert.match(gaps.join(' '), /arXiv covered only a subset/);
  const aggregate = publicationSearchLimits({
    ...check,
    input: {
      ...check.input,
      lookups: [
        {
          ...check.input.lookups[0]!,
          service: 'ColdHarvest',
          limitation:
            'The check input retains up to 32 distinct Lean leads. Some leads were omitted to fit the lookup input limit.',
        },
      ],
    },
  }).join(' ');
  assert.match(aggregate, /32 distinct Lean leads across all sources/);
  assert.match(aggregate, /combined input/);
  assert.doesNotMatch(aggregate, /ColdHarvest had retrieved leads omitted/);
  assert.match(gaps.join(' '), /arXiv had retrieved leads omitted/);
  assert.match(gaps.join(' '), /zbMATH Open returned bibliographic records only/);
  assert.match(gaps.join(' '), /Mathlib had local archive inspection limits/);
  assert.doesNotMatch(gaps.join(' '), /download size limit applied to Mathlib/);
  const formalHits = publicationSearchLimits({
    ...check,
    providers: [
      {
        delivery: {
          output: {
            ...check.providers[0]!.delivery.output!,
            lean: [
              { matchesTarget: 'unclear', kind: 'statement' },
              { matchesTarget: 'weaker', kind: 'partial_proof' },
            ],
          },
        },
      },
    ],
  } as typeof check).join(' ');
  assert.match(formalHits, /uncertain match/);
  assert.match(formalHits, /weaker claim/);
  assert.match(formalHits, /statement without a proof/);
  assert.match(formalHits, /partial proof/);
  for (const source of ['input', 'provider']) {
    const lead = { kind: 'proof', matchesTarget: source === 'input' ? 'exact' : 'stronger' };
    const notices = publicationSearchLimits({
      ...check,
      input: { ...check.input, lean: source === 'input' ? [lead] : [] },
      providers:
        source === 'input' ? [] : [{ delivery: { output: { ...check.providers[0]!.delivery.output!, lean: [lead] } } }],
    } as typeof check);
    assert.match(notices.join(' '), /Lean proof candidate.*The search itself did not verify the match or proof/);
    assert.ok(
      notices.join(' ').includes(source === 'input' ? 'for the original target' : 'stronger than the original target')
    );
  }
  const priorClaim = check.input.claim.statement;
  const priorBody = publication.email.body;
  const raw = 'P x';
  const savedReview = verification.review;
  check.input.claim.statement = raw;
  check.input.claim.scope.description = raw;
  verification.review = { ...savedReview, note: raw } as typeof verification.review;
  publication.email.body = priorBody.replace(type, raw).replace(oldScope, raw);
  assert.equal(await openPublicationHandoff(options), 0);
  const safeDraft = await fs.readFile(written.at(-1)!, 'utf8');
  assert.match(safeDraft, /formal statement/);
  assert.doesNotMatch(safeDraft, /P x/);
  verification.review = savedReview;
  check.input.claim.scope.description = oldScope;
  const multiline = 'Three limiting frequencies are determined.\n\nThey are 1/2, 1/2, and 0.';
  check.input.claim.statement = multiline;
  publication.email.body = priorBody.replace(
    'Scope of the checked result',
    'The reviewed result states the refutation as follows:\n\n' + multiline + '\n\nScope of the checked result'
  );
  // The separately recorded domain is independently affirmed in the linked review.
  const verify = entry.verified![0]!;
  const oldReview = verify.review;
  verify.review = { ...oldReview, note: multiline.replace(/\s+/gu, ' ') + ' ' + oldScope } as typeof verify.review;
  assert.equal(await openPublicationHandoff(options), 0);
  assert.match(await fs.readFile(written.at(-1)!, 'utf8'), /determined\. They are 1\/2/);
  verify.review = oldReview;
  check.input.claim.statement = priorClaim;
  publication.email.body = priorBody;
  const originalEmail = publication.email;
  const originalCheck = entry.noveltyCheck[0]!;
  const output = originalCheck.providers[0]!.delivery.output!;
  const related = 'The earlier article proves a weaker claim.';
  const distinction = 'It covers one direction.\n\nThe converse remains open.';
  entry.noveltyCheck[0] = {
    ...originalCheck,
    verdict: 'prior_partial',
    providers: [
      {
        ...originalCheck.providers[0]!,
        delivery: {
          ...originalCheck.providers[0]!.delivery,
          output: {
            ...output,
            verdict: 'prior_partial',
            sources: [
              {
                ...output.sources[0]!,
                title: related,
                evidence: distinction,
                evidenceKind: 'partial_result',
                relation: 'weaker',
              },
            ],
          },
        },
      },
    ],
  };
  publication.email = {
    ...originalEmail,
    body:
      originalEmail.body.split('\n\nThe search on 2026-01-01 found no earlier result')[0] +
      '\n\nThe search on 2026-01-01 found related prior work: ' +
      related +
      '\nRelation to the checked claim: ' +
      distinction +
      '\nThe search provides no basis for a novelty claim.',
  };
  assert.equal(await openPublicationHandoff(options), 0);
  const relatedDraft = await fs.readFile(written.at(-1)!, 'utf8');
  assert.match(relatedDraft, /related or weaker prior work/);
  assert.doesNotMatch(relatedDraft, /The converse remains open/);
  await fs.unlink(written.at(-1)!);
  for (const verdict of ['inconclusive', 'no_prior_found'] as const) {
    entry.noveltyCheck[0] = { ...originalCheck, verdict };
    await assert.rejects(openPublicationHandoff(options), /linked check history/);
  }
  entry.noveltyCheck[0] = { ...originalCheck, verdict: 'inconclusive' };
  publication.email = {
    ...originalEmail,
    body: originalEmail.body.replace(
      'found no earlier result for this checked claim within its coverage',
      'was inconclusive'
    ),
  };
  assert.equal(await openPublicationHandoff(options), 0);
  // Match the old draft in its own words, then report the limitations of its selected check.
  const reopened = await fs.readFile(written.at(-1)!, 'utf8');
  assert.match(reopened, /The search was incomplete\..*records the search on 2026-01-01/);
  assert.doesNotMatch(reopened, /Couldn't find any record/);
  publication.email = { ...publication.email, body: publication.email.body.replace('2026-01-01', '2026-01-02') };
  await assert.rejects(openPublicationHandoff(options), /linked check history/);
  publication.email = originalEmail;
  await assert.rejects(openPublicationHandoff(options), /linked check history/);
  entry.noveltyCheck[0] = originalCheck;
  entry.problem.title = originalTitle;
  assert.equal(await openPublicationHandoff(options), 0);
  await fs.writeFile(written[0]!, draft.replace('To: A. Author', 'To: A. Author <author@example.org>'));
  assert.equal(await openPublicationHandoff(options), 0);
  assert.equal(await openPublicationHandoff({ ...options, index: missingHistory }), 0);
  const count = written.length;
  assert.equal(await openPublicationHandoff({ ...options, journals: { receipts: [], incomplete: true } }), 3);
  assert.equal(written.length, count);
  assert.equal(written.at(-1), written[0]);
  assert.match(await fs.readFile(written[0]!, 'utf8'), /^To: A. Author <author@example.org>/);
});

test('a dead visibility-cursor writer leaves the previous cursor usable and the next write recoverable', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'publication-dead-position-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'publication-sync.json');
  const cursor = publicationSyncCursor(file);
  const next = { attemptId, githubRepositoryId: 91 };
  await cursor.update((state) => {
    state.next = next;
  });
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { writeFile } from 'node:fs/promises';
    import { acquirePathLock } from ${JSON.stringify(new URL('../src/persistence/path-lock.ts', import.meta.url).href)};
    await acquirePathLock(process.argv[1], process.argv[2]);
    await writeFile(process.argv[2] + '.stage', 'truncated', {mode: 0o600});
    process.exit(19);
  `,
      root,
      file,
    ],
    { encoding: 'utf8' }
  );
  assert.equal(child.status, 19, child.stderr);
  assert.deepEqual(await cursor.read(), { next, retry: [] });
  await cursor.update((state) => {
    state.next = null;
    state.retry = [next];
  });
  assert.deepEqual(await cursor.read(), { next: null, retry: [next] });
  assert.deepEqual(await fs.readdir(root), ['publication-sync.json']);
});

test('visibility sync can replace a malformed cursor and preserve its original bytes', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'publication-corrupt-position-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'publication-sync.json');
  const malformed = Buffer.from([0xff, 0x40]);
  await fs.writeFile(file, malformed, { mode: 0o600 });
  const cursor = publicationSyncCursor(file);
  assert.deepEqual(await cursor.read(), { next: null, retry: [] });
  const next = { attemptId, githubRepositoryId: 92 };
  await cursor.update((current) => {
    current.next = next;
  });
  assert.deepEqual(await cursor.read(), { next, retry: [] });
  const retained = (await fs.readdir(root)).find((name) => name.startsWith('publication-sync.json.invalid-'));
  assert.ok(retained);
  assert.deepEqual(await fs.readFile(path.join(root, retained)), malformed);
});

test('anonymous quota resumes the unchecked suffix and preserves earlier failed lookups', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'publication-position-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cursorFile = path.join(root, 'publication-sync.json');
  const attempt = indexedPublications([record('private', 1), record('flaky', 2), record('public', 3)]);
  const flaky = { attemptId, githubRepositoryId: 2 };
  const remaining = { attemptId, githubRepositoryId: 3 };
  await fs.writeFile(cursorFile, JSON.stringify({ next: remaining }), { mode: 0o600 });
  const cursor = publicationSyncCursor(cursorFile);
  assert.deepEqual(await cursor.read(), { next: remaining, retry: [] });
  const browsed: string[] = [];
  let settled = false;
  const lookup: typeof fetch = async (input) => {
    const name = new URL(String(input)).pathname.slice('/repos/'.length);
    browsed.push(name);
    if (name.endsWith('/private')) return new Response(null, { status: 404 });
    const id = name.endsWith('/flaky') ? 2 : 3;
    return settled
      ? Response.json({ full_name: name, id, private: false, visibility: 'public' })
      : new Response(null, { status: id === 2 ? 503 : 429 });
  };
  const service = {
    async call(op: string, _params: unknown, body: object) {
      if (op === 'listAttemptPublications') return { publications: [], next: null };
      return { publication: { ...body, attemptId }, replayed: false };
    },
  } as Pick<LaunchService, 'call'>;
  const first = await syncPublications([attempt], service, 'synthetic', t.signal, lookup);
  assert.deepEqual(first, {
    recorded: 0,
    conflicts: 0,
    unconfirmed: [],
    ineligible: [],
    incomplete: true,
    progress: { next: remaining, retry: [flaky] },
  });
  assert.deepEqual(browsed, ['fixture/private', 'fixture/flaky', 'fixture/public']);
  await cursor.update((state) => Object.assign(state, first.progress));
  const restored = await cursor.read();
  settled = true;
  browsed.length = 0;
  assert.deepEqual(await syncPublications([attempt], service, 'synthetic', t.signal, lookup, restored), {
    recorded: 2,
    conflicts: 0,
    unconfirmed: [],
    ineligible: [],
    incomplete: false,
    progress: { next: null, retry: [] },
  });
  assert.deepEqual(browsed, ['fixture/flaky', 'fixture/public']);
});

test('a persistent server lookup failure gets priority without starving a previously private repository', async (t) => {
  const attempt = indexedPublications([record('earlier', 1), record('unavailable', 2)]);
  const browsed: string[] = [];
  let earlierPublic = false;
  const service = {
    async call(op: string, _params: unknown, body: { githubRepositoryId: number }) {
      if (op === 'listAttemptPublications') return { publications: [], next: null };
      if (body.githubRepositoryId === 2)
        throw new LaunchServiceError('PUBLICATION_LOOKUP_UNAVAILABLE', null, 'recordPublicPublication');
      return { publication: { ...body, attemptId }, replayed: false };
    },
  } as Pick<LaunchService, 'call'>;
  const lookup: typeof fetch = async (input) => {
    const name = new URL(String(input)).pathname.slice('/repos/'.length);
    browsed.push(name);
    const id = name.endsWith('/earlier') ? 1 : 2;
    return id === 1 && !earlierPublic
      ? new Response(null, { status: 404 })
      : Response.json({ full_name: name, id, private: false, visibility: 'public' });
  };
  const first = await syncPublications([attempt], service, 'synthetic', t.signal, lookup);
  const progress = { next: null, retry: [{ attemptId, githubRepositoryId: 2 }] };
  assert.deepEqual(first, { recorded: 0, conflicts: 0, unconfirmed: [], ineligible: [], incomplete: true, progress });
  earlierPublic = true;
  browsed.length = 0;
  const retried = await syncPublications([attempt], service, 'synthetic', t.signal, lookup, first.progress);
  assert.deepEqual(retried, {
    recorded: 1,
    conflicts: 0,
    unconfirmed: [],
    ineligible: [],
    incomplete: true,
    progress,
  });
  assert.deepEqual(browsed, ['fixture/unavailable', 'fixture/earlier']);
});

test('sync detects conflicting server bindings on reads and on concurrent writes', async (t) => {
  const existing = record('known', 1);
  const racing = record('racing', 2);
  const attempt = indexedPublications([existing, racing]);
  for (const changed of [
    { verifyCheckId: fixtureId(90) },
    { noveltyCheckId: fixtureId(91) },
    { resultRevisionId: fixtureId(92) },
    { repo: githubPrefix + 'different-name' },
  ]) {
    const service = {
      async call(op: string) {
        if (op === 'listAttemptPublications')
          return { publications: [{ ...existing, attemptId, resultRevisionId, ...changed }], next: null };
        throw new LaunchServiceError('IDEMPOTENCY_CONFLICT', null, 'recordPublicPublication');
      },
    } as Pick<LaunchService, 'call'>;
    const lookup: typeof fetch = async (input) => {
      const name = new URL(String(input)).pathname.slice('/repos/'.length);
      assert.equal(name, 'fixture/racing');
      return Response.json({ full_name: name, id: 2, private: false, visibility: 'public' });
    };
    const synced = await syncPublications([attempt], service, 'synthetic', t.signal, lookup);
    assert.equal(synced.recorded, 0);
    assert.equal(synced.conflicts, 2);
    assert.equal(synced.incomplete, true);
  }
});

test('#179 (owner decision): a repository the service will not record for this account is declined, not retried', async (t) => {
  const local = record('local', 2);
  const attempt = indexedPublications([local]);
  const lookup: typeof fetch = async (input) => {
    const name = new URL(String(input)).pathname.slice('/repos/'.length);
    return Response.json({ full_name: name, id: 2, private: false, visibility: 'public' });
  };
  const refusing = (retryAfterSeconds: number | null) =>
    ({
      async call(op: string) {
        if (op === 'listAttemptPublications') return { publications: [], next: null };
        throw new LaunchServiceError(
          'FORBIDDEN',
          null,
          'recordPublicPublication',
          null,
          undefined,
          retryAfterSeconds,
          retryAfterSeconds === null ? "Publishing isn't available on this account." : null
        );
      },
    }) as Pick<LaunchService, 'call'>;
  // Publishing is for administrators: an unrecorded repository (or another binding of a recorded one) is refused for
  // good, so it is reported as not eligible and the next sync does not try it again.
  assert.deepEqual(await syncPublications([attempt], refusing(null), 'synthetic', t.signal, lookup), {
    recorded: 0,
    conflicts: 0,
    unconfirmed: [],
    ineligible: [],
    declined: [local.repo],
    incomplete: false,
    progress: { next: null, retry: [] },
  });
  // A request budget (FORBIDDEN with a retry hint, from an older contract) is still one to retry.
  const throttled = await syncPublications([attempt], refusing(30), 'synthetic', t.signal, lookup);
  assert.equal(throttled.declined, undefined);
  assert.equal(throttled.incomplete, true);
});

test('CH-74 ignores printed poser names and retains the collection editors', async (t) => {
  // Shape-only fixture from client #62. The recorded target locator is the TeX filename.
  const text = await fs.readFile(new URL('./fixtures/publication/kourovka/entries.txt', import.meta.url), 'utf8');
  const entry = publicationCollectionEntry('Kourovka Notebook 10.2', null, '21tkt.tex')!;
  assert.equal(entry.number, '10.2');
  const address = 'https://arxiv.org/abs/1401.0300';
  for (const signature of ['(V. S. Anashin)', '\nV. S. Anashin', 'Proposed by V. S. Anashin.']) {
    const numbered = text.replace('closure properties.', 'closure properties involving\n2 conjugacy classes?\n82');
    const body = numbered.replace('(V. S. Anashin)', signature);
    const paper = await readPublicationPaper(
      address,
      t.signal,
      async (url) => ({
        url,
        status: 200,
        headers: { 'content-type': url.pathname.startsWith('/pdf/') ? 'application/pdf' : 'text/html' },
        body: Buffer.from(
          url.pathname.startsWith('/pdf/')
            ? '%PDF-fixture'
            : '<main><div itemprop="author"><span itemprop="name">Printed Editor</span></div></main>'
        ),
      }),
      async (_bytes, _signal, includeEntries) => {
        assert.equal(includeEntries, true);
        return {
          text: 'The Kourovka Notebook',
          entries: body.replace(
            'Edited by E. I. Khukhro and V. D. Mazurov',
            '\fEdited by\nE. I. Khukhro\nand V. D. Mazurov.'
          ),
          authors: ['E. I. Khukhro', 'V. D. Mazurov'],
        };
      },
      undefined,
      undefined,
      entry
    );
    assert.deepEqual(paper.collectionCredit?.editors, ['E. I. Khukhro', 'V. D. Mazurov']);
    assert.deepEqual(paper.collectionCredit?.posers, []);
    assert.deepEqual(
      extractPublicationRecipients([paper]).map((r) => r.name),
      ['E. I. Khukhro', 'V. D. Mazurov']
    );
  }
  const generic = publicationCollectionEntry('Question 7', 'Finite Geometry Problems', 'Problem 7')!;
  const html =
    '<main><p>Editors: Ada Brown</p><p>Problem 7. Which examples exist?</p><p>Source: Proposed by Jane Smith.</p><p>Problem 8. Another entry.</p></main>';
  const paper = publicationPaperFromHtml(html, generic);
  assert.deepEqual(paper.collectionCredit?.posers, []);
  const article = publicationPaperFromHtml(
    '<main><p>Editor: Ada Brown</p><div itemprop="author"><span itemprop="name">Article Author</span></div><p>Question 7. Can this hold?</p></main>',
    publicationCollectionEntry('A paper on graphs', null, 'Question 7')
  );
  assert.deepEqual(extractPublicationRecipients([article]), [{ name: 'Article Author', email: null }]);
  assert.equal(article.collectionCredit, undefined);
});

test('a rejected optional redirect does not invalidate a readable copy or enter its source links', async (t) => {
  const address = 'https://arxiv.org/abs/1401.0300';
  const found = await readPublicationPapers(
    [address],
    t.signal,
    async (url, options) => {
      if (url.pathname.startsWith('/html/')) options.beforeRequest!(new URL(url.href + '?access_token=private'));
      return {
        url,
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: Buffer.from('<div itemprop="author"><span itemprop="name">Article Author</span></div>'),
      };
    },
    (url) => {
      if (new URL(url).search) throw new Error('Unsafe redirect');
    }
  );
  assert.deepEqual(extractPublicationRecipients(found.papers), [{ name: 'Article Author', email: null }]);
  assert.ok(![...found.reachableUrls, ...found.equivalentUrls.values()].some((s) => new URL(s).search));
});

test('an original without a readable byline keeps its citation and has no recipients', async (t) => {
  const url = 'https://example.org/problem-list';
  const result = await readPublicationPapers([url], t.signal, async (url) => ({
    url,
    status: 200,
    headers: { 'content-type': 'text/html' },
    body: Buffer.from('<p>Problem statement only</p>'),
  }));
  assert.deepEqual(result.papers, []);
  assert.deepEqual(result.unreadUrls, [url]);
  assert.ok(result.reachableUrls.has(url));
});

test('an ordinary article keeps its printed authors when its title mentions open problems', async (t) => {
  const entry = publicationCollectionEntry('Open problems on finite groups', null, null)!;
  const html =
    '<main><p>Some open problems</p><div itemprop="author"><span itemprop="name">Alice Smith</span></div></main>';
  const paper = publicationPaperFromHtml(html, entry);
  assert.equal(paper.collectionCredit, undefined);
  assert.deepEqual(extractPublicationRecipients([paper]), [{ name: 'Alice Smith', email: null }]);
  const pdf = await readPublicationPaper(
    'https://example.org/article.pdf',
    t.signal,
    async (url) => ({
      url,
      status: 200,
      headers: { 'content-type': 'application/pdf' },
      body: Buffer.from('%PDF-fixture'),
    }),
    async () => ({ text: 'Open problems on finite groups\nBy Alice Smith\nAbstract', authors: [] }),
    undefined,
    undefined,
    entry
  );
  assert.deepEqual(pdf, paper);
  const emptyCollection = publicationPaperFromHtml(
    '<p>Kourovka Notebook</p>',
    publicationCollectionEntry('Kourovka Notebook 10.2', null, '21tkt.tex')
  );
  assert.deepEqual(publicationOutreachSources([emptyCollection, paper]), {
    papers: [paper],
  });
});

test('null-email publication journals are private even without a confirmed commit', () => {
  const journal = {
    repo: 'https://github.com/example/private',
    visibilityAtCreation: 'private',
    verifyCheckId: 'verify',
    noveltyCheckId: 'novelty',
    email: null,
  };
  const check = publicationTextCheck(publicationScanner({ privateTexts: [], privateFileSha256: [] }));
  for (const text of [JSON.stringify(journal), 'Quoted publication details: ' + JSON.stringify(journal)]) {
    assert.throws(() => check(text), /private/i);
  }
});

test('collection credit ignores names in selected entries, adjacent entries and references', () => {
  const numbered = publicationCollectionEntry('Kourovka Notebook 10.2', null, '21tkt.tex');
  const from = (rows: string[], context = numbered) =>
    publicationPaperFromHtml('<main>' + rows.map((r) => '<p>' + r + '</p>').join('') + '</main>', context);
  for (const marker of ['*10.3.', '∗10.3.', '10.3∗.', '10.3†.']) {
    const paper = from([
      'Kourovka Notebook',
      'Edited by<br>A. Brown<br>B. Jones',
      '10.2. Is there an example?',
      marker + ' Another question. (Other Proposer)',
      '10.4. Last question.',
    ]);
    assert.deepEqual(paper.collectionCredit?.posers, []);
    assert.deepEqual(paper.collectionCredit?.editors, ['A. Brown', 'B. Jones']);
  }
  const entry = publicationCollectionEntry('A question on paths', 'Egres Open', null);
  const single = from(
    [
      'Egres Open',
      'A question on paths',
      'Are all paths bounded?',
      'Proposed by Jane Smith.',
      'Update: the finite case is known.',
    ],
    entry
  );
  const page = (rest: string) =>
    publicationPaperFromHtml(
      '<main><p>Egres Open</p><h1>A question on paths</h1><p>Are all paths bounded?</p>' + rest + '</main>',
      entry
    );
  assert.deepEqual(
    page('<p>Proposed by Jane Smith.</p><p>Update: the finite case is known.</p>').collectionCredit?.posers,
    []
  );
  assert.deepEqual(page('<h2>Another question</h2><p>Proposed by Other Proposer.</p>').collectionCredit?.posers, []);
  assert.deepEqual(single.collectionCredit?.posers, []);
  assert.deepEqual(
    from([
      'Kourovka Notebook',
      'Edited by',
      'Ada Brown',
      'Princeton University',
      'Second Edition',
      '10.2. A question.',
      '(R. Poser)',
      'References',
      '[1] X',
      '(J. Smith)',
    ]).collectionCredit,
    { collection: 'Kourovka Notebook', entry: '10.2', label: 'Problem', posers: [], editors: ['Ada Brown'] }
  );
  const numberedNote = from([
    'Kourovka Notebook',
    '10.2. A question.',
    'Proposed by Jane Smith.',
    'Update: still open.',
    '10.3. Another question.',
  ]);
  assert.deepEqual(numberedNote.collectionCredit?.posers, []);
  const ordinary = publicationPaperFromHtml(
    '<article><header><p>Open problems on finite groups</p><p>Editor: Ada Brown</p><span itemprop="author">Alice Smith</span></header><p>Question 4.2. Is there an example?</p><p>This question was posed by Paul Erdős.</p><p>Question 4.3. Another question.</p></article>',
    publicationCollectionEntry('Open problems on finite groups', 'Open problems on finite groups', 'Question 4.2')
  );
  assert.deepEqual(extractPublicationRecipients([ordinary]), [{ name: 'Alice Smith', email: null }]);
  assert.equal(ordinary.collectionCredit, undefined);
});

test('explicit article bylines outrank ambiguous collection titles, and collection roles stay inside their printed group', () => {
  const article = publicationCollectionEntry('A question on finite groups', 'Some open problems', 'Question 4.2');
  const paper = publicationPaperFromHtml(
    '<header><h1>Some open problems</h1><p>Editor: Ada Brown</p><span itemprop="author">Alice Smith</span></header><p>Question 4.2. Is this possible?</p><p>Question 4.3. Another.</p>',
    article
  );
  assert.equal(paper.collectionCredit, undefined);
  assert.deepEqual(extractPublicationRecipients([paper]), [{ name: 'Alice Smith', email: null }]);
  const selected = publicationCollectionEntry('Kourovka Notebook 10.2', null, '21tkt.tex');
  const partial = publicationPaperFromHtml(
    '<h1>The Kourovka Notebook</h1><h2>Editors: Ada Brown</h2><p>New York</p><p>10.2. Is this always true?</p><p>A special case was posed by Paul Erdős.</p><p>(Burnside Conjecture)</p>',
    selected
  );
  assert.deepEqual(partial.collectionCredit?.editors, ['Ada Brown']);
  assert.deepEqual(partial.collectionCredit?.posers, []);
});

test('collection titles and update credits stay tied to their source and selected problem', () => {
  const entry = publicationCollectionEntry('Historical question', 'A paper about graphs', 'Question 4.2');
  const article = publicationPaperFromHtml(
    '<article><h1>A paper about graphs</h1><header><span itemprop="author">Article Author</span></header><h2>Problem list</h2><p>Question 4.2. Is there an example? (Historical Poser)</p></article>',
    entry
  );
  assert.equal(article.collectionCredit, undefined);
  const book = publicationPaperFromHtml(
    '<h1>Kourovka Notebook</h1><p>10.2. Is there an example?</p><p>(R. Poser)</p><p>Update: the problem was solved. (O. Solver)</p><p>10.3. Next.</p>',
    publicationCollectionEntry('Kourovka Notebook 10.2', null, null)
  );
  assert.deepEqual(book.collectionCredit?.posers, []);
});

test('unreachable outreach sources leave a visible gap without preventing publication', async (t) => {
  const original = 'https://example.org/original';
  const result = await readPublicationPapers([original], t.signal, async () => {
    throw new Error('connection unavailable');
  });
  assert.deepEqual(result.unreadUrls, [original]);
  assert.deepEqual(publicationOutreachSources(result.papers), { papers: [] });
  assert.deepEqual(
    publicationQuestionReference([{ url: original, locator: null }], result.reachableUrls, result.equivalentUrls, null),
    { url: original, locator: null }
  );
});

test('editor continuations keep printed editors and exclude addresses', () => {
  const entry = publicationCollectionEntry('Kourovka Notebook 10.2', null, null);
  const parse = (front: string, body: string) =>
    publicationPaperFromHtml('<h1>Kourovka Notebook</h1>' + front + '<p>10.2. A question.</p>' + body, entry)
      .collectionCredit;
  assert.deepEqual(parse('<p>Edited by Ada Brown and</p><p>Bob Jones</p>', '<p>(Lie Algebras)</p>')?.editors, [
    'Ada Brown',
    'Bob Jones',
  ]);
  assert.deepEqual(parse('<p>Edited by Ada Brown</p><p>and Bob Jones</p>', '<p>(Hall Subgroups)</p>')?.posers, []);
  assert.deepEqual(
    parse('<p>Edited by Ada Brown<br>New York</p>', '<p>(n ≥ 3)</p><p>Proposed by Jane Smith.</p>')?.posers,
    []
  );
  assert.deepEqual(parse('<p>Edited by Ada Brown<br>New York</p>', '')?.editors, ['Ada Brown']);
  assert.deepEqual(parse('', '<p>(Moufang Loops)</p>')?.posers, []);
});

for (const contact of ['missing', 'matching', 'conflicting'] as const) {
  test('arXiv editor outreach checks the same PDF rendition when the HTML address is ' + contact, async (t) => {
    const paths: string[] = [];
    const paper = await readPublicationPaper(
      'https://arxiv.org/abs/1401.0300',
      t.signal,
      async (url) => {
        paths.push(url.pathname);
        const html = url.pathname.startsWith('/html/');
        const primary = '<h1>Kourovka Notebook</h1><p>Edited by Ada Brown</p>';
        const byline =
          '<div itemprop="author"><span itemprop="name">Ada Brown</span>' +
          '<span itemprop="email">' +
          (contact === 'matching' ? 'ada@example.org' : 'different@example.org') +
          '</span></div>';
        return {
          url: html ? new URL(url.href + 'v2') : url,
          status: 200,
          headers: { 'content-type': html ? 'text/html' : 'application/pdf' },
          body: Buffer.from(html ? primary + (contact === 'missing' ? '' : byline) : '%PDF-fixture'),
        };
      },
      async () => ({
        text: 'Kourovka Notebook\nBy Ada Brown\nada@example.org\nAbstract',
        entries: 'Kourovka Notebook\nEdited by Ada Brown\n10.2. A question.',
        authors: ['Ada Brown'],
      }),
      undefined,
      undefined,
      publicationCollectionEntry('Kourovka Notebook 10.2', null, 'Problem 10.2')
    );
    assert.deepEqual(paths, ['/html/1401.0300', '/pdf/1401.0300v2']);
    assert.deepEqual(extractPublicationRecipients([paper]), [
      { name: 'Ada Brown', email: contact === 'conflicting' ? null : 'ada@example.org' },
    ]);
  });
}

test('only a collection role with a matching printed name inherits a public mailbox', () => {
  const entry = publicationCollectionEntry('Kourovka Notebook 10.2', null, null);
  const byline =
    '<div itemprop="author"><span itemprop="name">Ada Brown</span><span itemprop="email">ada@example.org</span></div>';
  const collection = (extra: string) =>
    publicationPaperFromHtml(
      '<h1>Kourovka Notebook</h1><p>Editor: Ada Brown</p>' + byline + '<p>10.2. A question.</p>' + extra,
      entry
    );
  const unsigned = publicationPaperFromHtml(
    '<h1>Kourovka Notebook</h1>' + byline + '<p>10.2. Unsigned entry.</p>',
    entry
  );
  assert.deepEqual(unsigned.authors, []);
  const editors = collection('');
  assert.deepEqual(extractPublicationRecipients([editors]), [{ name: 'Ada Brown', email: 'ada@example.org' }]);
  assert.deepEqual(extractPublicationRecipients([collection('<p>(A. Poser and<br>B. Poser)</p>')]), [
    { name: 'Ada Brown', email: 'ada@example.org' },
  ]);
  const article = publicationPaperFromHtml(
    '<h1>Problem list for finite groups</h1><p>Editor: Beth Jones</p>' + byline,
    publicationCollectionEntry('Question 2', 'Problem list for finite groups', 'Question 2')
  );
  assert.equal(article.collectionCredit, undefined);
  for (const sources of [
    [article, editors],
    [editors, article],
  ]) {
    const selected = publicationOutreachSources(sources);
    assert.deepEqual(selected.papers, [article]);
    assert.deepEqual(selected.collectionCredit, editors.collectionCredit);
  }
});

test('a collection recognized in HTML uses editor fallback when only one PDF entry is legible', async (t) => {
  const entry = publicationCollectionEntry('Question 7', 'Finite Geometry Problems', 'Problem 7');
  const paper = await readPublicationPaper(
    'https://arxiv.org/abs/1401.0300v2',
    t.signal,
    async (url) => {
      const pdf = url.pathname.startsWith('/pdf/');
      return {
        url,
        status: 200,
        headers: { 'content-type': pdf ? 'application/pdf' : 'text/html' },
        body: Buffer.from(
          pdf
            ? '%PDF-fixture'
            : '<main><h1>Collection of open problems in geometry</h1><p>Problem 7. First question.</p><p>Problem 8. Next question.</p></main>'
        ),
      };
    },
    async () => ({
      text: 'Finite Geometry Problems\nBy Ada Brown\nAbstract',
      authors: [],
      entries:
        'Editors: Ada Brown\nProblem 7. Selected question? (A.\nPoser and B. Poser)\nNote: Known for finite examples. (R. Solver)',
    }),
    undefined,
    undefined,
    entry
  );
  assert.deepEqual(paper.collectionCredit?.editors, ['Ada Brown']);
  assert.deepEqual(paper.collectionCredit?.posers, []);
  assert.deepEqual(
    extractPublicationRecipients([paper]).map(({ name }) => name),
    ['Ada Brown']
  );
});

test('an unreadable article byline and numbered problems alone do not establish a collection', async (t) => {
  const entry = publicationCollectionEntry('Extremal question', 'Some extremal problems', 'Problem 3');
  const body =
    'Some extremal problems\nProblem 1. First.\nProblem 3. Is it true?\nThis problem was posed by Paul Erdős.\nProblem 4. Next.';
  await assert.rejects(
    readPublicationPaper(
      'https://example.org/article.pdf',
      t.signal,
      async (url) => ({
        url,
        status: 200,
        headers: { 'content-type': 'application/pdf' },
        body: Buffer.from('%PDF-fixture'),
      }),
      async () => ({ text: 'Some extremal problems\nAbstract', entries: body, authors: [] }),
      undefined,
      undefined,
      entry
    ),
    /printed author byline/u
  );
  assert.throws(
    () =>
      publicationPaperFromHtml(
        '<main>' +
          body
            .split('\n')
            .map((line) => '<p>' + line + '</p>')
            .join('') +
          '</main>',
        entry
      ),
    /printed author byline/u
  );
});
