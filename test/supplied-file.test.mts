import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os, { homedir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { PdfDocumentError, pdfDocument } from '../src/launch/publish/paper-pdf.ts';
import {
  readSuppliedDocument,
  readSuppliedPdf,
  sandboxDocument,
  suppliedPdfBytes,
  SuppliedFileError,
  wslPath,
} from '../src/launch/supplied-file.ts';
import { masksOf } from '../src/launch/supplied-masks.ts';
import { syntheticPdf } from './helpers/synthetic-pdf.mts';

const signal = new AbortController().signal;
const refused = (pattern: RegExp) => (error: unknown) =>
  error instanceof SuppliedFileError && pattern.test(error.message);
const line = (page: number) =>
  `Page ${page} states that every synthetic group of order twelve has the property in this note.`;

test('novelty --update: a path is read as typed, quoted, escaped, from home, or as Windows names it under WSL', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'supplied-file-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pdf = syntheticPdf([line(1)]);
  const name = "My thesis (it's final).pdf";
  await fs.writeFile(path.join(root, name), pdf);
  const place = { cwd: root, windowsPath: null };
  const absolute = path.join(root, name);
  for (const typed of [
    absolute,
    name,
    './' + name,
    `"${absolute}"`,
    ` ${absolute.replace(/[ ()']/gu, (character) => '\\' + character)} `,
    path.relative(root, absolute),
  ])
    assert.ok((await readSuppliedPdf(typed, place)).equals(pdf), typed);
  // A name that holds a backslash is found as written.
  await fs.writeFile(path.join(root, 'a\\b.pdf'), pdf);
  assert.ok((await readSuppliedPdf('a\\b.pdf', place)).equals(pdf));
  // `~` is the home directory: the path is looked for there.
  await assert.rejects(
    readSuppliedPdf('~/no-such-folder-' + path.basename(root) + '/x.pdf', { cwd: null, windowsPath: null }),
    refused(/^No file was found at ~\/no-such-folder/)
  );
  assert.ok(homedir());

  const asked: string[] = [];
  const wsl = {
    cwd: root,
    windowsPath: async (value: string) => {
      asked.push(value);
      return value.startsWith('C:') ? absolute : null;
    },
  };
  for (const typed of ['C:\\Users\\Jo\\My thesis.pdf', '"C:\\Users\\Jo\\My thesis.pdf"', 'C:/Users/Jo/My thesis.pdf'])
    assert.ok((await readSuppliedPdf(typed, wsl)).equals(pdf), typed);
  // The terminal's quotes are gone and no backslash was taken for an escape.
  assert.deepEqual(asked.slice(0, 2), Array(2).fill('C:\\Users\\Jo\\My thesis.pdf'));
  await assert.rejects(readSuppliedPdf('\\\\server\\share\\x.pdf', wsl), refused(/^No file was found/));
  await assert.rejects(readSuppliedPdf('D:\\x.pdf', place), refused(/That is a Windows path/));
  // Without WSL's translator, a drive is where WSL mounts it by default.
  const search = process.env.PATH;
  process.env.PATH = root;
  try {
    assert.equal(await wslPath('D:\\Papers\\x y.pdf'), '/mnt/d/Papers/x y.pdf');
    assert.equal(await wslPath('\\\\server\\share\\x.pdf'), null);
  } finally {
    process.env.PATH = search;
  }
});

test('novelty --update: a file that is no readable PDF says why, and a folder that is gone asks for a full path', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'supplied-file-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const place = { cwd: root, windowsPath: null };
  await fs.writeFile(path.join(root, 'notes.pdf'), 'plain notes');
  await fs.writeFile(path.join(root, 'empty.pdf'), '');
  const large = await fs.open(path.join(root, 'large.pdf'), 'w');
  await large.truncate(suppliedPdfBytes + 1);
  await large.close();
  await assert.rejects(readSuppliedPdf('gone.pdf', place), refused(/^No file was found at gone\.pdf\.$/));
  await assert.rejects(readSuppliedPdf(root, place), refused(/is a folder/));
  await assert.rejects(readSuppliedPdf('notes.pdf', place), refused(/is not a PDF\. Only a PDF can be supplied/));
  await assert.rejects(readSuppliedPdf('empty.pdf', place), refused(/is not a PDF/));
  await assert.rejects(readSuppliedPdf('large.pdf', place), refused(/larger than 100 MB/));
  await assert.rejects(
    readSuppliedPdf('x.pdf', { ...place, cwd: null }),
    refused(/current directory no longer exists/)
  );
  await assert.rejects(readSuppliedPdf('/dev/null', place), refused(/not a regular file/));
});

