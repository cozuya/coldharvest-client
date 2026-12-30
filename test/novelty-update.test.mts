import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  canonicalTransportJson,
  noveltyCheckSchema,
  noveltyContextSchema,
  noveltySuppliedPaperCharacterLimit as suppliedCharacterLimit,
  supportsSuppliedPapers,
  type NoveltyCheck,
} from '@coldharvest/contracts/go-v2';
import { fixtureId, fixtureTime, outputFixtures, profileFixture } from '@coldharvest/contracts/go-v2/fixtures';
import { parseArguments } from '../src/args.ts';
import { runNoveltyCommand, updateUnavailableLine } from '../src/launch/novelty-command.ts';
import { LookupUnavailable } from '../src/launch/novelty-http.ts';
import type { NoveltyIndexEntry } from '../src/launch/novelty-index.ts';
import type { NoveltyTarget } from '../src/launch/novelty-others.ts';
import { cutCopiedPassages, givenPapers, paperTextsSection } from '../src/launch/novelty-pdf.ts';
import { lockPendingNovelty, pendingNoveltyAttempts, type PendingNovelty } from '../src/launch/novelty-pending.ts';
import { noveltyCard, noveltyMarkdown, noveltyNext, suppliedPaperLines } from '../src/launch/novelty-report.ts';
import {
  everyCopy,
  forgetWrongCopies,
  keepSuppliedTexts,
  keptCopies,
  missesPaper,
  noOwnNameLine,
  othersUpdateLine,
  printedNamesLine,
  paperNamed,
  papersOfCheck,
  papersToSupply,
  rememberedLines,
  rememberedPapers,
  rememberGiven,
  rememberPapers,
  suppliedPrivacyLines,
  suppliedRows,
  unreadPapers,
  type PaperSupply,
  type SuppliedPaper,
} from '../src/launch/novelty-update.ts';
import { LaunchServiceError } from '../src/launch/service.ts';
import { addsTo, suppliedHistory } from '../src/launch/supplied-history.ts';
import type { DocumentReader } from '../src/launch/supplied-file.ts';
import { masksOf } from '../src/launch/supplied-masks.ts';

const signal = new AbortController().signal;
const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const thesis = 'https://library.example.org/theses/7';
const journal = 'https://journals.example.org/doi/10.1234/abc.7';
const doi = 'https://doi.org/10.1234/ABC.7';

type Output = NonNullable<NoveltyCheck['providers'][number]['delivery']['output']>;
type Papers = NonNullable<NoveltyCheck['input']['papers']>;
const attemptId = fixtureId(43);
const resultRevisionId = fixtureId(41);
const problem = {
  targetId: fixtureId(40),
  target: 'CH-40',
  title: 'Harmonic labels',
  targetVersionId: fixtureId(44),
  targetVersion: 1,
  statement: 'Every tree has a harmonic labelling.',
  assumptions: null,
  successStandard: null,
  sources: [],
};
const claim = {
  resultRevisionId,
  outcome: 'standard_met' as const,
  statement: 'A tree with a harmonic labelling.',
  scope: { coverage: 'full' as const, description: 'Full scope', assumptions: [] },
};
const gap = (url: string | null, material = true): Output['coverage'][number] => ({
  kind: 'unavailable',
  url,
  material,
  detail: 'It could not be opened.',
});
const source = (
  url: string,
  access: Output['sources'][number]['access'],
  title: string
): Output['sources'][number] => ({
  url,
  title,
  authors: null,
  year: null,
  relation: 'related',
  evidenceKind: 'context',
  evidence: 'A synthetic note.',
  access,
});
const readRow = (url: string, cut: boolean): Papers[number] => ({
  kind: 'read',
  url,
  pdfUrl: url,
  pdfSha256: sha256(url),
  textSha256: sha256('text ' + url),
  extractor: { name: 'pdftotext', version: '24.02.0' },
  pages: 12,
  totalPages: cut ? 80 : 12,
  characters: 40_000,
  cut,
  license: null,
});
function stored(id: number, day: number, output: Partial<Output>, papers?: Papers, lead?: string): NoveltyCheck {
  const profile = profileFixture('novelty', 'subscription');
  return noveltyCheckSchema.parse({
    id: fixtureId(id),
    attemptId,
    targetId: problem.targetId,
    resultRevisionId,
    checkedAt: `2026-11-${String(day).padStart(2, '0')}T00:00:00.000Z`,
    verdict: 'inconclusive',
    input: {
      problem,
      claim,
      lookups: lead
        ? [
            {
              service: 'Source links',
              query: 'Participant-supplied DOI',
              hits: 1,
              limitation: 'Named by the participant.',
              results: [{ title: 'The named paper', url: lead, detail: 'Not verified.' }],
            },
          ]
        : [],
      lean: [],
      ...(papers && { papers }),
      currentDate: '2026-11-19',
    },
    providers: [
      {
        outputRole: 'novelty_check',
        profile: { ...profile, model: { ...profile.model, provider: 'openai', modelId: 'gpt-6-luna', effort: 'high' } },
        instructions: 'Synthetic instructions',
        delivery: {
          provider: 'openai',
          spendMicrousd: null,
          failure: null,
          output: {
            ...outputFixtures().novelty_check,
            verdict: 'inconclusive',
            sources: [],
            coverage: [],
            ...output,
          },
        },
      },
    ],
  });
}

test('novelty --update: the command line pairs each paper with its file, and refuses a pair that is not one', () => {
  const parsed = (...args: string[]) => {
    const result = parseArguments(['novelty', 'ch-40', ...args]);
    return result.ok && result.command.kind === 'novelty' ? (result.command.update ?? null) : result;
  };
  assert.deepEqual(parsed('--update'), []);
  assert.equal(parsed(), null);
  assert.deepEqual(
    parsed(
      '--update',
      '--paper',
      '10.1234/abc',
      '--file',
      '~/a b.pdf',
      '--pages=40-62,3',
      `--paper=${thesis}`,
      '--file=c.pdf',
      '--yes'
    ),
    [
      {
        paper: '10.1234/abc',
        file: '~/a b.pdf',
        pages: [
          { from: 3, to: 3 },
          { from: 40, to: 62 },
        ],
      },
      { paper: thesis, file: 'c.pdf' },
    ]
  );
  const says = (pattern: RegExp, ...args: string[]) => {
    const result = parseArguments(['novelty', 'CH-40', ...args]);
    assert.ok(!result.ok && pattern.test(result.message), args.join(' ') + ': ' + JSON.stringify(result));
  };
  says(/Each --paper needs your PDF/, '--update', '--paper', thesis);
  says(/Each --paper needs your PDF/, '--update', '--paper', thesis, '--paper', doi, '--file', 'x.pdf');
  says(/--file goes right after/, '--update', '--file', 'x.pdf');
  says(/--file goes right after/, '--update', '--paper', thesis, '--file', 'x.pdf', '--file', 'y.pdf');
  says(/--file needs the path/, '--update', '--paper', thesis, '--file');
  says(/--file needs the path/, '--update', '--paper', thesis, '--file', '--yes');
  says(/--pages goes right after/, '--update', '--pages', '4');
  says(/--pages needs page numbers/, '--update', '--paper', thesis, '--file', 'x.pdf', '--pages', 'iv');
  says(/--paper needs the address or DOI/, '--update', '--paper', 'A Thesis', '--file', 'x.pdf');
  says(/go with --update/, '--paper', thesis, '--file', 'x.pdf');
  says(/not both/, '--update', '--doi', '10.1234/x');
  says(/--update --yes needs each paper/, '--update', '--yes');
  assert.equal(parseArguments(['verify', 'CH-40', '--update']).ok, false);
  // `--hide` covers the copies kept from before too, so it needs no --update.
  const hiding = parseArguments(['novelty', 'CH-40', '--hide', ' Ann Sample ', '--hide=Example University', '--yes']);
  assert.ok(hiding.ok && hiding.command.kind === 'novelty');
  assert.deepEqual(hiding.command.hide, ['Ann Sample', 'Example University']);
  says(/--hide needs the text/, '--hide');
  says(/--hide needs the text/, '--hide', '--yes');
  says(/--hide needs the text/, '--hide', 'x');
  says(/at most 200 characters/, '--hide', 'x'.repeat(201));
  says(/at most 20 times/, ...Array.from({ length: 21 }, (_, index) => ['--hide', 'name ' + index]).flat());
});

