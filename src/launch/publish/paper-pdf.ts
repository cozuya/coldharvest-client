import { macVerificationProfile } from '../verification-macos.ts';
import { withMacProbeJob } from '../../providers/codex-sandbox.ts';
import { NativeProcess } from '../../providers/process.ts';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

export type PaperPdfReader = (
  bytes: Buffer,
  signal: AbortSignal,
  includeEntries?: boolean
) => Promise<{ text: string; authors: string[]; contacts?: string; entries?: string }>;

const execute = promisify(execFile);

/** Extract the first-page byline and a bounded correspondence sample in a network-free sandbox. */
export const readPaperPdf: PaperPdfReader = async (bytes, signal, includeEntries) => {
  const byline = await extractPaper(bytes, signal, 'byline');
  if (!includeEntries) return byline;
  try {
    return { ...byline, entries: await citedPaperText(bytes, signal) };
  } catch {
    signal.throwIfAborted();
    return byline;
  }
};

/** Bounded text from the paper itself for independent review of a cited theorem. */
export async function citedPaperText(bytes: Buffer, signal: AbortSignal) {
  return (await extractPaper(bytes, signal, 'citation')).text;
}

/** A document whose text could not be read whole: too much of it, too slow to read, or none that opens. */
export class PdfDocumentError extends Error {
  readonly reason: 'too_long' | 'too_slow' | 'unreadable';
  constructor(reason: PdfDocumentError['reason']) {
    super(
      {
        too_long: 'The PDF holds too much text to read whole.',
        too_slow: 'The PDF took too long to read.',
        unreadable: 'The PDF could not be read.',
      }[reason]
    );
    this.reason = reason;
  }
}
/** A document's text, whole: about ten thousand dense pages. */
const documentBytes = 32 * 1024 ** 2;
const documentTimeout = 60_000;

/**
 * Every page of a PDF, and the title its file states, read in the same network-free sandbox. Whole or not at all: a
 * caller names pages by their number, so none may be missing.
 */
export async function pdfDocument(
  bytes: Buffer,
  signal: AbortSignal
): Promise<{ pages: string[]; title: string | null }> {
  const { text, title, count } = await extractPaper(bytes, signal, 'document');
  const pages = text.split('\f');
  if (pages.at(-1)?.trim() === '') pages.pop();
  if (!count || pages.length !== count) throw new PdfDocumentError('unreadable');
  return { pages, title: title?.trim() || null };
}

