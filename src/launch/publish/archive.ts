import { createHash } from 'node:crypto';
import { inflateRawSync, type ZlibOptions } from 'node:zlib';
import { BlobReader, ZipReader, type DirectoryEntry } from '@zip.js/zip.js';
import {
  checkPublicationHtmlLinks,
  checkPublicationPlainWebLinks,
  checkPublicationWebLinks,
  publicationReferenceCheck,
  streamPublicationWebLinks,
} from './links.ts';
import {
  publicationScanner,
  publicationTextCheck,
  scanJsonObject,
  scanJsonStrings,
  scanPublicationDirectory,
  scanPublicationPath,
} from './privacy.ts';

type Scanner = ReturnType<typeof publicationScanner>;
const archiveLimit = 64 * 1024 * 1024;
const expandedLimit = 128 * 1024 * 1024;
const entryLimit = 4096;

function uninspectable(): never {
  throw new Error('Publication refused because an attachment could not be inspected safely.');
}
const slice = async (source: Blob, start: number, end: number) =>
  Buffer.from(await source.slice(start, end).arrayBuffer());

const cp437High =
  '\u00C7\u00FC\u00E9\u00E2\u00E4\u00E0\u00E5\u00E7\u00EA\u00EB\u00E8\u00EF\u00EE\u00EC\u00C4\u00C5\u00C9\u00E6\u00C6\u00F4\u00F6\u00F2\u00FB\u00F9\u00FF\u00D6\u00DC\u00A2\u00A3\u00A5\u20A7\u0192\u00E1\u00ED\u00F3\u00FA\u00F1\u00D1\u00AA\u00BA\u00BF\u2310\u00AC\u00BD\u00BC\u00A1\u00AB\u00BB\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255D\u255C\u255B\u2510\u2514\u2534\u252C\u251C\u2500\u253C\u255E\u255F\u255A\u2554\u2569\u2566\u2560\u2550\u256C\u2567\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256B\u256A\u2518\u250C\u2588\u2584\u258C\u2590\u2580\u03B1\u00DF\u0393\u03C0\u03A3\u03C3\u00B5\u03C4\u03A6\u0398\u03A9\u03B4\u221E\u03C6\u03B5\u2229\u2261\u00B1\u2265\u2264\u2320\u2321\u00F7\u2248\u00B0\u2219\u00B7\u221A\u207F\u00B2\u25A0\u00A0';

// ZIP names and comments are scanned as text: UTF-8 (or BOM-tagged UTF-16) when they decode as such,
// otherwise as the legacy CP437 that ZIP specifies, after refusing control bytes.
async function inspectMetadata(raw: Uint8Array, scan: Scanner) {
  const bytes = Buffer.from(raw);
  if (bytes.length) scan.checkDigest(createHash('sha256').update(bytes).digest('hex'));
  const bom = bytes.length >= 2 && [0xfeff, 0xfffe].includes(bytes.readUInt16BE());
  let utf8 = true;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    utf8 = false;
  }
  if (bom || utf8) await inspectText(new Blob([Uint8Array.from(raw)]), bytes, scan);
  else {
    if (/[\x00-\x08\x0e-\x1f\x7f]/.test(bytes.toString('latin1'))) uninspectable();
    const text = Array.from(bytes, (byte) => (byte < 0x80 ? String.fromCharCode(byte) : cp437High[byte - 0x80]!)).join(
      ''
    );
    const inspect = scan.file();
    inspect(text);
    inspect();
    checkPublicationPlainWebLinks(text, publicationReferenceCheck(publicationTextCheck(scan), 'source'));
  }
}

// Common JSON link field spellings carry references, including relative destinations.
const jsonUrlField = /(?:^|[_-])(?:href|src|links?|uris?|urls?)$/i;
const camelCaseUrlField = /(?:Url|Uri|URL|URI)s?$/;