test('novelty --update: the papers offered are those the newest check to name each could not read in full', () => {
  const cut = 'https://ok.example.org/long.pdf';
  const later = 'https://ok.example.org/later.pdf';
  const snippet = 'https://ok.example.org/snippet.pdf';
  const lead = 'https://doi.org/10.5555/lead';
  const older = stored(
    1,
    1,
    { coverage: [gap(later), gap('https://search.example.org/search?q=trees'), gap(null)], sources: [] },
    [readRow(cut, true)]
  );
  const newer = stored(
    2,
    2,
    {
      coverage: [gap(thesis), gap(journal, false)],
      sources: [source(thesis, 'unavailable', 'A Thesis on Trees'), source(snippet, 'snippet', 'A snippet')],
    },
    [
      readRow(later, false),
      { kind: 'unreadable', url: doi, pdfUrl: null, pdfSha256: null, reason: 'no_open_pdf', license: null },
    ],
    lead
  );
  const { listed, named } = unreadPapers([older, newer]);
  assert.deepEqual(listed, [
    { url: lead, title: 'The named paper', part: null },
    { url: thesis, title: 'A Thesis on Trees', part: null },
    { url: doi, title: null, part: null },
    { url: cut, title: null, part: { pages: 12, total: 80 } },
  ]);
  // Read in full since, or only cited: not offered, but a person may still name it. A search page is no paper.
  assert.deepEqual([...named].sort(), [thesis, journal, doi, cut, later, snippet, lead].sort());
  assert.equal(missesPaper(newer), true);
  assert.equal(missesPaper(stored(3, 3, { coverage: [gap(null), gap(journal, false)] }, [readRow(cut, true)])), false);

  // The address is the check's own, however a person writes it.
  assert.equal(paperNamed(thesis, named), thesis);
  for (const typed of [
    '10.1234/abc.7',
    'doi:10.1234/ABC.7',
    'https://doi.org/10.1234/abc.7',
    'http://dx.doi.org/10.1234/abc.7',
  ])
    assert.equal(paperNamed(typed, named), doi, typed);
  assert.equal(paperNamed('10.1234/abc.7', [thesis, journal]), journal);
  assert.equal(paperNamed('10.1234/abc', [thesis, journal]), null);
  // A DOI may go on after a slash: that is another paper's. A page of the publisher's for the same paper is not.
  assert.equal(paperNamed('10.1234/abc.7', ['https://doi.org/10.1234/abc.7/ch-2', journal + '/ch-2']), null);
  for (const more of ['/full', '/5054321', '/2846/A-title-of-it'])
    assert.equal(paperNamed('10.1234/abc.7', [journal + more]), journal + more);
  assert.equal(paperNamed('https://library.example.org/theses/8', named), null);
});

const words = (page: number) =>
  `Page ${page} on harmonic labels. ` + 'Trees and their labels are studied in this synthetic note. '.repeat(12);
const document = (pages: string[], title: string | null = null): DocumentReader => ({
  missing: async () => null,
  read: async () => ({ pages, title }),
});

/** A terminal that answers in order, and what it was shown. */
function terminal(answers: (string | null)[]) {
  const shown: string[] = [];
  const offered: { value: string; label: string; hint?: string }[][] = [];
  const next = (message: string) => {
    shown.push('? ' + message);
    assert.ok(answers.length, 'an unexpected question: ' + message);
    return answers.shift()!;
  };
  return {
    shown,
    offered,
    left: answers,
    ui: {
      line: async (message: string) => void shown.push(message),
      choose: async <T extends string>(
        message: string,
        options: readonly { value: T; label: string; hint?: string }[]
      ) => {
        offered.push([...options]);
        const answer = next(message);
        assert.ok(answer === null || options.some(({ value }) => value === answer), `${answer} is not offered`);
        return answer as T | null;
      },
      inputText: async (message: string, _initial: string, validate: (value: string) => string | undefined) => {
        const answer = next(message);
        const refused = answer === null ? undefined : validate(answer);
        if (refused) shown.push('! ' + refused);
        return refused ? next(message) : answer;
      },
    },
  };
}
async function folder(t: { after: (done: () => Promise<void>) => void }, ...files: string[]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'novelty-update-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const file of files) await fs.writeFile(path.join(root, file), '%PDF-1.4 ' + file);
  return root;
}
const supply = (cwd: string, ui: PaperSupply['ui'], more: Partial<PaperSupply> = {}): PaperSupply => ({
  cwd,
  windowsPath: null,
  ui,
  signal,
  checks: [
    stored(1, 1, { coverage: [gap(thesis), gap(doi)], sources: [source(thesis, 'blocked', 'A Thesis on Trees')] }),
  ],
  result: 'CH-40',
  subject: 'Every tree has a harmonic labelling.',
  command: 'ch novelty CH-40',
  files: [],
  yes: false,
  reader: document([words(1), words(2)], 'Harmonic Labels'),
  ...more,
});

test('novelty --update: a person picks a paper, gives its file, sees what it is and which pages go, and may give another', async (t) => {
  const root = await folder(t, 'mine.pdf');
  await fs.writeFile(path.join(root, 'notes.txt'), 'no PDF');
  const { ui, shown, offered, left } = terminal([
    'paper:' + thesis,
    'gone.pdf',
    'notes.txt',
    "'mine.pdf'",
    'no',
    'mine.pdf',
    'yes',
    'paper:' + doi,
    '',
    'done',
  ]);
  const asked = await papersToSupply(supply(root, ui));
  assert.ok('papers' in asked);
  assert.equal(left.length, 0);
  const text = `[page 1]\n${words(1).trim()}\n\n[page 2]\n${words(2).trim()}`;
  assert.deepEqual(asked.papers, [
    {
      addresses: [thesis],
      text,
      textSha256: sha256(text),
      ranges: [{ from: 1, to: 2 }],
      pages: { total: 2, given: 2 },
      cut: false,
    },
  ]);
  assert.deepEqual(offered[0], [
    { value: 'paper:' + thesis, label: 'A Thesis on Trees', hint: thesis + ' · not opened' },
    { value: 'paper:' + doi, label: doi, hint: doi + ' · not opened' },
    { value: 'other', label: 'Another paper a check named, by its address or DOI' },
  ]);
  // The one supplied is not offered again.
  assert.deepEqual(
    offered.at(-1)!.map(({ value }) => value),
    ['done', 'paper:' + doi, 'other']
  );
  const where = '? Where is your PDF of it? Drag the file here or type its path. Press Enter to go back.';
  const what = [
    'Title in the file: Harmonic Labels',
    'Masked in the text: 0 places. Deleted because they stand on most pages: 0 lines.',
    'All 2 pages will be read.',
    '? Is this the paper, and are these the pages to read?',
  ];
  assert.deepEqual(shown, [
    '? Which paper do you have a copy of?',
    where,
    'No file was found at gone.pdf.',
    where,
    'notes.txt is not a PDF. Only a PDF can be supplied.',
    where,
    ...what,
    where,
    ...what,
    '? Do you have a copy of another paper?',
    where,
    '? Do you have a copy of another paper?',
  ]);
});

