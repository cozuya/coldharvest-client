// go-v2.46: a human hint on `ch run`, published with the run. The participant gives text, one text file, or both;
// every solve and critique of the run receives it verbatim, labelled as a human hint that may be wrong.
import * as fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { type Hint, hintFileBytes, hintFileNameBytes, hintSchema, hintTextBytes } from '@coldharvest/contracts/go-v2';
import {
  inspectPublicationAttachment,
  inspectPublicationMarkdown,
  inspectPublicationTextExcerpt,
} from './publish/archive.ts';
import { publicationScanner, scanPublicationPath } from './publish/privacy.ts';

export type RunHint = Hint;

/** Why a hint cannot be sent, in words the participant can act on. Nothing is started. */
export class RunHintError extends Error {}

export const runHintPrompt =
  'Anything the solvers should know? Enter an idea or a path to a text file. It will be public. Press Enter to continue without adding a hint.';

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
/** The contract allows tab, LF, FF and CR; any other control character is refused. */
const disallowedControl = /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/u;

/** The hint's text, trimmed; at most 4,000 UTF-8 bytes. */
export function runHintText(value: string): string {
  const text = value.trim();
  if (!text.isWellFormed() || disallowedControl.test(text))
    throw new RunHintError('The hint contains a control character. Type it as plain text, or put it in a text file.');
  if (bytes(text) > hintTextBytes)
    throw new RunHintError(
      `The hint is ${bytes(text).toLocaleString('en-US')} bytes; a hint can be at most ${hintTextBytes.toLocaleString('en-US')} bytes. Put a longer hint in a text file.`
    );
  return text;
}

const credentialRefusal =
  'The hint seems to contain a credential (a key, token or session), and a hint is published with the run. Remove it and try again.';
/** Nothing is at the path; any other failure (permissions, I/O) means the path could not be checked. */
const absent = (error: NodeJS.ErrnoException) => error.code === 'ENOENT' || error.code === 'ENOTDIR';
/** A typed answer that cannot name a file at all (a component over 255 bytes, a path past PATH_MAX, a NUL). */
const notAPath = (error: NodeJS.ErrnoException) =>
  absent(error) || error.code === 'ENAMETOOLONG' || error.code === 'EINVAL' || error.code === 'ERR_INVALID_ARG_VALUE';
/**
 * The path as the filesystem will follow it. `..` is never collapsed here: through a linked folder it leads where the
 * filesystem goes, not where the text suggests.
 */