// Parsed JSON is checked structurally as well as byte by byte: captured header records and maps, header
// [name, value] pairs and Docker logins, whatever their member order. Jupyter stores multiline cell sources
// and stream outputs as arrays of lines; in a notebook (recognized by cells or nbformat, whatever its name)
// each joined array is scanned as a reader sees it. A .ipynb file that is not a notebook cannot be
// inspected. JSON Lines logs are checked record by record.
function inspectJson(text: string, scan: Scanner, named: boolean, inspectMarkdownCell?: (source: string) => void) {
  let documents: unknown[];
  try {
    documents = [JSON.parse(text)];
  } catch {
    if (named) return uninspectable();
    documents = [];
    for (const line of text.split(/\r\n?|\n/)) {
      if (!/^\s*[[{"]/.test(line)) continue;
      try {
        documents.push(JSON.parse(line));
      } catch {
        // A truncated or non-JSON line (a log prefix, NaN) does not hide the records that do parse.
        continue;
      }
    }
  }
  const [document] = documents;
  const notebook =
    documents.length === 1 &&
    !!document &&
    typeof document === 'object' &&
    !Array.isArray(document) &&
    ('cells' in document || 'nbformat' in document);
  if (named && !notebook) uninspectable();
  const checkReference = publicationReferenceCheck(publicationTextCheck(scan), 'source');
  const checkString = (value: string, link: boolean) => {
    scan.checkTextDigest(value);
    if (link) checkReference(value);
    else checkPublicationPlainWebLinks(value, checkReference);
  };
  const visit = (value: unknown, depth: number, link = false) => {
    if (depth > 64) uninspectable();
    if (typeof value === 'string') checkString(value, link);
    else if (Array.isArray(value)) {
      if (value.length > 1 && value.every((item) => typeof item === 'string')) {
        scanJsonStrings(value);
        for (const item of value) checkString(item, link);
        if (notebook) {
          const text = value.join('');
          scan.checkTextDigest(text);
          const inspect = scan.file();
          inspect(text);
          inspect();
        }
      } else for (const item of value) visit(item, depth + 1, link);
    } else if (value && typeof value === 'object') {
      scanJsonObject(value as Record<string, unknown>);
      for (const [key, item] of Object.entries(value))
        visit(
          item,
          depth + 1,
          jsonUrlField.test(key) || camelCaseUrlField.test(key) || (link && typeof item === 'string')
        );
    }
  };
  for (const item of documents) visit(item, 0);
  if (notebook && inspectMarkdownCell && 'cells' in document && Array.isArray(document.cells)) {
    for (const cell of document.cells) {
      if (!cell || typeof cell !== 'object' || cell.cell_type !== 'markdown') continue;
      const source: unknown = cell.source;
      if (typeof source === 'string') inspectMarkdownCell(source);
      else if (Array.isArray(source) && source.every((line) => typeof line === 'string'))
        inspectMarkdownCell(source.join(''));
    }
  }
}

export const configName = /\.(?:ya?ml|toml|ini|cfg|conf|properties|env)$|(?:^|[\\/])\.env(?:\.[^\\/]*)?$/i;
function publicationConfigurationFilename(language: string | undefined): string | undefined {
  const name = language?.toLowerCase();
  const extension = name === 'dotenv' ? 'env' : name;
  return extension && /^[a-z]+$/.test(extension) && configName.test('evidence.' + extension)
    ? 'evidence.' + extension
    : undefined;
}

/** An excerpt is already decoded in memory, so inspect its text and structure directly. */
export function inspectPublicationTextExcerpt(text: string, name: string, scan: Scanner): void {
  const inspect = scan.file({ config: configName.test(name) });
  inspect(text);
  inspect();
  if (/^\s*[[{]/.test(text)) {
    if (Buffer.byteLength(text) > archiveLimit) uninspectable();
    inspectJson(text, scan, false);
  }
}

/** Apply the same link and code excerpt policy to model evidence and materialized Markdown. */
export function inspectPublicationMarkdown(value: string, scan: Scanner, signal?: AbortSignal): void {
  const excerpts = new Map<string, string>();
  checkPublicationWebLinks(
    value,
    publicationReferenceCheck(publicationTextCheck(scan), 'source'),
    (code, language, lineEnding) => {
      signal?.throwIfAborted();
      scan.checkTextDigest(code);
      if (lineEnding) scan.checkTextDigest(code + lineEnding);
      const configuration = publicationConfigurationFilename(language);
      if (configuration) excerpts.set(code, configuration);
      else if (/^\s*[[{]/.test(code) && !excerpts.has(code)) excerpts.set(code, 'excerpt.txt');
    },
    publicationTextCheck(scan)
  );
  for (const [excerpt, filename] of excerpts) {
    signal?.throwIfAborted();
    inspectPublicationTextExcerpt(excerpt, filename, scan);
  }
}

// A plain-text preamble does not change the format of complete JSON records later in a log.
function inspectJsonRecords(scan: Scanner, quotedJson: boolean) {
  let record: string[] = [];
  let byteLength = 0;
  let recording: boolean | undefined;
  return (chunk?: string) => {
    const lines = chunk?.split(/\r\n?|\n/) ?? [''];
    for (const [index, line] of lines.entries()) {
      const text = recording === undefined ? line.trimStart() : line;
      if (recording === undefined && text)
        recording = text.startsWith('{') || text.startsWith('[') || (quotedJson && text.startsWith('"'));
      if (recording) {
        byteLength += Buffer.byteLength(text);
        if (byteLength > archiveLimit) uninspectable();
        record.push(text);
      }
      if (chunk === undefined || index < lines.length - 1) {
        if (recording) inspectJson(record.join(''), scan, false);
        recording = undefined;
        record = [];
        byteLength = 0;
      }
    }
  };
}

const markupName = /\.(?:svg|x?html?|xml)$/i;
const markdownName = /\.(?:md|markdown)$/i;

// Text files are decoded and scanned as a whole. Structured documents are also kept until the end
// (within the size limit) for JSON parsing, markup links, and the text of SVG/HTML/XML with its tags
// removed, so a protected passage split across inline elements is matched as a reader sees it.
async function inspectText(
  source: Blob,
  head: Buffer,
  scan: Scanner,
  name: string | null = null,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const named = !!name && /\.ipynb$/i.test(name);
  const markdown = !!name && markdownName.test(name);
  const quotedJson = !!name && /\.(?:json|jsonl|ndjson)$/i.test(name);
  if ((named || markdown) && source.size > archiveLimit) uninspectable();
  // Use the opening text to select full-document JSON or markup inspection. Mixed logs also scan records line by line.
  let json = true;
  let markup = !!name && markupName.test(name);
  let opening = true;
  const pieces: string[] = [];
  const bom = head.length < 2 ? 0 : head.readUInt16BE();
  const encoding = bom === 0xfeff ? 'utf-16be' : bom === 0xfffe ? 'utf-16le' : 'utf-8';
  const decoder = new TextDecoder(encoding, { fatal: true });
  const inspect = scan.file({ config: !!name && configName.test(name) });
  const checkReference = publicationReferenceCheck(publicationTextCheck(scan), 'source');
  const links = streamPublicationWebLinks(checkReference);
  const records = inspectJsonRecords(scan, quotedJson);
  let binary = false;
  function read(chunk?: Uint8Array) {
    let text: string;
    try {
      text = decoder.decode(chunk, { stream: chunk !== undefined });
    } catch {
      return uninspectable();
    }
    inspect(text);
    links(text);
    if (opening) {
      const first = text.replace(/^[\ufeff\s]+/, '');
      if (first) {
        opening = false;
        json = named || first.startsWith('{') || first.startsWith('[') || (quotedJson && first.startsWith('"'));
        markup ||= /^<(?:svg|\?xml|!doctype html|html)\b/i.test(first);
        // Canonical solve logs fit within this cap under the pinned contract's command, path and record bounds.
        if ((json || markup) && source.size > archiveLimit) uninspectable();
      }
    }
    // Markdown's leading indentation is part of its code-block syntax.
    if (markdown) pieces.push(text);
    else if ((json || markup) && !opening) pieces.push(pieces.length ? text : text.replace(/^[\ufeff\s]+/, ''));
    if (!json && !opening) records(text);
    // ESC and BEL belong to terminal sequences, which both scanned views account for.
    binary ||= /[\x00-\x06\x08\x0e-\x1a\x1c-\x1f]/.test(text);
  }
  for await (const bytes of source.stream()) {
    signal?.throwIfAborted();
    read(bytes);
  }
  signal?.throwIfAborted();
  read();
  inspect();
  links();
  records();
  if (binary) uninspectable();
  if (opening) {
    if (named) uninspectable();
    return;
  }
  const document = pieces.join('');
  if (json)
    inspectJson(document, scan, named, (source) => {
      signal?.throwIfAborted();
      inspectPublicationMarkdown(source, scan, signal);
      checkPublicationHtmlLinks(source, checkReference);
    });
  if (markdown) inspectPublicationMarkdown(document, scan, signal);
  if (markup || markdown) checkPublicationHtmlLinks(document, checkReference);
  if (markup) {
    const rendered = scan.file();
    rendered(document.replace(/<[^<>]*>/g, ''));
    rendered();
  }
}

// Accept, at most once each, the exact metadata layouts used for sizes, timestamps and Unix IDs.
// Other or repeated extra fields may carry arbitrary attachment data outside the member streams.
function extraFieldLayout(id: number, body: Buffer, zip64: number) {
  switch (id) {
    case 0x0001: // Zip64: exactly the 64-bit values whose header fields hold the sentinel.
      return body.length === zip64;
    case 0x000a: // NTFS: reserved, then one attribute tag holding three timestamps.
      return body.length === 32 && body.readUInt16LE(4) === 1 && body.readUInt16LE(6) === 24;
    case 0x5455: {
      // Extended timestamp: flags, then up to one 32-bit time per flag (central copies keep fewer).
      const flags = body[0] ?? 8;
      const times = (flags & 1) + ((flags >> 1) & 1) + ((flags >> 2) & 1);
      return flags < 8 && body.length % 4 === 1 && (body.length - 1) / 4 <= times;
    }
    case 0x7875: // Info-ZIP Unix IDs: version 1 with sized UID and GID, or empty in a central header.
      return (
        body.length === 0 ||
        (body[0] === 1 &&
          body.length >= 3 &&
          body[1]! <= 8 &&
          body[2 + body[1]!]! <= 8 &&
          body.length === 3 + body[1]! + body[2 + body[1]!]!)
      );
    default:
      return false;
  }
}

const max32 = 0xffffffff;
const localZip64 = (header: Buffer) =>
  8 * +(header.readUInt32LE(22) === max32) + 8 * +(header.readUInt32LE(18) === max32);

function checkExtraFields(fields: Uint8Array, zip64: number) {
  const raw = Buffer.from(fields.buffer, fields.byteOffset, fields.byteLength);
  const seen = new Set<number>();
  for (let offset = 0; offset < raw.length; ) {
    if (offset + 4 > raw.length) uninspectable();
    const id = raw.readUInt16LE(offset);
    const end = offset + 4 + raw.readUInt16LE(offset + 2);
    if (end > raw.length || seen.has(id) || !extraFieldLayout(id, raw.subarray(offset + 4, end), zip64))
      uninspectable();
    seen.add(id);
    offset = end;
  }
}

// Account for every byte from the central directory to the end of the archive: one central header
// per inspected member, an optional fixed-size Zip64 end record and locator, then the end record and
// its comment. A signature record, Zip64 extensible data or any other gap is refused.
async function checkDirectoryTail(source: Blob, start: number, members: number) {
  const tail = await slice(source, start, source.size);
  let offset = 0;
  for (let index = 0; index < members; index++) {
    if (offset + 46 > tail.length || tail.readUInt32LE(offset) !== 0x02014b50) uninspectable();
    const extra = offset + 46 + tail.readUInt16LE(offset + 28);
    const comment = extra + tail.readUInt16LE(offset + 30);
    const zip64 =
      8 * +(tail.readUInt32LE(offset + 24) === max32) +
      8 * +(tail.readUInt32LE(offset + 20) === max32) +
      8 * +(tail.readUInt32LE(offset + 42) === max32) +
      4 * +(tail.readUInt16LE(offset + 34) === 0xffff);
    if (comment > tail.length) uninspectable();
    checkExtraFields(tail.subarray(extra, comment), zip64);
    offset = comment + tail.readUInt16LE(offset + 32);
  }
  if (offset + 4 <= tail.length && tail.readUInt32LE(offset) === 0x06064b50) {
    if (
      offset + 76 > tail.length ||
      tail.readBigUInt64LE(offset + 4) !== 44n ||
      tail.readUInt32LE(offset + 56) !== 0x07064b50 ||
      tail.readBigUInt64LE(offset + 64) !== BigInt(start + offset)
    )
      uninspectable();
    offset += 76;
  }
  if (offset + 22 > tail.length || tail.readUInt32LE(offset) !== 0x06054b50) uninspectable();
  if (offset + 22 + tail.readUInt16LE(offset + 20) !== tail.length) uninspectable();
}

// zip.js exposes local header metadata after decoding a file. For an explicit empty directory
// there is no payload to decode; verify its header and that any stored stream decodes to nothing.
async function directoryEnd(source: Blob, entry: DirectoryEntry) {
  const header = await slice(source, entry.offset, entry.offset + 30);
  const method = header.length === 30 ? header.readUInt16LE(8) : -1;
  // Java and macOS writers defer sizes to a data descriptor after the (empty) stream.
  const deferred = header.length === 30 && (header.readUInt16LE(6) & 8) !== 0;
  if (
    header.length !== 30 ||
    header.readUInt32LE() !== 0x04034b50 ||
    header.readUInt16LE(6) & 1 ||
    (method !== 0 && method !== 8) ||
    header.readUInt32LE(14) ||
    header.readUInt32LE(18) !== (deferred ? 0 : entry.compressedSize) ||
    header.readUInt32LE(22) ||
    entry.uncompressedSize ||
    (method === 0 && entry.compressedSize)
  )
    uninspectable();
  const start = entry.offset + 30;
  const nameEnd = start + header.readUInt16LE(26);
  if (!(await slice(source, start, nameEnd)).equals(entry.rawFilename)) uninspectable();
  const dataStart = nameEnd + header.readUInt16LE(28);
  checkExtraFields(await slice(source, nameEnd, dataStart), localZip64(header));
  let end = dataStart + entry.compressedSize;
  if (deferred) {
    const descriptor = await slice(source, end, end + 16);
    const at = descriptor.length >= 4 && descriptor.readUInt32LE() === 0x08074b50 ? 4 : 0;
    if (
      descriptor.length < at + 12 ||
      descriptor.readUInt32LE(at) ||
      descriptor.readUInt32LE(at + 4) !== entry.compressedSize ||
      descriptor.readUInt32LE(at + 8)
    )
      uninspectable();
    end += at + 12;
  }
  if (entry.compressedSize) {
    // Python writes an empty deflate stream for a directory. It must end exactly at the record end.
    let inflated: { buffer: Buffer; engine: { bytesWritten: number } };
    try {
      // Any output is invalid, so never inflate more than one byte.
      inflated = inflateRawSync(await slice(source, dataStart, dataStart + entry.compressedSize), {
        info: true,
        maxOutputLength: 1,
      } as ZlibOptions) as never;
    } catch {
      return uninspectable();
    }
    if (inflated.buffer.length || inflated.engine.bytesWritten !== entry.compressedSize) uninspectable();
  }
  return end;
}

/** Accept inspected text or contiguous, unencrypted ZIP records. Never rewrite public bytes. */
export async function inspectPublicationAttachment(path: string, blob: Blob, scan: Scanner, signal?: AbortSignal) {
  let expanded = 0;
  let count = 0;
  async function visit(name: string, source: Blob, depth: number) {
    signal?.throwIfAborted();
    const head = await slice(source, 0, 512);
    // A BOM-tagged text report can contain ASCII NULs. It is decoded before the binary check.
    const zip =
      head.subarray(0, 2).toString('ascii') === 'PK' &&
      ((head[2] === 3 && head[3] === 4) || (head[2] === 5 && head[3] === 6));
    if (!zip) {
      if (
        /\.(?:zip|jar|pyz|docx|xlsx|odt|npz|tar|tgz|gz|bz2|xz|zst|rar|7z|pdf)$/i.test(name) ||
        head.toString('latin1', 0, 5) === '%PDF-'
      )
        uninspectable();
      await inspectText(source, head, scan, name, signal);
      return;
    }
    if (source.size > archiveLimit || depth > 3) uninspectable();
    const reader = new ZipReader(new BlobReader(source), {
      strictness: 'strict',
      useWebWorkers: false,
      checkCrc32: true,
      checkOverlappingEntry: true,
    });
    const ranges: { start: number; end: number }[] = [];
    let members = 0;
    try {
      for await (const entry of reader.getEntriesGenerator()) {
        signal?.throwIfAborted();
        members++;
        // An Office/OOXML package splits and escapes text across XML runs; it cannot be inspected as plain members.
        // OpenDocument and EPUB packages (a mimetype member) likewise hold markup, not inspectable text.
        if (
          ++count > entryLimit ||
          entry.encrypted ||
          entry.symlink ||
          entry.filename === '[Content_Types].xml' ||
          entry.filename === 'mimetype'
        )
          uninspectable();
        // Central extra fields are checked against their raw headers in checkDirectoryTail.
        for (const value of [entry.filename, entry.comment]) {
          const inspect = scan.file();
          inspect(value);
          inspect();
        }
        // Also decode the stored bytes like a text file, so binary or UTF-16 metadata cannot pass unread.
        for (const raw of [entry.rawFilename, entry.rawComment]) if (raw.length) await inspectMetadata(raw, scan);
        if (entry.directory) scanPublicationDirectory(entry.filename);
        else scanPublicationPath(entry.filename);
        if (entry.directory) {
          ranges.push({ start: entry.offset, end: await directoryEnd(source, entry) });
          continue;
        }
        if (entry.uncompressedSize > expandedLimit - expanded) uninspectable();
        const hash = createHash('sha256');
        const parts: ArrayBuffer[] = [];
        let size = 0;
        await entry.getData(
          new WritableStream<Uint8Array>({
            write(chunk) {
              signal?.throwIfAborted();
              expanded += chunk.byteLength;
              size += chunk.byteLength;
              if (expanded > expandedLimit || size > entry.uncompressedSize) uninspectable();
              hash.update(chunk);
              parts.push(Uint8Array.from(chunk).buffer);
            },
          }),
          signal ? { signal } : undefined
        );
        if (size !== entry.uncompressedSize || !entry.localDirectory) uninspectable();
        const local = entry.localDirectory;
        checkExtraFields(local.rawExtraField, localZip64(await slice(source, entry.offset, entry.offset + 30)));
        const descriptor = local.dataDescriptor;
        if (local.bitFlag.dataDescriptor && !descriptor) uninspectable();
        const descriptorSize = descriptor ? 12 + (descriptor.zip64 ? 8 : 0) + (descriptor.signature ? 4 : 0) : 0;
        ranges.push({ start: entry.offset, end: local.dataOffset + entry.compressedSize + descriptorSize });
        scan.checkDigest(hash.digest('hex'));
        await visit(entry.filename, new Blob(parts), depth + 1);
      }
      let end = 0;
      for (const record of ranges.sort((left, right) => left.start - right.start)) {
        if (record.start !== end) uninspectable();
        end = record.end;
      }
      if (end !== reader.directoryOffset) uninspectable();
      await checkDirectoryTail(source, end, members);
      if (reader.comment?.length) await inspectMetadata(reader.comment, scan);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && error.message.startsWith('Publication refused')) throw error;
      uninspectable();
    } finally {
      await reader.close();
    }
  }
  await visit(path, blob, 0);
}