test('novelty --update: a long paper says which whole pages go and why, and takes other pages instead', async (t) => {
  const root = await folder(t, 'long.pdf');
  const long = Array.from({ length: 100 }, (_, index) =>
    Array.from({ length: 1000 }, (_, word) => 'word' + String.fromCharCode(97 + ((index * 7 + word) % 26))).join(' ')
  );
  long[59] = 'Conjecture. Every tree has a harmonic labelling. ' + long[59];
  const { ui, shown } = terminal(['paper:' + thesis, 'long.pdf', 'pages', '90-120', '40-62', 'yes', 'done']);
  const asked = await papersToSupply(supply(root, ui, { reader: document(long) }));
  assert.ok('papers' in asked);
  const [paper] = asked.papers;
  assert.ok(paper!.text.length <= suppliedCharacterLimit);
  assert.deepEqual(
    [paper!.ranges, paper!.pages, paper!.cut],
    [
      [
        { from: 1, to: 1 },
        { from: 40, to: 57 },
      ],
      { total: 100, given: 19 },
      true,
    ]
  );
  // Every page given is whole.
  const numbers = [1, ...Array.from({ length: 18 }, (_, index) => 40 + index)];
  for (const [index, page] of paper!.text.split(/\n\n(?=\[page )/u).entries())
    assert.equal(page, `[page ${numbers[index]}]\n${long[numbers[index]! - 1]!.trim()}`);
  const pages = shown.filter((line) => /will be read/.test(line));
  assert.match(
    pages[0]!,
    /^19 of 100 pages will be read: pages 1.*\b(?:59-61|60)\b.*\. The paper is too long to read in one check \(at most 120,000 characters\), so these are its opening pages and those closest to this result\.$/
  );
  assert.equal(
    pages[1],
    '19 of 100 pages will be read: pages 1 and 40-57. Page 1 goes with them, so the checker can tell which paper it is. One check reads at most 120,000 characters of a paper, so it leaves out pages 58-62. To have the rest read, run another check with --pages 58-62.'
  );
  assert.ok(shown.includes('! This PDF has 100 pages.'));
  assert.ok(shown.some((line) => line.startsWith('The file begins: worda wordb')));
});

test('novelty --update: one page over the limit, or pages without text, stop with why and send nothing', async (t) => {
  const root = await folder(t, 'x.pdf');
  const huge = 'word '.repeat(suppliedCharacterLimit / 5);
  const files = (pages?: { from: number; to: number }[]) => [{ paper: thesis, file: 'x.pdf', ...(pages && { pages }) }];
  const run = async (reader: DocumentReader, pages?: { from: number; to: number }[]) => {
    const { ui, shown } = terminal([]);
    return [await papersToSupply(supply(root, ui, { reader, yes: true, files: files(pages) })), shown.at(-1)];
  };
  // One such page refuses the file, unless other pages of it were asked for.
  const refused = [
    { code: 2 },
    'Page 2 has more text than one check can read (120,000 characters), so this file can’t be used. You can supply a copy without that page. Nothing was started.',
  ];
  assert.deepEqual(await run(document([words(1), huge])), refused);
  assert.deepEqual(await run(document([words(1), huge]), [{ from: 2, to: 2 }]), refused);
  // One too long to search for names is refused too, though all of it but a line is empty.
  assert.deepEqual(await run(document([words(1), 'Licensed to Jo Example' + '\n'.repeat(500_001)])), refused);
  assert.deepEqual(await run(document([words(1), huge, words(3)]), [{ from: 3, to: 3 }]), [
    {
      papers: [
        {
          ...paper([thesis], `[page 1]\n${words(1).trim()}\n\n[page 3]\n${words(3).trim()}`),
          ranges: [
            { from: 1, to: 1 },
            { from: 3, to: 3 },
          ],
          pages: { total: 3, given: 2 },
          cut: true,
        },
      ],
      found: [],
    },
    '2 of 3 pages will be read: pages 1 and 3. Page 1 goes with them, so the checker can tell which paper it is.',
  ]);
  // A page without text was not read: it is left out, named, and never counts as given.
  assert.equal(
    (await run(document([words(1), '', words(3), ' 4 '])))[1],
    '2 of 4 pages will be read: pages 1 and 3. 2 pages have no text (2 and 4), so the check can’t count this file as read in full. If they are just blank, another copy won’t change that.'
  );
  assert.match(
    String((await run(document(['', '', ''])))[1]),
    /^This PDF holds no text: it looks like a scan.* Nothing was started\.$/
  );
  assert.match(
    String((await run(document([words(1), words(2), '']), [{ from: 3, to: 3 }]))[1]),
    /^These pages hold no text: they look scanned/
  );
  assert.match(
    String((await run(document([words(1)]), [{ from: 1, to: 9 }]))[1]),
    /This PDF has 1 page, so there is no page 9/
  );
  // In a terminal, pages that cannot be given are asked for again.
  const { ui, shown } = terminal(['yes']);
  ui.inputText = async () => '1';
  const asked = await papersToSupply(
    supply(root, ui, { reader: document([words(1), words(2), '']), files: files([{ from: 3, to: 3 }]) })
  );
  assert.ok('papers' in asked);
  assert.ok(shown.some((line) => /^These pages hold no text/.test(line)));
  assert.deepEqual(asked.papers[0]!.ranges, [{ from: 1, to: 1 }]);
});

test('novelty --update: in a script every paper and file is checked before anything starts, and one paper is given once', async (t) => {
  const root = await folder(t, 'a.pdf', 'b.pdf');
  const run = async (files: PaperSupply['files'], more: Partial<PaperSupply> = {}) => {
    const { ui, shown } = terminal([]);
    const asked = await papersToSupply(supply(root, ui, { files, yes: true, ...more }));
    return { asked, shown };
  };
  // The same file for both addresses the paper was named by: one text, two addresses.
  const twice = await run([
    { paper: thesis, file: 'a.pdf' },
    { paper: '10.1234/abc.7', file: 'a.pdf' },
  ]);
  assert.ok('papers' in twice.asked);
  assert.equal(twice.asked.papers.length, 1);
  assert.deepEqual(twice.asked.papers[0]!.addresses, [thesis, doi]);
  assert.deepEqual(twice.shown, [
    `Paper: ${thesis}`,
    'Title in the file: Harmonic Labels',
    'Masked in the text: 0 places. Deleted because they stand on most pages: 0 lines.',
    'All 2 pages will be read.',
    `Paper: ${doi}`,
    'Title in the file: Harmonic Labels',
    'Masked in the text: 0 places. Deleted because they stand on most pages: 0 lines.',
    'All 2 pages will be read.',
  ]);
  const unknown = await run([
    { paper: thesis, file: 'a.pdf' },
    { paper: '10.9999/new', file: 'b.pdf' },
  ]);
  assert.deepEqual(unknown, {
    asked: { code: 2 },
    shown: [
      'No check of CH-40 names 10.9999/new as a paper it could not read in full, so your copy cannot be used yet. Run ch novelty CH-40 --doi 10.9999/new first. If that check cannot read it, supply your copy then. Nothing was started.',
    ],
  });
  assert.match(
    (
      await run([
        { paper: doi, file: 'a.pdf' },
        { paper: '10.1234/abc.7', file: 'b.pdf' },
      ])
    ).shown[0]!,
    /twice\. Nothing was started\.$/
  );
  // A missing second file is said before the first paper is shown.
  assert.deepEqual(
    (
      await run([
        { paper: thesis, file: 'a.pdf' },
        { paper: doi, file: 'gone.pdf' },
      ])
    ).shown,
    ['No file was found at gone.pdf. Nothing was started.']
  );
  // More papers than one check reads are refused before any is shown.
  const four = [thesis, journal, doi, 'https://ok.example.org/4.pdf'];
  let count = 0;
  const distinct: DocumentReader = {
    missing: async () => null,
    read: async () => ({ pages: [words(++count)], title: null }),
  };
  assert.deepEqual(
    (
      await run(
        four.map((paper) => ({ paper, file: 'a.pdf' })),
        { reader: distinct, checks: [stored(1, 1, { coverage: four.map((url) => gap(url)) })] }
      )
    ).shown,
    ['One check reads at most 3 papers. Nothing was started.']
  );
  // No reader on this machine: what to install, and nothing is started.
  const none = await run([{ paper: thesis, file: 'a.pdf' }], {
    reader: { missing: async () => 'Install the reader.', read: async () => assert.fail('no reader') },
  });
  assert.deepEqual(none, {
    asked: { code: 3 },
    shown: ['Install the reader.', 'Without it your copy cannot be read. Nothing was started.'],
  });
  // Without a terminal, the papers and the command that names them are listed.
  const { ui, shown } = terminal([null]);
  assert.deepEqual(await papersToSupply(supply(root, ui)), { code: 2 });
  assert.deepEqual(shown.slice(1), [
    `Not read in full: A Thesis on Trees · ${thesis}`,
    `Not read in full: ${doi}`,
    'Use an interactive terminal, or name each paper and your PDF of it: ch novelty CH-40 --update --paper <address or DOI> --file <path to the PDF> --yes',
  ]);
  const unasked = terminal([null]);
  assert.deepEqual(await papersToSupply(supply(root, unasked.ui, { files: [{ paper: thesis, file: 'a.pdf' }] })), {
    code: 2,
  });
  assert.equal(unasked.shown.at(-1), 'Use --yes to confirm these papers without an interactive terminal.');
  // Two files with the same text but another length cannot both be recorded.
  let read = 0;
  const alike: DocumentReader = {
    missing: async () => null,
    read: async () => ({ pages: read++ ? [words(1), words(2)] : [words(1)], title: null }),
  };
  assert.match(
    (
      await run(
        [
          { paper: thesis, file: 'a.pdf', pages: [{ from: 1, to: 1 }] },
          { paper: doi, file: 'b.pdf', pages: [{ from: 1, to: 1 }] },
        ],
        { reader: alike }
      )
    ).shown.at(-1)!,
    /^These pages hold the same text as your copy of .* One check can take only one of them\. Nothing was started\.$/
  );
  // Nothing unread, or no check at all.
  assert.deepEqual((await run([], { yes: false, checks: [stored(1, 1, {})] })).shown, [
    'The novelty checks of CH-40 name no paper they could not read in full.',
    'To have a check look for another paper, run ch novelty CH-40 --doi <DOI>',
  ]);
  assert.deepEqual((await run([], { yes: false, checks: [] })).shown, [
    'CH-40 has no novelty check yet. Run ch novelty CH-40 first: its report names the papers it could not read.',
  ]);
});

type Match = 'named_paper' | 'other_paper' | 'unclear';
type Ranges = [number, number][];
/** A copy given to a check: some pages of a file with this many, whose text these pages make. */
const copy = (url: string, given: Ranges, totalPages: number, file = 'a'): Papers[number] => ({
  kind: 'supplied',
  url,
  textSha256: sha256(JSON.stringify([file, given, totalPages])),
  pageRanges: given.map(([from, to]) => ({ from, to })),
  pages: given.reduce((sum, [from, to]) => sum + to - from + 1, 0),
  totalPages,
  characters: 4000,
});
/** A stored check that was given these copies, and what each provider's report says of them. */
function judged(
  day: number,
  papers: Papers,
  reports: Partial<Record<'openai' | 'anthropic', { match?: Match; note?: string; missing?: string[] }>>
): NoveltyCheck {
  const base = stored(day, day, {}, undefined);
  const [lane] = base.providers;
  return noveltyCheckSchema.parse({
    ...base,
    input: { ...base.input, papers },
    providers: Object.entries(reports).map(
      ([provider, { match = 'named_paper', note = 'Its title says so.', missing }]) => ({
        ...lane!,
        profile: {
          ...lane!.profile,
          model: {
            ...lane!.profile.model,
            provider,
            modelId: provider === 'openai' ? 'gpt-6-luna' : 'claude-opus-5-6',
          },
        },
        delivery: {
          ...lane!.delivery,
          provider,
          output: {
            ...lane!.delivery.output!,
            coverage: (missing ?? []).map((url) => gap(url)),
            suppliedPapers: papers.map(({ url }) => ({ url, match, note })),
          },
        },
      })
    ),
  });
}

test('novelty --update: a copy settles its paper only when it adds to all that the checks that missed a part had', () => {
  const part = copy(thesis, [[1, 10]], 80);
  const first = judged(1, [part], { openai: { missing: [thesis] } });
  assert.deepEqual(unreadPapers([first]).listed, [{ url: thesis, title: null, part: { pages: 10, total: 80 } }]);
  const listed = (...checks: NoveltyCheck[]) => unreadPapers(checks).listed.map(({ url }) => url);
  const reading = (paper: Papers[number], day = 2) => judged(day, [paper], { openai: {} });
  // Pages none of them had, or the whole file once.
  assert.deepEqual(listed(first, reading(copy(thesis, [[11, 30]], 80))), []);
  assert.deepEqual(listed(first, reading(copy(thesis, [[1, 80]], 80))), []);
  // The same text, pages they had between them, or a part of a file of another length.
  assert.deepEqual(listed(first, reading(part)), [thesis]);
  const second = judged(2, [copy(thesis, [[11, 30]], 80)], { openai: { missing: [thesis] } });
  assert.deepEqual(listed(first, second, reading(copy(thesis, [[5, 25]], 80), 3)), [thesis]);
  assert.deepEqual(unreadPapers([first, second]).listed[0]!.part, { pages: 30, total: 80 });
  assert.deepEqual(listed(first, reading(copy(thesis, [[11, 30]], 82))), [thesis]);
  assert.deepEqual(listed(first, reading(copy(thesis, [[1, 82]], 82))), []);
  // An earlier reading settles nothing that a later check still missed.
  assert.deepEqual(
    listed(reading(copy(thesis, [[11, 30]], 80), 1), judged(2, [part], { openai: { missing: [thesis] } })),
    [thesis]
  );
  // A whole file that every report calls the paper, and whose text names nothing missing, was read.
  assert.deepEqual(listed(stored(1, 1, { coverage: [gap(thesis)] }), reading(copy(thesis, [[1, 80]], 80))), []);
  const row = (given: Ranges, totalPages: number, file?: string) => {
    const paper = copy(thesis, given, totalPages, file);
    assert.ok(paper.kind === 'supplied');
    return paper;
  };
  // A check whose reviewers all failed read nothing: the paper stays listed.
  const failed = judged(2, [copy(thesis, [[1, 80]], 80)], { openai: {} });
  failed.providers[0]!.delivery = { ...failed.providers[0]!.delivery, output: null, failure: 'time limit' };
  assert.deepEqual(unreadPapers([stored(1, 1, { coverage: [gap(thesis)] }), failed]).listed, [
    { url: thesis, title: null, part: null },
  ]);
  // Once a later check has read the paper itself, neither that copy nor a wrong one keeps it listed.
  const found = stored(3, 3, { sources: [source(thesis, 'full_text', 'A Thesis on Trees')] });
  const wrong = judged(2, [copy(thesis, [[1, 80]], 80)], { openai: { match: 'other_paper' } });
  for (const supplied of [failed, wrong])
    assert.deepEqual(unreadPapers([stored(1, 1, { coverage: [gap(thesis)] }), supplied, found]).listed, []);
  // Until then the wrong copy is said, since that provider must accept one once any check has.
  assert.deepEqual(unreadPapers([stored(1, 1, { coverage: [gap(thesis)] }), wrong]).listed, [
    { url: thesis, title: null, part: null, objectors: ['openai'] },
  ]);
  // A whole copy cited from a snippet, with nothing named missing: not read in full, and not listed; it may be named.
  const cited = judged(2, [copy(thesis, [[1, 80]], 80)], { openai: {} });
  const [lane] = cited.providers;
  lane!.delivery = {
    ...lane!.delivery,
    output: { ...lane!.delivery.output!, sources: [source(thesis, 'snippet', 'A Thesis on Trees')] },
  };
  const after = unreadPapers([stored(1, 1, { coverage: [gap(thesis)] }), cited]);
  assert.deepEqual([after.listed, after.named], [[], [thesis]]);
  assert.equal(addsTo(row([[1, 80]], 80, 'b'), [row([[1, 80]], 80)]), false);
  assert.equal(addsTo(row([[3, 4]], 80), []), true);
});

test('novelty --update: a paper given under two addresses is one; a provider that did not accept a copy must accept one', () => {
  const both = [copy(thesis, [[1, 10]], 80), copy(doi, [[1, 10]], 80)];
  const first = judged(1, both, { openai: { missing: [doi] } });
  assert.deepEqual(
    unreadPapers([first]).listed.map(({ url }) => url),
    [doi, thesis]
  );
  // More of it given under one address settles that one alone.
  const more = judged(2, [copy(doi, [[11, 80]], 80)], { openai: {} });
  assert.deepEqual(
    unreadPapers([first, more]).listed.map(({ url }) => url),
    [thesis]
  );
  assert.equal(suppliedHistory([first, more], thesis).missed.length, 2);
  // One provider's doubt stays until that provider takes a copy for the paper.
  const doubted = judged(1, [copy(thesis, [[1, 80]], 80)], { openai: {}, anthropic: { match: 'unclear' } });
  const again = (provider: 'openai' | 'anthropic') => judged(2, [copy(thesis, [[1, 80]], 80, 'b')], { [provider]: {} });
  assert.deepEqual(unreadPapers([doubted]).listed, [
    { url: thesis, title: null, part: null, objectors: ['anthropic'] },
  ]);
  assert.deepEqual(unreadPapers([doubted, again('openai')]).listed.length, 1);
  assert.deepEqual(unreadPapers([doubted, again('anthropic')]).listed, []);
  // Of a paper with two addresses, a doubt about one holds for both.
  const same = judged(1, [copy(thesis, [[1, 80]], 80), copy(doi, [[1, 80]], 80)], { openai: {} });
  const doubt = judged(2, [copy(doi, [[1, 80]], 80, 'b')], { openai: { match: 'unclear' } });
  assert.deepEqual(suppliedHistory([same, doubt], thesis).objectors, ['openai']);
  const accepted = judged(3, [copy(doi, [[1, 80]], 80, 'c')], { openai: {} });
  assert.deepEqual(suppliedHistory([same, doubt, accepted], doi).objectors, []);
  // The other address stays doubted until a copy given for it is accepted.
  assert.deepEqual(suppliedHistory([same, doubt, accepted], thesis).objectors, ['openai']);
  const doubtedBoth = judged(2, [copy(thesis, [[1, 80]], 80, 'b'), copy(doi, [[1, 80]], 80, 'b')], {
    openai: { match: 'unclear' },
  });
  assert.deepEqual(suppliedHistory([same, doubtedBoth, accepted], doi).objectors, []);
  assert.deepEqual(suppliedHistory([same, doubtedBoth, accepted], thesis).objectors, ['openai']);
  // Two spellings of one address in a check: a doubt about either is a doubt.
  const spelled = judged(2, [copy(doi, [[1, 80]], 80, 'b'), copy(doi.toLowerCase(), [[1, 80]], 80, 'b')], {
    openai: {},
  });
  spelled.providers[0]!.delivery.output!.suppliedPapers![0]!.match = 'unclear';
  assert.deepEqual(suppliedHistory([same, spelled], doi).objectors, ['openai']);
  // A wrong file given for two addresses does not make them one paper.
  const wrong = judged(1, both, { openai: { match: 'other_paper' } });
  assert.deepEqual(suppliedHistory([wrong], thesis).copies.length, 1);
});

test('novelty --update: before a check starts, a person is told when these pages cannot settle the paper, and what can', async (t) => {
  const root = await folder(t, 'a.pdf');
  // Six pages, two to a check.
  const six = Array.from(
    { length: 6 },
    (_, index) => 'abcdef'[index]!.repeat(5) + (' tree' + 'abcdef'[index]!).repeat(9000)
  );
  const read = async (checks: NoveltyCheck[], more: Partial<PaperSupply> = {}, answers: string[] = []) => {
    const { ui, shown, left } = terminal(answers);
    const asked = await papersToSupply(
      supply(root, ui, {
        checks,
        reader: document(six),
        files: [{ paper: thesis, file: 'a.pdf' }],
        yes: !answers.length,
        ...more,
      })
    );
    assert.equal(left.length, 0);
    assert.ok('papers' in asked, shown.join('\n'));
    return { shown, papers: asked.papers };
  };
  const first = judged(1, [copy(thesis, [[1, 2]], 6)], { openai: { missing: [thesis] } });
  // Pages not read yet go first, with the title page.
  const next = await read([first]);
  assert.deepEqual(next.papers[0]!.ranges, [
    { from: 1, to: 1 },
    { from: 3, to: 3 },
  ]);
  assert.match(
    next.shown.at(-1)!,
    /^2 of 6 pages will be read: pages 1 and 3\. An earlier check already had page 2\. /
  );
  // Pages they had: said, with those not read yet, and other pages are the first choice.
  const files = [{ paper: thesis, file: 'a.pdf', pages: [{ from: 1, to: 2 }] }];
  assert.equal(
    (await read([first], { files })).shown.at(-1),
    'Earlier checks already had these pages and still missed a part, so this paper will stay listed as unread. Not read yet: pages 3-6.'
  );
  const chosen = await read([first], { files }, ['pages', '4', 'yes']);
  assert.deepEqual(chosen.papers[0]!.ranges, [
    { from: 1, to: 1 },
    { from: 4, to: 4 },
  ]);
  // Every page with text was read, in parts.
  const parts = [1, 3, 5].map((from, index) =>
    judged(index + 1, [copy(thesis, [[from, from + 1]], 6)], { openai: { missing: [thesis] } })
  );
  assert.equal(
    (await read(parts)).shown.at(-1),
    'Earlier checks already had every page with text and still missed a part, so this paper will stay listed as unread.'
  );
  const other = judged(1, [copy(thesis, [[1, 2]], 9)], { openai: { missing: [thesis] } });
  assert.match((await read([other])).shown.at(-1)!, /^An earlier check had a file with a different number of pages, /);
  // Another participant's check beside the solver's own settles nothing anyway, which is said before.
  assert.doesNotMatch((await read([first], { files, settles: false })).shown.join('\n'), /listed as unread/);
  const doubted = judged(1, [copy(thesis, [[1, 2]], 6)], { openai: {}, anthropic: { match: 'other_paper' } });
  assert.ok(
    (await read([doubted])).shown.includes(
      'Anthropic did not accept the last copy as this paper, so it stays listed as unread until Anthropic does. Include Anthropic in this check.'
    )
  );
  // More of a file given under two addresses goes under both again.
  const both = judged(1, [copy(thesis, [[1, 2]], 6), copy(doi, [[1, 2]], 6)], { openai: { missing: [thesis] } });
  const again = await read([both]);
  assert.deepEqual(again.papers[0]!.addresses, [thesis, doi]);
  assert.ok(
    again.shown.includes(`An earlier check had this file for ${doi} as well, so it goes under that address too.`)
  );
  assert.deepEqual(
    (
      await read([both], {
        files: [
          { paper: thesis, file: 'a.pdf' },
          { paper: doi, file: 'a.pdf' },
        ],
      })
    ).papers.map(({ addresses }) => addresses),
    [[thesis, doi]]
  );
});

test('novelty --update: the end says what each reviewer made of the copy, and a wrong one is not used again', async (t) => {
  const root = await folder(t);
  const papers = [copy(thesis, [[1, 40]], 80), copy(doi, [[1, 40]], 80)];
  const check = judged(1, papers, {
    openai: { note: 'Pages 41-62 may hold the converse.', missing: [thesis] },
    anthropic: { match: 'other_paper', note: 'It is a survey by others.' },
  });
  const said = [
    `${thesis} and ${doi} · OpenAI: it is the paper. Pages 41-62 may hold the converse.`,
    `${thesis} and ${doi} · Anthropic: it is another paper. It is a survey by others.`,
    'Anthropic did not accept a copy as the paper it was supplied for, so that paper stays listed as unread until Anthropic does. Include Anthropic in the next check.',
  ];
  assert.deepEqual(suppliedPaperLines(check), said);
  assert.deepEqual(suppliedPaperLines(check, false), said.slice(0, 2));
  assert.deepEqual(suppliedPaperLines(stored(1, 1, { coverage: [gap(thesis)] })), []);
  const rows = noveltyCard(check, { time: null, report: null }).rows;
  assert.deepEqual(
    rows.flatMap((row) => (typeof row === 'object' && 'label' in row && row.label === 'Your copy' ? [row.value] : [])),
    said
  );
  assert.ok(
    noveltyMarkdown([check]).includes(
      `Supplied papers:\n\n- ${thesis} and ${doi} (pages 1-40 of 80 given) — it is the paper: Pages 41-62 may hold the converse.\n`
    )
  );
  // One report still takes it for the paper: it is kept. None does: forgotten, that copy alone.
  const kept = papers.map((row) => {
    assert.ok(row.kind === 'supplied');
    return row;
  });
  const [one] = kept;
  const mine: SuppliedPaper = {
    ...paper([thesis, doi], 'my copy'),
    textSha256: sha256('my copy'),
  };
  const other = paper(['https://ok.example.org/other'], 'another copy');
  const wrongly = (match: Match, textSha256: string) =>
    judged(
      2,
      kept.map((row) => ({ ...row, textSha256 })),
      { openai: { match } }
    );
  await keepSuppliedTexts(root, [mine, other]);
  await rememberPapers(root, resultRevisionId, [mine, other]);
  await forgetWrongCopies(root, check);
  await forgetWrongCopies(root, wrongly('unclear', mine.textSha256));
  await forgetWrongCopies(root, wrongly('other_paper', one!.textSha256));
  assert.deepEqual(await rememberedPapers(root, resultRevisionId), [mine, other]);
  const wrong = wrongly('other_paper', mine.textSha256);
  assert.ok(suppliedPaperLines(wrong).includes('A copy that is another paper is not used again.'));
  await forgetWrongCopies(root, wrong);
  assert.deepEqual(await rememberedPapers(root, resultRevisionId), [other]);
});

const paper = (addresses: string[], text: string): SuppliedPaper => ({
  addresses,
  text,
  textSha256: sha256(text),
  ranges: [{ from: 1, to: 1 }],
  pages: { total: 1, given: 1 },
  cut: false,
});

test('novelty --update: a text named by two addresses is given once under both, and its copied passages are cut', () => {
  const copied = Array.from({ length: 120 }, (_, index) => 'word' + index).join(' ');
  const { textSha256 } = paper([], copied);
  const section = paperTextsSection({
    given: [{ address: thesis, also: [doi], textSha256, text: copied }],
    notGiven: [],
  });
  assert.ok(section.includes(`\n--- ${thesis} ${doi} (text sha256 ${textSha256}) ---\n${copied}`));
  const papers = givenPapers('{"task":1}\n\n' + section)!;
  assert.deepEqual(papers.given, [thesis, doi]);
  assert.equal(cutCopiedPassages({ note: copied }, papers.corpus).cuts.length, 1);
});

test('novelty --update: a later check of the result here is given the supplied text again; its record names no file', async (t) => {
  const root = await folder(t);
  const [first, second, third, fourth] = ['one', 'two', 'three', 'four'].map((text, index) =>
    paper([`https://ok.example.org/${index}`], text)
  );
  await keepSuppliedTexts(root, [first!, second!]);
  await rememberPapers(root, resultRevisionId, [first!, second!]);
  assert.deepEqual(await rememberedPapers(root, resultRevisionId), [first, second]);
  assert.deepEqual(await rememberedPapers(root, fixtureId(99)), []);
  // A text that no longer matches its digest is not given.
  await fs.writeFile(path.join(root, 'papers', first!.textSha256 + '.txt'), 'altered');
  assert.deepEqual(await rememberedPapers(root, resultRevisionId), [second]);
  // One supplied now replaces the one remembered under its address, and the check's limits hold.
  const replaced = paper(first!.addresses.slice(), 'one, whole');
  assert.deepEqual(papersOfCheck([replaced], [first!, second!]), [replaced, second]);
  assert.deepEqual(papersOfCheck([third!, fourth!, replaced], [second!]), [third, fourth, replaced]);
  // One left out of a full check is said, and kept for a later one.
  assert.deepEqual(everyCopy([third!, fourth!, replaced], [first!, second!], [third!, fourth!, replaced]), [
    second,
    third,
    fourth,
    replaced,
  ]);
  // Four copies take turns: each check reads three, and each copy left out is read by the next.
  let kept = [first!, second!, third!, fourth!];
  const reads: SuppliedPaper[][] = [];
  for (let check = 0; check < 3; check++) {
    const given = papersOfCheck([], kept);
    reads.push(given);
    kept = everyCopy([], kept, given);
  }
  assert.deepEqual(reads, [
    [first, second, third],
    [fourth, first, second],
    [third, fourth, first],
  ]);
  const masks = masksOf(['Jo Example']);
  const linesFor = (now: SuppliedPaper[], before: SuppliedPaper[], using = masks) =>
    rememberedLines({ papers: now, found: [] }, keptCopies(before, using), null, using);
  assert.deepEqual(linesFor([third!, fourth!, replaced], [first!, second!]), [
    `One check reads at most 3 papers, under 6 addresses, so your copy of ${second!.addresses[0]} from before is not read this time.`,
    printedNamesLine(masks),
  ]);
  assert.deepEqual(linesFor([], [first!]), [
    `Your copy of ${first!.addresses[0]} from before will be read again (the whole paper). Its text goes only to the AI providers running the check.`,
    printedNamesLine(masks),
  ]);
  // A paper to look for keeps a place, unless the person's copy of it is here.
  assert.deepEqual(papersOfCheck([], [first!, second!, third!], '10.5555/new'), [first, second]);
  const held = { ...fourth!, addresses: ['https://doi.org/10.5555/new'] };
  assert.deepEqual(papersOfCheck([], [first!, second!, third!, held], '10.5555/new'), [held, first, second]);
  // Two files that begin alike: the record names one file for one text, so the one supplied now stands alone.
  const longer = { ...second!, addresses: [journal], pages: { total: 9, given: 1 }, cut: true };
  assert.deepEqual(papersOfCheck([second!], [longer]), [second]);
  assert.match(linesFor([second!], [longer])[0]!, /^One check takes only one of two files with the same text, so /);
  assert.deepEqual(everyCopy([second!], [longer], [second!]), [longer, second]);
  assert.deepEqual(papersOfCheck([{ ...second!, addresses: [doi] }], [second!]), [
    { ...second!, addresses: [doi, ...second!.addresses] },
  ]);
  assert.deepEqual(suppliedRows([{ ...second!, addresses: [thesis, doi] }]), [
    ...[thesis, doi].map((url) => ({
      kind: 'supplied',
      url,
      textSha256: second!.textSha256,
      pageRanges: [{ from: 1, to: 1 }],
      pages: 1,
      totalPages: 1,
      characters: 3,
    })),
  ]);
});

test('novelty --update: a check that missed a paper that matters names the command; one that did not does not', () => {
  const missed = stored(1, 1, { coverage: [gap(thesis)] });
  assert.equal(missesPaper(missed), true);
  assert.deepEqual(noveltyNext({ ...missed, providers: [] } as never, 'ch', 'CH-40', null, true, 'CH-40', true), {
    label: 'If you have a copy of a paper this check could not read in full',
    command: 'ch novelty CH-40 --update',
  });
  const row = {
    label: 'Your copy',
    value: 'If you have a paper this check could not read in full, run ch novelty CH-40 --update',
  };
  const rows = noveltyCard(missed, { time: null, report: null, supply: 'ch novelty CH-40 --update' }).rows;
  assert.ok(rows.some((entry) => JSON.stringify(entry) === JSON.stringify(row)));
  assert.doesNotMatch(JSON.stringify(noveltyCard(missed, { time: null, report: null })), /--update/);
});

test('novelty --hide: a copy kept from before is masked too, and stays so; one kept meanwhile is not lost', async (t) => {
  const root = await folder(t);
  const page = (at: number, more: string) => `[page ${at}]\n${words(at).trim()}\n${more}`;
  const old = paper([thesis], page(1, 'For Ann Sample') + '\n\n' + page(2, 'Jo Example, page 2'));
  const other = paper([journal], page(1, 'For nobody'));
  const long = paper(
    ['https://ok.example.org/long'],
    `[page 1]\nAnn Sample ${'x '.repeat(suppliedCharacterLimit / 2)}`.slice(0, suppliedCharacterLimit)
  );
  const masks = masksOf([], ['Sample', 'page 2', 'Nobody Here']);
  const kept = keptCopies([old, other], masksOf(['Jo Example'], ['Ann Sample']));
  const text = page(1, 'For [removed]') + '\n\n' + page(2, '[removed], page 2');
  assert.deepEqual(kept.papers, [{ ...old, text, textSha256: sha256(text) }, other]);
  assert.deepEqual(
    kept.copies.map(({ masked, found }) => [masked, found]),
    [
      [2, ['Ann Sample']],
      [0, []],
    ]
  );
  // The marks between the pages are not the paper's: a text to hide never changes one.
  assert.ok(keptCopies([old], masks).papers[0]!.text.includes('\n[page 2]\n'));
  const lines = rememberedLines({ papers: [], found: [] }, keptCopies([old, other, long], masks), null, masks);
  assert.deepEqual(lines.slice(2), [
    `Your copy of ${long.addresses[0]} from before is too long for one check with these texts masked, so it is not read this time. Supply it again with --update.`,
    'Masked in your copies from before: 3 places.',
    '“Nobody Here” is on none of the pages, so --hide masked nothing for it.',
    printedNamesLine(masks),
  ]);
  // Only what a copy given to the check held is counted, or found: not one that a file supplied now replaces, nor one
  // there is no room for. That a name of theirs may stay is said until a text they hide is found.
  const papersFrom = (at: number, more: string) => paper([`https://ok.example.org/${at}`], page(at, more));
  const hide = masksOf([], ['Ann Sample']);
  const linesOf = (now: SuppliedPaper[], before: SuppliedPaper[], found: string[] = []) =>
    rememberedLines({ papers: now, found }, keptCopies(before, hide), null, hide);
  const none = '“Ann Sample” is on none of the pages, so --hide masked nothing for it.';
  assert.deepEqual(linesOf([other, paper([thesis], page(1, 'For [removed]'))], [old], ['Ann Sample']), [
    printedNamesLine(hide),
  ]);
  assert.deepEqual(linesOf([paper([thesis], page(1, 'A clean copy'))], [old]), [
    none,
    printedNamesLine(hide),
    noOwnNameLine,
  ]);
  const four = [1, 2, 3, 4].map((at) => papersFrom(at, at === 4 ? 'For Ann Sample' : 'For nobody'));
  assert.deepEqual(linesOf([], four).slice(3), [
    `One check reads at most 3 papers, under 6 addresses, so your copy of ${four[3]!.addresses[0]} from before is not read this time.`,
    none,
    printedNamesLine(hide),
    noOwnNameLine,
  ]);
  assert.deepEqual(linesOf([], [four[3]!, ...four.slice(0, 3)]).slice(4), [
    'Masked in your copies from before: 1 place.',
    printedNamesLine(hide),
  ]);
  assert.deepEqual(rememberedLines({ papers: [], found: [] }, keptCopies([], masks), null, masks), [
    'This check is given no copy of yours, so --hide has nothing to mask.',
  ]);
  // The check was given the copy as it stood at the question. Another terminal kept two since: neither is lost, the
  // newer copy of the same paper stands in its place, and both are read first next time.
  await fs.chmod(root, 0o700);
  const newer = paper([thesis], page(1, 'A newer copy for Ann Sample'));
  const meanwhile = paper([doi], page(1, 'Another paper'));
  const hiding = masksOf([], ['Ann Sample']);
  const [given] = keptCopies([old], hiding).papers;
  const after = async (held: SuppliedPaper[], using = hiding) => {
    await keepSuppliedTexts(root, held);
    await rememberPapers(root, resultRevisionId, held);
    await rememberGiven(root, resultRevisionId, { now: [], given: [given!], masks: using });
    return rememberedPapers(root, resultRevisionId);
  };
  assert.deepEqual(await after([old]), [given]);
  assert.deepEqual(await after([newer, meanwhile]), [...keptCopies([newer], hiding).papers, meanwhile]);
  // One too long with its places masked is kept as it was.
  assert.deepEqual(await after([long, given!], masksOf([], ['Sample'])), [long, given]);
});

/** Runs `novelty … --update` against a service that answers from these checks, and keeps everything it was sent. */
async function command(
  root: string,
  cwd: string,
  answers: (string | null)[],
  {
    others = false,
    runNovelty = null as NoveltyTarget['runNovelty'],
    supported = true,
    yes = false,
    files = [] as PaperSupply['files'],
    reader = document([words(1), words(2)]),
    refusal = `No earlier check of this result lists ${thesis} as a paper it could not read.`,
    confirm = async () => {},
    ordinary = false,
    checkedMeanwhile = false,
    hide = [] as string[],
    names = ['Jo Example'],
    title = 'A Thesis on Trees',
  } = {}
) {
  const { ui, shown, left } = terminal(answers);
  const check = stored(1, 1, { coverage: [gap(thesis)], sources: [source(thesis, 'blocked', title)] });
  const context = noveltyContextSchema.parse({
    attempt: {
      attemptId,
      completedAt: fixtureTime,
      problem,
      result: 'standard_met',
      eligibleResultId: resultRevisionId,
      solves: [
        {
          resultRevisionId,
          provider: 'openai',
          model: 'gpt-6-luna',
          outcome: 'standard_met',
          review: 'supports',
          targetMatch: 'exact',
        },
      ],
    },
    claim,
    priorLean: [],
    priorLeanLinks: [],
  });
  const artifacts = new Map(
    [context, check].map((value, index) => [fixtureId(90 + index), Buffer.from(JSON.stringify(value))])
  );
  const ref = (id: string) => ({ id, sha256: sha256(artifacts.get(id)!), byteLength: artifacts.get(id)!.byteLength });
  const calls: { operation: string; body: unknown }[] = [];
  const target = {
    attemptId,
    resultRevisionId,
    runNumber: 7,
    targetNo: 40,
    outcome: 'standard_met',
    solver: { label: 'A solver', handle: 'solver' },
    own: false,
    newest: null,
    runNovelty,
    available: true,
    refusal: null,
  } as unknown as NoveltyTarget;
  const entry = {
    ...context.attempt,
    version: 1,
    participantId: fixtureId(70),
    resultsPath: null,
    noveltyCheck: [],
    verified: null,
  } as unknown as NoveltyIndexEntry;
  const code = await runNoveltyCommand(
    { selector: others ? '7' : 'CH-40', yes, hide, ...(!ordinary && { update: files }) },
    {
      commandName: 'ch',
      signal,
      root,
      receipt: 'receipt',
      localPaths: async () => new Map(),
      routes: [{ provider: 'openai', mode: 'subscription' }],
      ui: {
        ...ui,
        confirm: async (message: string) => {
          shown.push('? ' + message);
          await confirm();
          return true;
        },
        path: async () => {},
      },
      ...(checkedMeanwhile && { automaticResult: resultRevisionId }),
      index: {
        readNumbered: async () => (others ? [] : [entry]),
        upsert: async () => ({ ...entry, noveltyCheck: [check] }),
      },
      others: {
        find: async () => ({ target, you: { label: 'Me', handle: 'me' } }),
        list: async () => ({ targetNo: 40, results: [], more: false, you: { label: 'Me', handle: 'me' } }),
      },
      lookupRetryMs: null,
      lookupReader: async () => {
        throw new LookupUnavailable('timeout');
      },
      papers: {
        extractor: { name: 'fake', missing: async () => null, version: async () => '1', extract: async () => '' },
      },
      ...(supported && { supply: { cwd, windowsPath: null, reader, names: async () => names } }),
      executor: () => assert.fail('no provider runs'),
      service: {
        getContent: async ({
          params,
          query,
        }: {
          params: { artifactId?: string; id?: string };
          query: { offset: string; bytes: string };
        }) =>
          artifacts
            .get(params.artifactId ?? params.id ?? [...artifacts.keys()][0]!)!
            .subarray(Number(query.offset), Number(query.offset) + Number(query.bytes)),
        call: async (operation: string, params: unknown, body: unknown) => {
          calls.push({ operation, body: { params, body } });
          if (operation === 'readNoveltyContext') return { context: ref(fixtureId(90)) };
          if (operation === 'listAttemptNoveltyChecks')
            return { checks: [{ id: check.id, verdict: check.verdict, checkedAt: check.checkedAt }], next: null };
          if (operation === 'readNoveltyCheck') return { check: ref(fixtureId(91)) };
          if (operation === 'listNoveltyLanes')
            return {
              lanes: [{ profile: { model: { provider: 'openai', mode: 'subscription', modelId: 'gpt-6-luna' } } }],
            };
          // The service refuses every start here: what it was sent is what these tests are about.
          if (operation === 'startNoveltyCheck')
            throw new LaunchServiceError('BAD_REQUEST', null, operation, null, undefined, null, refusal);
          return assert.fail(operation + ' was called');
        },
      },
    } as unknown as Parameters<typeof runNoveltyCommand>[1]
  );
  return { code, shown, left, calls, check };
}
/** Every file below a folder, with what it holds. */
async function contents(root: string): Promise<{ name: string; text: string }[]> {
  const entries = await fs.readdir(root, { recursive: true, withFileTypes: true });
  return Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const file = path.join(entry.parentPath, entry.name);
        return { name: path.relative(root, file), text: await fs.readFile(file, 'utf8') };
      })
  );
}