// PDFKit ships with macOS. Read a bounded window of pages without loading the
// whole document's text, in the same network-free job used for verification.
const macPdfScript = `ObjC.import('PDFKit');
function run(args) {
  var doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(args[0]));
  var count = Number(doc.pageCount);
  if (!count) throw Error('No readable PDF pages');
  function sample(page, limit, includeFooter) {
    if (limit <= 0) return '';
    if (page.length <= limit) return page;
    var headSize = includeFooter ? Math.floor(limit / 2) : limit;
    var head = page.slice(0, headSize);
    head = head.slice(0, head.lastIndexOf('\\n') + 1);
    if (!includeFooter) return head;
    var tailSize = limit - headSize - 1;
    if (tailSize <= 0) return head;
    var tail = page.slice(-tailSize);
    var boundary = tail.indexOf('\\n');
    return head + (boundary < 0 ? '' : '\\f' + tail.slice(boundary + 1));
  }
  function pages(start, end, max, sampleEach) {
    var text = '';
    var limit = sampleEach ? Math.floor(max / Math.max(1, end - start)) - 1 : max;
    for (var i = start; i < Math.min(count, end) && text.length < max; ++i) {
      var page = ObjC.unwrap(doc.pageAtIndex(i).string) || '';
      var remaining = Math.min(limit, max - text.length - 1);
      text += (args[1] === 'citation' ? page.slice(0, remaining) : sample(page, remaining, sampleEach)) + '\\f';
    }
    return text;
  }
  function byline() {
    var page = doc.pageAtIndex(0);
    var length = Math.min(40000, Number(page.numberOfCharacters));
    if (!length) return '';
    var selected = page.selectionForRange($.NSMakeRange(0, length));
    var lines = selected.selectionsByLine;
    var previous = null;
    var text = '';
    for (var i = 0; i < Number(lines.count); ++i) {
      var line = lines.objectAtIndex(i);
      var bounds = line.boundsForPage(page);
      if (previous && previous.origin.y - bounds.origin.y - bounds.size.height >
          Math.min(previous.size.height, bounds.size.height) / 2) text += '\\n';
      text += (ObjC.unwrap(line.string) || '') + '\\n';
      previous = bounds;
    }
    return sample(text, 40000, false);
  }
  if (args[1] === 'citation') return JSON.stringify({text: pages(0, count, 1000000), authors: []});
  if (args[1] === 'document') {
    var whole = '';
    for (var i = 0; i < count; ++i) {
      whole += (ObjC.unwrap(doc.pageAtIndex(i).string) || '').replace(/\\f/g, '\\n') + '\\f';
      if (whole.length > 16000000) return JSON.stringify({text: '', authors: [], tooLong: true});
    }
    return JSON.stringify({text: whole, authors: [], count: count,
      title: ObjC.unwrap(doc.documentAttributes.objectForKey('Title')) || null});
  }
  var authors = (ObjC.unwrap(doc.documentAttributes.objectForKey('Author')) || '')
    .split(/\\s*(?:;|\\s+and\\s+|\\s*&\\s*)\\s*/i).filter(Boolean);
  var contacts = count <= 16 ? pages(1, count, 16000, true) :
    pages(1, 8, 8000, true) + pages(count - 8, count, 8000, true);
  return JSON.stringify({text: byline(), authors: authors, contacts: contacts});
}`;

type Extraction = 'byline' | 'citation' | 'document';
type Extracted = {
  text: string;
  authors: string[];
  contacts?: string;
  title?: string | null;
  count?: number;
  tooLong?: true;
};

async function extractMacPaper(file: string, signal: AbortSignal, kind: Extraction) {
  return withMacProbeJob(async (solveDirectory) => {
    const child = new NativeProcess({
      binary: '/usr/bin/sandbox-exec',
      args: [
        '-p',
        macVerificationProfile([file], []),
        '/usr/bin/osascript',
        '-l',
        'JavaScript',
        '-e',
        macPdfScript,
        file,
        kind,
      ],
      cwd: path.dirname(file),
      capture: path.dirname(file),
      solveDirectory,
      macMemory: { maxBytes: 512 * 1024 ** 2, intervalMs: 100 },
      env: { PATH: '/usr/bin:/bin' },
      signal,
      timeoutMs: kind === 'document' ? documentTimeout : kind === 'citation' ? 20000 : 10000,
      // A document's text is JSON here, whose escapes can double it.
      maxBytes: kind === 'document' ? 2 * documentBytes : (kind === 'citation' ? 4 : 1) * 1024 ** 2,
    });
    if (!signal.aborted) child.end();
    await child.done;
    if (!child.localProcessStopped || child.failure || child.exitCode !== 0)
      throw new Error('The confined PDFKit reader did not complete.');
    const bytes = await fs.readFile(path.join(path.dirname(file), 'stdout.ndjson'), { signal });
    const read = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as Extracted;
    if (read.tooLong) throw new PdfDocumentError('too_long');
    return read;
  });
}