export const expand = (location: string, cwd: string) => {
  const home = location === '~' || location.startsWith('~/') ? homedir() + location.slice(1) : location;
  return path.isAbsolute(home) ? home : `${cwd.replace(/\/+$/, '')}/${home}`;
};
/** A terminal's dragged-in or copied path: surrounding quotes removed, backslash escapes undone. */
export const unquoted = (value: string) =>
  /^(['"]).*\1$/s.test(value) && value.length > 1 ? value.slice(1, -1) : value.replace(/\\(.)/g, '$1');
const textFile = /\.(?:md|markdown|txt|tex|lean|py|rs|c|cpp|hs|json|ya?ml|toml)$/i;
/**
 * An answer that reads as a path, so a missing one is a file to find, not a hint to publish: anything that starts
 * like one (`/`, `~/`, `./`, `../`, spaces and all), or one word that ends like a text file. A web address, and prose
 * that mentions a file (`see Mathlib/Data/Nat/Prime.lean`), are hints. `quoted`: the answer came in quotes or with
 * escapes, as a terminal gives a dragged-in path, so folders and a text-file ending also make it a path.
 */
const looksLikePath = (value: string, quoted = false) => {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false;
  if (/^(?:\/|~\/|\.\.?\/)/.test(value)) return true;
  return /\s/.test(value) ? quoted && value.includes('/') && textFile.test(value) : textFile.test(value);
};

/**
 * One text file (.txt, .md, .tex, .lean and the like): its base name and its contents decoded as UTF-8, at most
 * 100 KiB and with no NUL. A folder, a PDF, or any other binary or non-UTF-8 file is refused (post-MVP).
 */
export async function readRunHintFile(location: string, cwd: string): Promise<{ name: string; content: string }> {
  const file = expand(location, cwd);
  const shown = location.trim();
  const tooLarge = `${shown} is larger than 100 KB. A hint file can be at most 100 KB of text.`;
  const stat = await fs.stat(file).catch((error: NodeJS.ErrnoException) => {
    if (absent(error)) throw new RunHintError(`No file was found at ${shown}.`);
    throw new RunHintError(`${shown} could not be read.`);
  });
  if (stat.isDirectory()) throw new RunHintError(`${shown} is a folder. A hint file is one text file.`);
  // Only the base name is sent, but a file under a credential folder (~/.kube, ~/.aws, ~/.ssh, a capture) is refused
  // by where it is, and where it links to.
  const real = await fs.realpath(file).catch(() => {
    throw new RunHintError(`${shown} could not be read.`);
  });
  try {
    scanPublicationPath(file);
    scanPublicationPath(real);
  } catch {
    throw new RunHintError(credentialRefusal);
  }
  if (!stat.isFile()) throw new RunHintError(`${shown} is not a regular file. A hint file is one text file.`);
  const target = await fs.stat(real).catch(() => {
    throw new RunHintError(`${shown} could not be read.`);
  });
  if (stat.size > hintFileBytes) throw new RunHintError(tooLarge);
  // One handle, checked again once open and read no further than one byte past the limit: a file that is replaced
  // or grows after the check above is never read to its end.
  const raw = await (async () => {
    const handle = await fs.open(real, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (!opened.isFile()) throw new RunHintError(`${shown} is not a regular file. A hint file is one text file.`);
      // A second name for the file (a hard link) could sit in a credential folder that no path check sees.
      if (opened.nlink !== 1)
        throw new RunHintError(
          `${shown} has more than one name (a hard link). Copy it to a file of its own and use that copy.`
        );
      // Where the opened descriptor actually is, checked again: no swap between the check and the open. Linux (and
      // WSL) always shows it; elsewhere the file must be the same one before and after the path was resolved.
      const where = await fs.readlink(`/proc/self/fd/${handle.fd}`).catch(() => null);
      if (where === null && process.platform === 'linux') throw new RunHintError(`${shown} could not be read.`);
      if (where !== null)
        try {
          scanPublicationPath(where);
        } catch {
          throw new RunHintError(credentialRefusal);
        }
      // The file read is the one whose place was checked: a link or folder changed in between is refused.
      if (opened.dev !== target.dev || opened.ino !== target.ino || opened.dev !== stat.dev || opened.ino !== stat.ino)
        throw new RunHintError(`${shown} changed while it was being read. Try again.`);
      const buffer = Buffer.alloc(hintFileBytes + 1);
      let length = 0;
      for (;;) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
        if (length === buffer.length) break;
      }
      return buffer.subarray(0, length);
    } finally {
      await handle.close();
    }
  })().catch((error) => {
    if (error instanceof RunHintError) throw error;
    throw new RunHintError(`${shown} could not be read.`);
  });
  if (raw.byteLength > hintFileBytes) throw new RunHintError(tooLarge);
  const notText = `${shown} is not a text file. A hint file is plain text, such as .txt, .md, .tex or .lean; PDFs and other formats are not supported yet.`;
  if (raw.subarray(0, 5).toString('latin1') === '%PDF-' || raw.includes(0)) throw new RunHintError(notText);
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    throw new RunHintError(notText);
  }
  if (content.trim().length === 0) throw new RunHintError(`${shown} is empty.`);
  if (disallowedControl.test(content)) throw new RunHintError(notText);
  // The file's own name (a link's target's), so it is published, and screened, as what it is.
  const name = path.basename(real);
  if (bytes(name) > hintFileNameBytes || /[\p{Cc}\\/]/u.test(name) || name === '.' || name === '..')
    throw new RunHintError(`${shown} has a name that cannot be published. Rename the file and try again.`);
  const read = { name, content };
  // Reached through a link with another name: the content is also screened as a file of that name (a configuration
  // dotfile's bare values are credentials whatever its target is called).
  const given = path.basename(file);
  if (given !== name) linkedNames.set(read, given);
  return read;
}
/** A hint file's own name, when it was given through a link of another name. */
const linkedNames = new WeakMap<object, string>();