test('novelty --update: neither the file, its path nor its name leaves, and none is kept', async (t) => {
  const own = 'Jo-Private-Example-copy-4711.pdf';
  const folderName = 'Papers-of-Jo';
  const home = await folder(t);
  await fs.mkdir(path.join(home, folderName));
  const bytes = Buffer.from('%PDF-1.4 the very bytes of my copy');
  await fs.writeFile(path.join(home, folderName, own), bytes);
  const root = await folder(t);
  const { shown, calls, left } = await command(root, home, ['paper:' + thesis, `"${folderName}/${own}"`, 'yes']);
  assert.equal(left.length, 0);
  // The person is told what leaves before the question that starts the check.
  const privacy = shown.indexOf(suppliedPrivacyLines[0]);
  assert.deepEqual(shown.slice(privacy, privacy + suppliedPrivacyLines.length), [...suppliedPrivacyLines]);
  // What the approved Privacy text says of a supplied paper, all of it.
  for (const said of [
    /only to the AI providers running the check/,
    /never receives your file, its name or its full text/,
    /title and address, its page count, which pages were read and how much text, a fingerprint/,
    /note on whether it is the right paper/,
    /report is public too, and may quote a sentence or two/,
    /kept on this computer, and later checks of this result here will use it again/,
  ])
    assert.match(suppliedPrivacyLines.join(' '), said);
  const question = shown.findIndex((line) => line.startsWith('? Check CH-40 for earlier work with OpenAI'));
  assert.ok(privacy > 0 && privacy < question);
  const warning = shown.indexOf(
    'Names printed on the pages, such as a download stamp, may go to the AI providers with the text. ch removes the email addresses it recognizes and your own name ("Jo Example"). For any other name, add --hide "NAME".'
  );
  assert.ok(warning > privacy && warning < question);
  // The start records the paper by its address, its pages and its text's digest, and nothing else of it.
  const start = calls.find(({ operation }) => operation === 'startNoveltyCheck')!.body as {
    body: { lookupInput: { papers: unknown[] } };
  };
  assert.deepEqual(start.body.lookupInput.papers, [
    {
      kind: 'supplied',
      url: thesis,
      textSha256: sha256(`[page 1]\n${words(1).trim()}\n\n[page 2]\n${words(2).trim()}`),
      pageRanges: [{ from: 1, to: 2 }],
      pages: 2,
      totalPages: 2,
      characters: `[page 1]\n${words(1).trim()}\n\n[page 2]\n${words(2).trim()}`.length,
    },
  ]);
  const sent = JSON.stringify(calls);
  const kept = await contents(root);
  const given = `[page 1]\n${words(1).trim()}\n\n[page 2]\n${words(2).trim()}`;
  const record = JSON.stringify(
    suppliedRows([{ ...paper([thesis], given), ranges: [{ from: 1, to: 2 }], pages: { total: 2, given: 2 } }])
  );
  for (const secret of [own, 'Jo-Private', folderName, home, path.basename(home), sha256(bytes), 'very bytes']) {
    assert.equal(sent.includes(secret), false, 'sent: ' + secret);
    assert.equal(record.includes(secret), false, 'recorded: ' + secret);
    for (const { name, text } of kept)
      assert.equal((name + text).includes(secret), false, `kept in ${name}: ${secret}`);
  }
  // Nor does the service get the text: the record holds its digest alone.
  assert.equal(sent.includes('synthetic note'), false);
  assert.equal(record.includes('synthetic note'), false);
  assert.ok(record.includes(sha256(given)));
  // A check the service refused is not remembered: a later one is not given the copy.
  assert.deepEqual(await rememberedPapers(root, resultRevisionId), []);
});