test('novelty --update: a scan is refused, one with a library’s cover page too, and a file that takes too long; a stamp is gone from what is read', async () => {
  const reader = (pages: string[], title: string | null = null) => ({
    missing: async () => null,
    read: async () => ({ pages, title }),
  });
  const read = (pages: string[]) => readSuppliedDocument(Buffer.from('%PDF-'), reader(pages), signal);
  await assert.rejects(read(['', '', '']), refused(/^This PDF holds no text: it looks like a scan/));
  await assert.rejects(read(['ii', '7', '']), refused(/holds no text/));
  await assert.rejects(read([line(1), '', '', '']), refused(/^Only 1 of this PDF’s 4 pages hold text/));
  // A stamp on each image is not text of the paper.
  await assert.rejects(
    read(Array.from({ length: 5 }, () => 'Downloaded by Example University Library on 3 July 2026 at noon')),
    refused(/^Only 1 of this PDF’s 5 pages hold text/)
  );
  const stamped = [1, 2, 3].map((page) => line(page) + '\nDownloaded by Jo Example at Example University');
  stamped[0] = 'A Synthetic Note\n' + stamped[0]!;
  const cleaned = await readSuppliedDocument(Buffer.from('%PDF-'), reader(stamped, 'A synthetic note'), signal, {
    masks: masksOf(['Jo Example'], ['this note', 'Nobody Here']),
  });
  assert.deepEqual(cleaned, {
    pages: [1, 2, 3].map(
      (page) => (page === 1 ? 'A Synthetic Note\n' : '') + line(page).replace('this note', '[removed]')
    ),
    title: 'A synthetic note',
    masked: 6,
    deleted: 3,
    found: ['this note'],
    tooLong: [],
  });
  // The checks' own title for the paper serves where the file states none.
  const known = async (titles: string[]) =>
    (await readSuppliedDocument(Buffer.from('%PDF-'), reader(stamped), signal, { titles })).deleted;
  assert.deepEqual([await known(['A Synthetic Note']), await known([])], [3, 2]);
  // A page too long to search is passed on empty, and is no scan's.
  const endless = 'Licensed to Jo Example <jo@example.edu>\n' + '\n'.repeat(500_001);
  const long = await readSuppliedDocument(Buffer.from('%PDF-'), reader([endless, line(2)]), signal);
  assert.deepEqual([long.pages, long.tooLong], [['', line(2)], [1]]);
  assert.deepEqual((await read([endless])).tooLong, [1]);
  for (const [error, said] of [
    [new PdfDocumentError('too_long'), /holds more text than ColdHarvest can read at once/],
    [
      new PdfDocumentError('too_slow'),
      /^Reading this PDF took longer than 60 seconds, so it was stopped\. Save the pages/,
    ],
    [new PdfDocumentError('unreadable'), /could not be opened\. It may be damaged or protected/],
  ] as const)
    await assert.rejects(
      readSuppliedDocument(
        Buffer.from('%PDF-'),
        { missing: async () => null, read: async () => Promise.reject(error) },
        signal
      ),
      refused(said)
    );
  // A reader that goes on is stopped, and so is the search of its pages; a person's Ctrl+C ends either at once.
  const waits = (page: string[] | null) => ({
    missing: async () => null,
    read: (_: Buffer, stop: AbortSignal) =>
      page
        ? Promise.resolve({ pages: page, title: null })
        : new Promise<never>((_resolve, reject) => stop.addEventListener('abort', () => reject(stop.reason))),
  });
  const many = Array.from({ length: 4000 }, (_, page) => line(page).repeat(60));
  for (const pages of [null, many])
    await assert.rejects(
      readSuppliedDocument(Buffer.from('%PDF-'), waits(pages), signal, { seconds: 0.05 }),
      refused(/^Reading this PDF took longer than 0\.05 seconds/)
    );
  for (const pages of [null, many]) {
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error('stopped by the person')), 20);
    await assert.rejects(
      readSuppliedDocument(Buffer.from('%PDF-'), waits(pages), stop.signal),
      /stopped by the person/
    );
  }
});

const readerMissing = await sandboxDocument.missing(signal);
test('novelty --update: the sandboxed reader gives every page by its number, blank ones too, and the title the file states', {
  skip: process.platform === 'darwin' && process.arch === 'arm64' ? false : (readerMissing ?? false),
}, async () => {
  const titled = syntheticPdf([line(1), '', line(3), '']);
  const { pages, title } = await pdfDocument(titled, signal);
  assert.equal(pages.length, 4);
  assert.deepEqual(
    pages.map((page) => page.trim()),
    [line(1), '', line(3), '']
  );
  assert.equal(title, null);
  const info = Buffer.from(
    titled.toString('latin1').replace('/Root 1 0 R >>', '/Root 1 0 R /Info << /Title (A synthetic note) >> >>'),
    'latin1'
  );
  assert.equal((await pdfDocument(info, signal)).title, 'A synthetic note');
  await assert.rejects(
    pdfDocument(Buffer.from('%PDF-1.4\nnot really'), signal),
    (error: unknown) => error instanceof PdfDocumentError && error.reason === 'unreadable'
  );
});

test('the confined reader can stream binary input and split UTF-8 output without a capture file', async (t) => {
  const { NativeProcess } = await import('../src/providers/process.ts');
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'paper-stream-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const reader = new NativeProcess({
    binary: process.execPath,
    args: [
      '-e',
      `const data = require('node:fs').readFileSync(0);
      if (data.toString('hex') !== '00ff') process.exit(1);
      const text=Buffer.from('紙');
      process.stdout.write(text.subarray(0,1));
      setTimeout(()=>process.stdout.write(text.subarray(1)),30);`,
    ],
    cwd,
    strictUtf8: true,
    env: {},
    signal: t.signal,
    timeoutMs: 5000,
  });
  reader.end(Buffer.from([0, 255]));
  await reader.done;
  assert.equal(reader.exitCode, 0);
  assert.equal(reader.stdout, '紙');
  assert.deepEqual(await fs.readdir(cwd), []);
});