/** The hint `--hint` and `--hint-file` give; at least one is non-empty (the parser refuses empty values). */
export async function runHintFromOptions(
  options: { text: string | null; file: string | null },
  cwd: string
): Promise<RunHint> {
  const text = runHintText(options.text ?? '');
  const file = options.file === null ? null : await readRunHintFile(options.file, cwd);
  if (!text && !file) throw new RunHintError('The hint is empty.');
  return checked({ text, file });
}
/** The contract's own check, after the clearer ones above; whatever it still refuses is not sent. */
function checked(hint: RunHint): RunHint {
  if (!hintSchema.safeParse(hint).success)
    throw new RunHintError('The hint cannot be sent as given. Use plain text, or one text file.');
  return hint;
}

/**
 * The prompt's answer: nothing (Enter skips), a path to an existing file (its contents are sent as the hint file),
 * or text. A path to a folder or an unusable file is refused rather than sent as text.
 */
export async function runHintFromAnswer(answer: string, cwd: string): Promise<RunHint | null> {
  const value = answer.trim();
  if (!value) return null;
  // Only a single line can name a file; anything that is not an existing path is the hint itself. A path that cannot
  // be checked (a folder it cannot enter) is asked about again, never published as text in place of its file.
  if (!/[\r\n]/.test(value)) {
    const location = unquoted(value);
    const found = await fs.stat(expand(location, cwd)).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (notAPath(error)) return false;
        throw new RunHintError(`${value} could not be checked. Name a readable text file, or type the hint itself.`);
      }
    );
    if (found) return checked({ text: '', file: await readRunHintFile(location, cwd) });
    // A path that names nothing (a typo, a moved file) is asked about again, never published in place of its file.
    // Anything else, backslashes and quotes included (`\sum_k`, "try n = 2k"), is the hint exactly as typed.
    if (looksLikePath(value) || (location !== value && looksLikePath(location, true)))
      throw new RunHintError(`No file was found at ${location}. Name an existing text file, or type the hint itself.`);
  }
  return checked({ text: runHintText(value), file: null });
}

/**
 * A hint is published with the run, so it is screened as publication is: no saved provider key or session receipt,
 * and nothing that reads as a credential (an API key or token assignment, an authorization header).
 */
export async function screenRunHint(hint: RunHint, privateTexts: readonly string[]): Promise<void> {
  const scan = publicationScanner({ privateTexts, privateFileSha256: [] });
  // As publication checks a document: its text and code excerpts (configuration and JSON structure included), as
  // Markdown, and as an attachment of its own name (a configuration file's bare values are credentials; JSON records
  // after a preamble are read as records).
  const check = async (value: string, name: string) => {
    inspectPublicationMarkdown(value, scan);
    inspectPublicationTextExcerpt(value, name, scan);
    await inspectPublicationAttachment(name, new Blob([value]), scan);
  };
  try {
    if (hint.text) await check(hint.text, 'hint.txt');
    if (hint.file) {
      scanPublicationPath(hint.file.name);
      await check(hint.file.name, 'name.txt');
      await check(hint.file.content, hint.file.name);
      const linked = linkedNames.get(hint.file);
      if (linked !== undefined) await check(hint.file.content, linked);
    }
  } catch {
    throw new RunHintError(credentialRefusal);
  }
}

/** The end card's and journal's short description of a hint. */
export function runHintLabel(hint: RunHint): string {
  return hint.file ? (hint.text ? 'text and ' : '') + 'file ' + hint.file.name : 'text';
}