test('novelty --update: the service’s refusal of a paper is shown in its words, with the command that looks for it first', async (t) => {
  const cwd = await folder(t, 'a.pdf');
  const files = [{ paper: thesis, file: 'a.pdf' }];
  const { code, shown } = await command(await folder(t), cwd, [], { yes: true, files });
  assert.equal(code, 2);
  assert.deepEqual(shown.slice(-2), [
    `No earlier check of this result lists ${thesis} as a paper it could not read.`,
    'To have a check look for a paper first, run ch novelty CH-40 --doi <DOI>',
  ]);
  // Another refusal is not about the paper, and fails as any other start does.
  await assert.rejects(
    command(await folder(t), cwd, [], { yes: true, files, refusal: 'The request is not valid.' }),
    (error) => error instanceof LaunchServiceError && error.code === 'BAD_REQUEST'
  );
});

test('novelty --update: a pending check that another command finishes meanwhile starts none without the copy', async (t) => {
  const cwd = await folder(t, 'a.pdf');
  const root = await folder(t);
  await fs.chmod(root, 0o700);
  const pending = path.join(root, 'pending');
  await fs.mkdir(pending, { mode: 0o700 });
  await fs.writeFile(path.join(pending, attemptId + '.json'), '{}', { mode: 0o600 });
  const { code, shown, calls } = await command(root, cwd, [], {
    files: [{ paper: thesis, file: 'a.pdf' }],
    confirm: () => fs.rm(path.join(pending, attemptId + '.json')),
  });
  assert.equal(code, 3);
  assert.equal(
    shown.at(-1),
    'The check that was pending has finished meanwhile. Nothing was started. Run the command again to add your copy.'
  );
  assert.ok(!calls.some(({ operation }) => operation === 'startNoveltyCheck'));
});

