import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { setImmediate as turn } from 'node:timers/promises';
import { promisify } from 'node:util';
import { sanitizeTerminalText } from '../text.ts';
import { isPdf, sandboxExtractor } from './novelty-pdf.ts';
import { PdfDocumentError, pdfDocument } from './publish/paper-pdf.ts';
import { expand, unquoted } from './run-hint.ts';
import { maskedText, masksOf, withoutRepeated, type Masks } from './supplied-masks.ts';

/**
 * `novelty --update`: the PDF a person has of a paper a check could not read. It is read on this machine, in the
 * network-free sandbox, and nothing here keeps or returns its path or name.
 */

/** Why a file cannot be used, in words the person can act on. Nothing is started. */
export class SuppliedFileError extends Error {}

/** A book's scan can pass a downloaded paper's limit; the person has this one already. */
export const suppliedPdfBytes = 100 * 1024 * 1024;

/** Where a typed path is read from. */
export type PathPlace = {
  /** The directory the command was typed in; null when it no longer exists. */
  readonly cwd: string | null;
  /** Under WSL, a Windows path as Linux names it, or null when it has no such name; null elsewhere. */
  readonly windowsPath: ((value: string) => Promise<string | null>) | null;
};

/** How a PDF is read: the sandboxed reader, unless a test supplies one. */
export type DocumentReader = {
  /** What this machine needs before it can read a PDF, or null. */
  readonly missing: (signal: AbortSignal) => Promise<string | null>;
  readonly read: (bytes: Buffer, signal: AbortSignal) => Promise<{ pages: string[]; title: string | null }>;
};
export const sandboxDocument: DocumentReader = { missing: sandboxExtractor.missing, read: pdfDocument };

const windowsForm = /^(?:[a-z]:[\\/]|\\\\[^\\])/iu;
const execute = promisify(execFile);
/** WSL's own translation, which knows where the drives are mounted. */
export async function wslPath(value: string): Promise<string | null> {
  try {
    return (await execute('wslpath', ['-u', value], { timeout: 5000 })).stdout.replace(/\r?\n$/u, '') || null;
  } catch {
    const [, drive, rest] = /^([a-z]):[\\/](.*)$/iu.exec(value) ?? [];
    return drive ? '/mnt/' + drive.toLowerCase() + '/' + rest!.replaceAll('\\', '/') : null;
  }
}

/** The places a typed or dragged-in path may mean: as written, then without a terminal's quotes and escapes. */
async function locations(typed: string, { cwd, windowsPath }: PathPlace): Promise<string[]> {
  const value = typed.trim();
  const bare = /^(['"])(.*)\1$/su.exec(value)?.[2] ?? value;
  if (windowsForm.test(bare)) {
    if (!windowsPath)
      throw new SuppliedFileError(
        'That is a Windows path, which this computer cannot open. Give the path it has here.'
      );
    const converted = await windowsPath(bare);
    return converted ? [converted] : [];
  }
  return [...new Set([value, bare, unquoted(value)])].map((location) => {
    if (cwd === null && !/^(?:\/|~(?:\/|$))/u.test(location))
      throw new SuppliedFileError('The current directory no longer exists. Give the file’s full path.');
    return expand(location, cwd ?? '/');
  });
}

/** The bytes of the PDF at a typed or dragged-in path. */
export async function readSuppliedPdf(typed: string, place: PathPlace): Promise<Buffer> {
  const shown = sanitizeTerminalText(typed.trim(), { maxLength: 300 });
  for (const location of await locations(typed, place)) {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(location, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'EACCES' || code === 'EPERM')
        throw new SuppliedFileError(`${shown} could not be opened: this account may not read it.`);
      continue;
    }
    try {
      const stat = await handle.stat();
      if (stat.isDirectory()) throw new SuppliedFileError(`${shown} is a folder. Give the path of the PDF itself.`);
      if (!stat.isFile()) throw new SuppliedFileError(`${shown} is not a regular file.`);
      if (stat.size > suppliedPdfBytes)
        throw new SuppliedFileError(`${shown} is larger than 100 MB, the most ColdHarvest reads.`);
      // One byte past the size it had, so a file that grows meanwhile is not read as whole.
      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length !== stat.size) throw new SuppliedFileError(`${shown} changed while it was being read. Try again.`);
      const bytes = buffer.subarray(0, length);
      if (!isPdf(bytes)) throw new SuppliedFileError(`${shown} is not a PDF. Only a PDF can be supplied.`);
      return bytes;
    } catch (error) {
      if (error instanceof SuppliedFileError) throw error;
      throw new SuppliedFileError(`${shown} could not be read.`);
    } finally {
      await handle.close();
    }
  }
  throw new SuppliedFileError(`No file was found at ${shown}.`);
}