async function extractPaper(bytes: Buffer, signal: AbortSignal, kind: Extraction): Promise<Extracted> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'publication-paper-'));
  try {
    await fs.writeFile(path.join(directory, 'source.pdf'), bytes, { mode: 0o600, flag: 'wx', signal });
    if (process.platform === 'darwin' && process.arch === 'arm64')
      return await extractMacPaper(await fs.realpath(path.join(directory, 'source.pdf')), signal, kind);
    const run = async (binary: string, args: string[]) =>
      (
        await execute(
          '/usr/bin/bwrap',
          [
            '--unshare-all',
            '--die-with-parent',
            '--new-session',
            '--clearenv',
            '--ro-bind',
            '/usr/bin',
            '/usr/bin',
            '--ro-bind',
            '/usr/lib',
            '/usr/lib',
            '--ro-bind',
            '/lib',
            '/lib',
            '--ro-bind-try',
            '/lib64',
            '/lib64',
            '--ro-bind-try',
            '/usr/share/fonts',
            '/usr/share/fonts',
            '--ro-bind-try',
            '/usr/share/poppler',
            '/usr/share/poppler',
            '--ro-bind',
            directory,
            '/paper',
            '--ro-bind',
            directory,
            '/tmp',
            '--setenv',
            'LANG',
            'C.UTF-8',
            '--',
            '/usr/bin/prlimit',
            '--as=536870912',
            '--',
            '/usr/bin/' + binary,
            ...args,
          ],
          {
            signal,
            timeout: kind === 'document' ? documentTimeout : kind === 'citation' ? 20000 : 10000,
            maxBuffer: kind === 'document' ? documentBytes : (kind === 'citation' ? 4 : 1) * 1024 * 1024,
          }
        )
      ).stdout;
    const pages = (start: number, end: number) =>
      run('pdftotext', ['-f', String(start), '-l', String(end), '-layout', '-enc', 'UTF-8', '/paper/source.pdf', '-']);
    if (kind === 'document') {
      // Stopped for its output's size, or for the time it took.
      const stopped = (error: unknown) => {
        signal.throwIfAborted();
        const { code, killed } = error as NodeJS.ErrnoException & { killed?: boolean };
        if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new PdfDocumentError('too_long');
        throw killed ? new PdfDocumentError('too_slow') : error;
      };
      const info = await run('pdfinfo', ['-enc', 'UTF-8', '/paper/source.pdf']).catch(stopped);
      const text = await run('pdftotext', ['-enc', 'UTF-8', '/paper/source.pdf', '-']).catch(stopped);
      return {
        text,
        authors: [],
        title: info.match(/^Title:[ \t]*([^\r\n]+)/im)?.[1] ?? null,
        count: Number(info.match(/^Pages:\s*(\d+)\s*$/im)?.[1]),
      };
    }
    if (kind === 'citation') {
      // Poppler's reading order preserves columns. Keep a bounded prefix even
      // when the remaining pages would overflow the output buffer.
      let text;
      try {
        text = await run('pdftotext', ['-enc', 'UTF-8', '/paper/source.pdf', '-']);
      } catch (error) {
        signal.throwIfAborted();
        const failure = error as NodeJS.ErrnoException & { stdout?: string };
        if (
          failure.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
          !failure.message.startsWith('stdout ') ||
          !failure.stdout
        )
          throw error;
        text = failure.stdout;
      }
      return { text, authors: [] };
    }
    const [text, info] = await Promise.all([pages(1, 1), run('pdfinfo', ['/paper/source.pdf'])]);
    const authors = (info.match(/^Author:\s*([^\r\n]+)/im)?.[1] ?? '')
      .split(/\s*(?:;|\s+and\s+|\s*&\s*)\s*/)
      .filter(Boolean);
    const count = Number(info.match(/^Pages:\s*(\d+)\s*$/im)?.[1]);
    const sections =
      count > 1 && Number.isSafeInteger(count)
        ? count <= 16
          ? [[2, count]]
          : [
              [2, 8],
              [count - 7, count],
            ]
        : [];
    const contacts = await Promise.all(
      sections.map(async ([start, end]) => {
        try {
          return await pages(start!, end!);
        } catch {
          signal.throwIfAborted();
          return '';
        }
      })
    );
    return { text, authors, contacts: contacts.join('\n') };
  } catch (error) {
    signal.throwIfAborted();
    if (kind === 'document') throw error instanceof PdfDocumentError ? error : new PdfDocumentError('unreadable');
    throw new Error(
      process.platform === 'darwin'
        ? 'Could not read the PDF with the confined PDFKit reader.'
        : 'Could not read the PDF byline. Install Poppler’s pdftotext and pdfinfo to read PDF-only papers.'
    );
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}