test('novelty --update: a check without --update is given the copies named before its question, and no other', async (t) => {
  const mine = paper([thesis], 'my copy');
  const newer = paper([thesis], 'a copy that another terminal keeps while this one asks');
  const run = async (options: object, waiting = false, meanwhile = false) => {
    const root = await folder(t);
    await fs.chmod(root, 0o700);
    await keepSuppliedTexts(root, [mine]);
    await rememberPapers(root, resultRevisionId, [mine]);
    const pending = path.join(root, 'pending', attemptId + '.json');
    if (waiting) {
      await fs.mkdir(path.dirname(pending), { mode: 0o700 });
      await fs.writeFile(pending, '{}', { mode: 0o600 });
    }
    const { shown, calls, code } = await command(root, root, [], {
      ordinary: true,
      confirm: async () => {
        await fs.rm(pending, { force: true });
        if (!meanwhile) return;
        await keepSuppliedTexts(root, [newer]);
        await rememberPapers(root, resultRevisionId, [newer]);
      },
      ...options,
    });
    const start = calls.find(({ operation }) => operation === 'startNoveltyCheck');
    if (waiting) return { said: code, question: shown.length, start, last: shown.at(-1) };
    assert.ok(JSON.stringify(start!.body).includes(mine.textSha256));
    assert.ok(!JSON.stringify(start!.body).includes(newer.textSha256));
    const said = shown.flatMap((line, at) =>
      line.startsWith(`Your copy of ${thesis} from before will be`) ? [at] : []
    );
    assert.equal(said.length, 1, shown.join('\n'));
    assert.equal(shown[said[0]! + 1], printedNamesLine({ names: ['Jo Example'] }));
    return { said: said[0]!, question: shown.findIndex((line) => line.startsWith('? Check CH-40')), start };
  };
  const asked = await run({});
  assert.ok(asked.said < asked.question);
  assert.equal((await run({ yes: true })).question, -1);
  assert.ok((await run({}, false, true)).start);
  // What the person hides now is masked in the copy kept from before, `--update` or not.
  const root = await folder(t);
  await fs.chmod(root, 0o700);
  const named = paper([thesis], '[page 1]\nLicensed to Ann Sample, Jo Example and jo@example.edu for reading');
  await keepSuppliedTexts(root, [named]);
  await rememberPapers(root, resultRevisionId, [named]);
  const hiding = await command(root, root, [], { ordinary: true, yes: true, hide: ['ann sample'] });
  const { body: sent } = hiding.calls.find(({ operation }) => operation === 'startNoveltyCheck')!;
  const given = '[page 1]\nLicensed to [removed], [removed] and [removed] for reading';
  assert.deepEqual(
    (sent as { body: { lookupInput: { papers: unknown[] } } }).body.lookupInput.papers,
    suppliedRows([paper([thesis], given)])
  );
  assert.ok(hiding.shown.includes('Masked in your copies from before: 3 places.'));
  assert.ok((await contents(root)).some(({ text }) => text === given));
  // A check was pending at the question, so no copy was named, and another command finished it since: none starts.
  const later = await run({}, true);
  assert.equal(later.start, undefined);
  assert.equal(later.said, 3);
  assert.equal(
    later.last,
    'The check that was pending has finished meanwhile. Nothing was started. Run the command again to check with the copies kept on this computer.'
  );
});