/** Letters a page of a paper holds at least; a scan's page has none, or a library's stamp. */
const pageLetters = 40;
const lettersOf = (page: string) => page.match(/\p{L}/gu)?.length ?? 0;
/** Whether a page holds text of the paper. */
const pageHasText = (page: string) => lettersOf(page) >= pageLetters;

/** The longest a file may take, from opening it to its last page masked. */
const readingSeconds = 60;
/** Past this a page is many times too long for any check: it is not searched, and nothing of it is passed on. */
const pageCharacters = 500_000;
export type SuppliedDocument = {
  readonly pages: string[];
  /** The title the file states. */
  readonly title: string | null;
  /** How many places were masked, and how many lines that stand on most pages were deleted. */
  readonly masked: number;
  readonly deleted: number;
  /** The `--hide` texts found in it. */
  readonly found: readonly string[];
  /** Pages too long to search for names, by number: empty in `pages`, so none can be given unmasked. */
  readonly tooLong: readonly number[];
};
export type Reading = {
  /** What to mask beside email and IP addresses. */
  readonly masks?: Masks;
  /** What the checks call this paper, to know a title's line by. */
  readonly titles?: readonly (string | undefined)[];
  readonly seconds?: number;
};

/**
 * Every page of a supplied PDF, masked, without the lines that stand on most pages. A scan without text is refused, so
 * is one whose cover alone has some (a library's own page before the images), and so is a file that takes too long.
 */
export async function readSuppliedDocument(
  bytes: Buffer,
  reader: DocumentReader,
  signal: AbortSignal,
  { masks = masksOf(), titles = [], seconds = readingSeconds }: Reading = {}
): Promise<SuppliedDocument> {
  const deadline = AbortSignal.timeout(seconds * 1000);
  const slow = () =>
    new SuppliedFileError(
      `Reading this PDF took longer than ${seconds} seconds, so it was stopped. Save the pages you need as their own PDF and supply that.`
    );
  let document: { pages: string[]; title: string | null };
  try {
    document = await reader.read(bytes, AbortSignal.any([signal, deadline]));
  } catch (error) {
    signal.throwIfAborted();
    const reason = error instanceof PdfDocumentError ? error.reason : null;
    if (deadline.aborted || reason === 'too_slow') throw slow();
    throw new SuppliedFileError(
      reason === 'too_long'
        ? 'This PDF holds more text than ColdHarvest can read at once. Save the chapter you need as its own PDF and supply that.'
        : 'This PDF could not be opened. It may be damaged or protected by a password.'
    );
  }
  let masked = 0;
  const found = new Set<string>();
  const cleaned: string[] = [];
  const tooLong: number[] = [];
  let rested = performance.now();
  for (const [index, page] of document.pages.entries()) {
    // The deadline, and a person's Ctrl+C, are heard only between turns.
    if (performance.now() - rested > 50) {
      await turn();
      rested = performance.now();
    }
    signal.throwIfAborted();
    if (deadline.aborted) throw slow();
    if (page.length > pageCharacters) {
      tooLong.push(index + 1);
      cleaned.push('');
      continue;
    }
    const done = maskedText(page, masks);
    cleaned.push(done.text);
    masked += done.masked;
    for (const text of done.found) found.add(text);
  }
  const { pages, deleted } = withoutRepeated(cleaned, [document.title, ...titles]);
  const long = new Set(tooLong);
  const readable = pages.filter((page, index) => long.has(index + 1) || pageHasText(page)).length;
  if (readable <= pages.length / 3)
    throw new SuppliedFileError(
      (readable
        ? `Only ${readable} of this PDF’s ${pages.length} pages hold text: the others look scanned,`
        : 'This PDF holds no text: it looks like a scan,') + ' and ColdHarvest cannot read images.'
    );
  return { pages, title: document.title, masked, deleted, found: [...found], tooLong };
}