test('novelty --update: what was taken out of a file is counted for the person, and never leaves', async (t) => {
  const cwd = await folder(t, 'a.pdf');
  const files = [{ paper: thesis, file: 'a.pdf' }];
  // Pages whose own text differs in more than its numbers: an equal line on most pages is taken for a running head.
  const kinds = ['graphs', 'trees', 'cycles', 'forests'];
  const page = (at: number, ...more: string[]) =>
    [`Labels of ${kinds[at - 1]} are studied in this synthetic note. `.repeat(9), ...more].join('\n');
  const stamp = 'Licensed to Jo Example <jo@example.edu> by Example University for Ann Sample';
  const reader = document(
    [1, 2, 3, 4].map((at) => page(at, ...(at === 2 ? [stamp] : []), 'Example Press, all rights'))
  );
  const titled = document(
    [1, 2, 3, 4].map((at) =>
      [
        ...(at === 1 ? ['Labels of Small Graphs'] : []),
        page(at, ...(at === 2 ? [stamp] : []), 'Example Press, all rights'),
      ].join('\n')
    )
  );
  const run = async ({ answers = [], ...options }: { answers?: string[] } & Record<string, unknown>) => {
    const root = await folder(t);
    const { shown, calls } = await command(root, cwd, answers, { files, yes: true, reader, ...options });
    const texts = (await contents(root)).map(({ text }) => text).join('\n');
    const said = (line: string) => shown.filter((entry) => entry === line).length;
    return { shown, sent: JSON.stringify(calls), texts, said };
  };
  const plain = await run({});
  // Without a title to know the paper by, the first page keeps its line.
  assert.equal(plain.said('Masked in the text: 2 places. Deleted because they stand on most pages: 3 lines.'), 1);
  assert.equal(plain.said(printedNamesLine({ names: ['Jo Example'] })), 1);
  assert.equal(plain.said(noOwnNameLine), 0);
  assert.ok(plain.texts.includes('Licensed to [removed] <[removed]> by Example University for Ann Sample'));
  const hidden = await run({ hide: ['ann sample', 'Example University', 'Nobody Here'], names: [] });
  assert.equal(hidden.said('Masked in the text: 3 places. Deleted because they stand on most pages: 3 lines.'), 1);
  assert.ok(hidden.texts.includes('Licensed to Jo Example <[removed]> by [removed] for [removed]'));
  assert.equal(hidden.said('“Nobody Here” is on none of the pages, so --hide masked nothing for it.'), 1);
  assert.deepEqual(hidden.shown.filter((line) => line.includes('on none of the pages')).length, 1);
  // This computer has no name of theirs, or one with more beside it: the command says so before its question, and nothing
  // was sent yet. It never says that it removes a name, and no more once a text they hide was found.
  const nameless =
    'Names printed on the pages, such as a download stamp, may go to the AI providers with the text. ch removes the email addresses it recognizes. For any other name, add --hide "NAME".';
  assert.equal(hidden.said(nameless), 1);
  assert.equal(hidden.said(noOwnNameLine), 0);
  for (const names of [[], ['Jo Example (ACME)']]) {
    const { shown: lines, sent } = await run({ names, yes: false, files, answers: ['yes'], hide: ['Nobody Here'] });
    const at = lines.indexOf(nameless);
    assert.equal(
      lines[at + 1],
      'ch couldn’t use the name on this computer’s account, so your own name may stay in the text. Add --hide "YOUR NAME" to remove it.'
    );
    assert.ok(at > 0 && at + 1 < lines.findIndex((line) => line.startsWith('? Check CH-40')));
    assert.ok(!lines.some((line) => line.includes('ACME')) && !sent.includes('ACME'));
  }
  // The name looked for is shown to the person as this computer has it, and stands in nothing sent or kept.
  const titledName = await run({ names: ['Dr Jo Synthetic', 'Jo Q. Synthetic'] });
  assert.equal(
    titledName.shown.filter((line) => line.includes('your own name ("Dr Jo Synthetic", "Jo Q. Synthetic").')).length,
    1
  );
  assert.doesNotMatch(titledName.sent + titledName.texts, /Dr Jo Synthetic|Q\. Synthetic/);
  // A file supplied again with a name hidden takes the place of the copy from before, which is not counted.
  const twice = await folder(t);
  assert.ok((await command(twice, cwd, [], { files, yes: true, reader, names: [] })).calls.length);
  const again = await command(twice, cwd, [], { files, yes: true, reader, names: [], hide: ['Ann Sample'] });
  assert.ok(again.shown.includes('Masked in the text: 2 places. Deleted because they stand on most pages: 3 lines.'));
  assert.ok(!again.shown.some((line) => line.startsWith('Masked in your copies from before')), again.shown.join('\n'));
  // The title that a check gives the paper is known where its pages print it: then every such line goes.
  assert.equal(
    (await run({ title: 'Labels of Small Graphs', reader: titled })).said(
      'Masked in the text: 2 places. Deleted because they stand on most pages: 4 lines.'
    ),
    1
  );
  for (const { sent, texts } of [plain, hidden]) {
    assert.doesNotMatch(sent, /Ann Sample|Jo Example|jo@example|Example University/i);
    assert.doesNotMatch(texts, /jo@example/i);
  }
  const { ui, shown } = terminal([]);
  await papersToSupply(supply(cwd, ui, { files, yes: true, reader: document([page(1), page(2)]) }));
  assert.ok(shown.includes('Masked in the text: 0 places. Deleted because they stand on most pages: 0 lines.'));
});

test('novelty --update: another participant’s result says first what an empty check changes; an older service starts nothing', async (t) => {
  const cwd = await folder(t, 'a.pdf');
  const files = [{ paper: thesis, file: 'a.pdf' }];
  const others = await command(await folder(t), cwd, [], { others: true, yes: true, files });
  const notice = others.shown.indexOf(othersUpdateLine);
  assert.ok(notice > 0 && notice < others.shown.indexOf(`Paper: ${thesis}`), others.shown.join('\n'));
  assert.match(others.shown[0]!, /^Run 7 · CH-40/);
  // While the solver has no usable check, anyone's counts in full, so nothing is said of whose does.
  const by = { label: 'Another', handle: 'another', mine: false };
  for (const [runNovelty, said] of [
    [{ status: 'not_checked', corrected: false, by: null }, false],
    [{ status: 'no_prior_found', corrected: false, by }, false],
    [{ status: 'incomplete', corrected: false, by }, false],
    [{ status: 'incomplete', corrected: false, by: null }, true],
    [null, true],
    [{ status: 'no_prior_found', corrected: false, by: null }, true],
    [{ status: 'earlier_proof_found', corrected: false, by }, true],
    [{ status: 'no_prior_found', corrected: true, by: null }, true],
  ] as const) {
    const { shown } = await command(await folder(t), cwd, [], { others: true, runNovelty, yes: true, files });
    assert.equal(shown.includes(othersUpdateLine), said, JSON.stringify(runNovelty));
    assert.ok(shown.includes(`Paper: ${thesis}`));
  }
  const older = await command(await folder(t), cwd, [], { supported: false, yes: true, files });
  assert.deepEqual([older.code, older.shown, older.calls], [3, [updateUnavailableLine('ch')], []]);
  assert.equal(supportsSuppliedPapers('go-v2.79'), false);
  assert.equal(supportsSuppliedPapers(null), false);
});

test('a rejected copy blocks the next check until the index update succeeds', async (t) => {
  const root = await folder(t);
  const mine = paper([thesis], 'the wrong paper');
  await keepSuppliedTexts(root, [mine]);
  await rememberPapers(root, resultRevisionId, [mine]);
  const record = judged(2, suppliedRows([mine]), { openai: { match: 'other_paper' } });
  const data = Buffer.from(JSON.stringify(record));
  const pending: PendingNovelty = {
    id: record.id,
    attemptId,
    resultRevisionId,
    inputSha256: sha256(canonicalTransportJson(record.input)),
    target: record.input.problem.target,
    lanes: record.providers.map(({ delivery, ...lane }) => lane),
    finishKey: fixtureId(53),
    cancelKey: null,
    deliveries: [],
    executions: [{ id: fixtureId(54), provider: 'openai' }],
  };
  const service = {
    call: async (op: string) => {
      assert.equal(op, 'readNoveltyCheck');
      return { check: { id: fixtureId(55), sha256: sha256(data), byteLength: data.length } };
    },
    getContent: async () => data,
  };
  const options = { root, service: service as never, receipt: 'r'.repeat(43) };
  await lockPendingNovelty(options, attemptId, async (journal) => {
    await journal.keep(pending);
    const directory = path.join(root, 'supplied');
    // Root can write a read-only directory. An invalid directory mode fails the private read there.
    await fs.chmod(directory, process.getuid?.() === 0 ? 0o755 : 0o500);
    try {
      await assert.rejects(journal.settle(pending, signal, true));
      assert.deepEqual(await pendingNoveltyAttempts(root), [attemptId]);
    } finally {
      await fs.chmod(directory, 0o700);
    }
    assert.deepEqual(await rememberedPapers(root, resultRevisionId), [mine]);
    assert.equal((await journal.settle(pending, signal, true)).state, 'stored');
  });
  assert.deepEqual(await pendingNoveltyAttempts(root), []);
  assert.deepEqual(await rememberedPapers(root, resultRevisionId), []);
});

test('automatic novelty rechecks the recorded result under the lock', async (t) => {
  const root = await folder(t);
  const result = await command(root, root, [], { ordinary: true, yes: true, checkedMeanwhile: true });
  assert.equal(result.code, 0);
  assert.match(result.shown.join(' '), /Skipping the novelty check/);
  assert.ok(!result.calls.some((c) => c.operation === 'startNoveltyCheck'));
});

test('a damaged supplied-paper index is set aside when settling a rejected copy', async (t) => {
  const root = await folder(t);
  const mine = paper([thesis], 'wrong paper');
  const record = judged(2, suppliedRows([mine]), { openai: { match: 'other_paper' } });
  const directory = path.join(root, 'supplied');
  const file = path.join(directory, resultRevisionId + '.json');
  for (const bad of [Buffer.from('{'), Buffer.from('{"papers":1}'), Buffer.from([255])]) {
    await rememberPapers(root, resultRevisionId, [mine]);
    await fs.writeFile(file, bad);
    await forgetWrongCopies(root, record);
    assert.deepEqual(await rememberedPapers(root, resultRevisionId), []);
    const [backup] = await fs.readdir(directory);
    assert.ok(backup?.startsWith(resultRevisionId + '.json.invalid-'));
    assert.deepEqual(await fs.readFile(path.join(directory, backup!)), bad);
    await fs.unlink(path.join(directory, backup!));
  }
  await rememberPapers(root, resultRevisionId, [mine]);
  await fs.chmod(file, 0o644);
  await assert.rejects(rememberedPapers(root, resultRevisionId));
  await assert.rejects(forgetWrongCopies(root, record));
  assert.deepEqual(await fs.readdir(directory), [resultRevisionId + '.json']);
});
