// Client #41: what a running native session is doing, for the progress display only. The observer reads the same
// frames the adapter parses (Claude Code stream-json messages, Codex app-server notifications) and keeps counts and
// the latest observed action from allow-listed commands, file names and fetched domains. An optional status
// comes from the separate CH tool. Private reasoning and search queries never supply a public line. It never decides anything: it cannot stop, settle or alter a run,
// it persists nothing (the raw capture already holds every frame), and its own failures are swallowed.
import path from 'node:path';
import { declaredStatusSchema } from '@coldharvest/contracts/go-v2';
import { claudeSubmitTool, submitServerName } from '../launch/submit.ts';

export interface LiveProgress {
  /** Latest public line acknowledged by this execution’s CH status tool. */
  readonly declaredStatus?: string;
  readonly searches: number;
  readonly reads: number;
  readonly commands: number;
  readonly files: number;
  /** Output tokens observed so far (at least); null until the harness reports any. */
  readonly outputTokens: number | null;
  /** The latest action, as a short display phrase without paths, arguments or values. */
  readonly action: string | null;
}

const actionCells = 60;
/** Defence in depth beside the credential words: long opaque strings are never shown. */
const secretLike = /\b(?:sk|pk|rk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{8,}|\b[A-Za-z0-9+/_-]{32,}={0,2}/g;
const clip = (text: string, cells: number) => {
  const flat = text.replace(/\s+/g, ' ').replace(secretLike, '…').trim();
  const chars = [...flat];
  return chars.length > cells ? `${chars.slice(0, cells - 1).join('')}…` : flat;
};
const base = (file: string) => path.posix.basename(file.replace(/\/+$/, '')) || '…';
const sourceExtension =
  /\.(?:py|sage|sagews|jl|js|mjs|cjs|ts|mts|rb|pl|R|r|lean|sh|bash|m|gp|g|mag|cpp|cc|c|rs|go|java|hs|ml|f90|txt|json|md|csv|tex)$/;
/** Splits shell text on the given operators outside quotes; null when a quote is left open. */
function splitOutsideQuotes(text: string, operators: readonly string[]): string[] | null {
  const parts: string[] = [];
  let quote: string | null = null;
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"') {
        current += ch + (text[i + 1] ?? '');
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    const op = operators.find((candidate) => text.startsWith(candidate, i));
    if (op) {
      parts.push(current);
      current = '';
      i += op.length - 1;
      continue;
    }
    current += ch;
  }
  if (quote) return null;
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}
/** Whether shell text has an escape, substitution or heredoc outside quotes: then nothing is guessed from it. */
function uncertain(text: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\' || ch === '`' || (ch === '$' && text[i + 1] === '(') || (!quote && text.startsWith('<<', i)))
      return true;
    if (ch === '"') quote = quote ? null : '"';
    else if (ch === "'" && !quote) quote = "'";
  }
  return quote !== null;
}

const interpreters = new Set(['python', 'python3', 'node', 'sage', 'julia', 'ruby', 'perl', 'Rscript', 'lean', 'lake']);
const shells = new Set(['sh', 'bash', 'zsh', 'dash']);
/** Steps that only report or wait: the step before them is the one doing the work. */
const trivial = new Set(['echo', 'printf', 'true', 'false', 'exit', 'sleep', 'wait', 'date', 'tee', 'tail', 'head']);
/** Shell keywords that open or close a compound command; a step that is only one of them is no command. */
const openers = new Set(['do', 'then', 'else', 'elif', 'while', 'until', 'if', '{', '(']);
const closers = new Set(['done', 'fi', 'esac', '}', ')']);
/**
 * Per interpreter: short-option letters that introduce inline code (in any cluster, `-uc`, `-ne`), options known to
 * take no code so the script may follow them, and options whose next word is a value that is not code. Any other
 * option hides the operand.
 */
const interpreterOptions: Readonly<
  Record<string, { inline: string; flags: readonly string[]; values: readonly string[]; long: readonly string[] }>
> = {
  python: {
    inline: 'c',
    flags: ['-u', '-O', '-OO', '-B', '-s', '-S', '-E', '-q', '-I', '-P'],
    values: ['-W', '-X'],
    long: [],
  },
  node: {
    inline: 'ep',
    flags: ['--no-warnings'],
    values: ['--import', '--require', '-r'],
    long: ['--eval', '--print'],
  },
  julia: {
    inline: 'e',
    flags: ['-q', '--quiet'],
    values: ['-t', '--threads', '-p', '--procs'],
    long: ['--eval', '--print'],
  },
  perl: { inline: 'eE', flags: [], values: [], long: [] },
  ruby: { inline: 'e', flags: [], values: [], long: [] },
};
const optionsFor = (program: string) =>
  interpreterOptions[program.startsWith('python') ? 'python' : program] ?? {
    inline: 'ce',
    flags: [],
    values: [],
    long: ['--eval', '--command'],
  };
const plainProgram = /^[A-Za-z0-9._+-]{1,40}$/;
const systemProgram = /^(?:\/usr\/(?:local\/)?s?bin|\/s?bin|\/opt\/homebrew\/bin)\/[^/]+$/;
const plainScript = /^[A-Za-z0-9._+-]{1,80}$/;
/** Whether a `#` at `i` starts a shell comment: at the start of a word (line start, space or an operator). */
const commentAt = (text: string, i: number) => text[i] === '#' && (i === 0 || /[\s;&|()]/.test(text[i - 1]!));
/** Whether index `at` of shell text is in code: outside every quote and every `#` comment. */
function unquotedAt(text: string, at: number): boolean {
  let quote: string | null = null;
  for (let i = 0; i < at; i++) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') quote = null;
    } else if (commentAt(text, i)) {
      const end = text.indexOf('\n', i);
      if (end < 0 || end >= at) return false;
      i = end;
    } else if (ch === '"' || ch === "'") quote = ch;
  }
  return quote === null;
}
/**
 * Leading wrappers that run the program after them, in forms known not to hide a value: `nohup`, `time`, `env` with
 * assignments only, `nice -n N`, `timeout N` or `timeout -s SIGNAL N`, `stdbuf -oL`, `uv run`/`poetry run`/`pipenv
 * run` without options. Null for any other wrapper option: its value could be taken for the program.
 */
function unwrap(words: string[]): string[] | null {
  let rest = words;
  for (let guard = 0; guard < 6 && rest.length; guard++) {
    const program = base(rest[0]!);
    if (program === 'nohup' || program === 'time' || program === 'env') rest = rest.slice(1);
    else if (program === 'nice' && rest[1] === '-n' && /^-?\d+$/.test(rest[2] ?? '')) rest = rest.slice(3);
    else if (program === 'nice' && !rest[1]?.startsWith('-')) rest = rest.slice(1);
    else if (program === 'timeout') {
      let i = 1;
      if (rest[i] === '-s' && /^[A-Z0-9]+$/.test(rest[i + 1] ?? '')) i += 2;
      if (!/^\d+(?:\.\d+)?[smhd]?$/.test(rest[i] ?? '')) return null;
      rest = rest.slice(i + 1);
    } else if (program === 'stdbuf') {
      let i = 1;
      while (/^-[ioe][0L]$/.test(rest[i] ?? '')) i++;
      rest = rest.slice(i);
    } else if ((program === 'uv' || program === 'poetry' || program === 'pipenv') && rest[1] === 'run') {
      rest = rest.slice(rest[2] === '--' ? 3 : 2);
    } else break;
    if (rest[0]?.startsWith('-')) return null;
  }
  if (rest[0] && ['command', 'exec', 'builtin', 'xargs', 'sudo', 'su', 'parallel'].includes(base(rest[0]))) return null;
  return rest;
}
// Stand-ins for heredocs taken out of a command: a control character no shell command written as text holds.
const writeMark = '\u0001W';
const inputMark = '\u0001INPUT';
/** `#` comments outside quotes (at a line start or after a space) removed; quotes inside them never count. */
function withoutComments(text: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === '\\') {
        out += ch + (text[i + 1] ?? '');
        i++;
        continue;
      }
      if (ch === '"') quote = null;
    } else if (commentAt(text, i)) {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    } else if (ch === '"' || ch === "'") quote = ch;
    out += ch;
  }
  return out;
}
export interface CommandDescription {
  /** The display phrase. */
  readonly action: string;
  /** Files the command writes through a heredoc, as written (for counting distinct files; never displayed). */
  readonly written: readonly string[];
}
const budgetReaders = new Set(['cat', 'jq', 'head', 'tail', 'less', 'more']);
const budgetReference = /^\$\{?COLDHARVEST_BUDGET_STATUS\}?$/;
const unquote = (word: string) => word.replace(/^(["'])([\s\S]*)\1$/, '$2');
/**
 * One shell command as a display phrase. Allow-listed only: a plain program name, and for an interpreter the file it
 * runs when that is its first operand after known-safe options and a plain source file name. Inline code, module
 * runs, other arguments, values and anything parsed with uncertainty (escapes, substitutions, heredocs) are never shown.
 * Of several steps, the last one doing work is shown; a heredoc write, then a budget read, only when nothing else is.
 */
export function describeCommandDetail(command: string, depth = 0): CommandDescription {
  const generic = (written: readonly string[] = []) => ({ action: 'running a command', written });
  let text = command.trim();
  // A command run through a shell wrapper (`bash -lc "…"`, `/usr/local/bin/bash -ic '…'`) is the model's own command.
  // Only a wrapper whose quoted command is its last word: trailing arguments are values, never parsed as commands.
  const wrapped =
    /^(?:\S*\/)?(?:ba|z|da)?sh\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*c[A-Za-z]*\s+(?:"((?:[^"\\]|\\[\s\S])*)"|'([^']*)')\s*$/.exec(
      text
    );
  if (wrapped) text = wrapped[1] !== undefined ? wrapped[1].replace(/\\(["\\$`])/g, '$1') : wrapped[2]!;
  // A very long command is not parsed further than its start; anything cut off is uncertain.
  if (text.length > 16384) text = `${text.slice(0, 16384)} <<`;
  // A heredoc into a file (`cat > f <<EOF`, `cat <<EOF > f`, quoted or not) is a step of its own that writes it.
  // Terminators follow bash: the delimiter alone on its line, with leading tabs only after `<<-`. Heredocs are taken
  // one at a time from the left, so quotes in a body already taken never affect a later header.
  const written: string[] = [];
  /** The index of one of this command's heredoc write stand-ins, or null for any other word. */
  const writeIndex = (word: string | undefined) => {
    const match = word === undefined ? null : /^\u0001W(\d+)$/.exec(word);
    const index = match ? Number(match[1]) : null;
    return index !== null && index < written.length ? index : null;
  };
  const target = String.raw`('[^'\n]+'|"[^"\n]+"|[^\s<>;&|'"]+)`;
  const delimiter = String.raw`(['"]?)([A-Za-z_][A-Za-z0-9_]*)`;
  // After the delimiter (and its closing quote): a space, an operator or the end of the line, never more name.
  const after = String.raw`(?=[\s;&|<>)]|$)`;
  // A body (possibly empty) and its terminator: the delimiter group `ref`, alone on its line.
  const body = (dash: boolean, ref: number) => `\\n(?:[\\s\\S]*?\\n)??${dash ? '\\t*' : ''}\\${ref}(?=\\n|$)`;
  const forms = [false, true].flatMap((dash) => {
    const op = dash ? '<<-' : String.raw`<<(?!-)`;
    return [
      // cat > file <<EOF …: groups 1 file, 2 quote, 3 delimiter, 4 rest of the header line.
      {
        re: new RegExp(
          String.raw`(?<![^\s;&|(])(?:[^\s;&|()]*\/)?cat\s*>{1,2}\s*${target}\s*${op}\s*${delimiter}\2${after}([^\n]*)${body(dash, 3)}`
        ),
        file: 1,
        rest: 4,
      },
      // cat <<EOF > file …: groups 1 quote, 2 delimiter, 3 file, 4 rest.
      {
        re: new RegExp(
          String.raw`(?<![^\s;&|(])(?:[^\s;&|()]*\/)?cat\s*${op}\s*${delimiter}\1${after}\s*>{1,2}\s*${target}([^\n]*)${body(dash, 2)}`
        ),
        file: 3,
        rest: 4,
      },
      // Any other heredoc: its body is the command's input. Groups 1 quote, 2 delimiter, 3 rest.
      { re: new RegExp(String.raw`${op}\s*${delimiter}\1${after}([^\n]*)${body(dash, 2)}`), file: 0, rest: 3 },
    ];
  });
  for (let guard = 0; guard < 256; guard++) {
    let earliest: { match: RegExpExecArray; form: (typeof forms)[number] } | null = null;
    for (const form of forms) {
      const re = new RegExp(form.re.source, 'g');
      for (let match = re.exec(text); match; match = re.exec(text)) {
        if (unquotedAt(text, match.index)) {
          if (!earliest || match.index < earliest.match.index) earliest = { match, form };
          break;
        }
        // A header inside quotes is not one; a real one may start inside the span that match took.
        re.lastIndex = match.index + 1;
      }
    }
    if (!earliest) break;
    const { match, form } = earliest;
    // What follows the header on its line stays with it: a redirection belongs to the step, a separator starts the next.
    const rest = match[form.rest] ?? '';
    let replacement: string;
    if (form.file) {
      written.push(unquote(match[form.file]!));
      replacement = `\n${writeMark}${written.length - 1} ${rest}\n`;
    } else replacement = ` ${inputMark} ${rest}`;
    text = text.slice(0, match.index) + replacement + text.slice(match.index + match[0].length);
  }
  text = withoutComments(text);
  if (uncertain(text)) return generic(written);
  // Redirections that name a descriptor (`2>&1`, `&>`) are not the background operator.
  text = text.replace(/\d*>&\d*-?|&>>?/g, ' > ');
  const steps = splitOutsideQuotes(text, ['&&', '||', ';', '\n', '&'])?.filter(
    (segment) => !/^(?:cd|export|set|source|\.|for|case|function)(?:\s|$)/.test(segment)
  );
  if (!steps) return generic(written);
  const parsedSteps = steps
    .map(
      (step) =>
        splitOutsideQuotes(step, ['|'])?.map((stage) => {
          const words = splitOutsideQuotes(stage, [' ', '\t'])?.filter(
            (word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)
          );
          if (!words) return null;
          let start = 0;
          while (start < words.length && openers.has(words[start]!)) start++;
          return unwrap(words.slice(start).map(unquote));
        }) ?? null
    )
    .filter(
      (stages) =>
        stages === null || stages.some((words) => words === null || (words.length > 0 && !closers.has(words[0]!)))
    );
  if (parsedSteps.some((stages) => stages === null || stages.some((words) => words === null))) return generic(written);
  const programOf = (words: string[]) => (words[0] ? base(words[0]) : null);
  type Kind = 'work' | 'write' | 'budget' | 'trivial';
  const kindOf = (stages: (string[] | null)[]): Kind => {
    // A heredoc write, even piped onward (`cat > f <<EOF | tee log`).
    if (writeIndex(stages[0]?.[0]) !== null) return 'write';
    // Reading the status file itself, not a command that merely names it.
    if (
      stages.some(
        (words) => budgetReaders.has(programOf(words!) ?? '') && words!.slice(1).some((w) => budgetReference.test(w))
      )
    )
      return 'budget';
    return stages.every((words) => trivial.has(programOf(words!) ?? '')) ? 'trivial' : 'work';
  };
  const kinds = parsedSteps.map((stages) => kindOf(stages!));
  const pick = (kind: Kind) => {
    for (let i = kinds.length - 1; i >= 0; i--) if (kinds[i] === kind) return i;
    return -1;
  };
  const chosen = [pick('work'), pick('write'), pick('budget'), parsedSteps.length - 1].find((i) => i >= 0);
  if (chosen === undefined) return { action: 'running a command', written };
  if (kinds[chosen] === 'budget') return { action: 'checking its budget', written };
  if (kinds[chosen] === 'write') {
    return { action: `writing ${shownFile(written[writeIndex(parsedSteps[chosen]![0]![0])!]!, 'a file')}`, written };
  }
  const step = parsedSteps[chosen]!;
  const words =
    step.find((stage) => {
      const program = programOf(stage!);
      return !!program && (interpreters.has(program) || shells.has(program));
    }) ??
    step.find((stage) => !trivial.has(programOf(stage!) ?? '')) ??
    step[0];
  const program = programOf(words ?? []);
  if (!program) return generic(written);
  if (!plainProgram.test(program)) return generic(written);
  if (!interpreters.has(program) && !shells.has(program)) {
    // A program run by a path outside the system's directories may be one the model made and named: its name is shown
    // only under the file-name rule.
    const named = words![0]!;
    if (named.includes('/') && !systemProgram.test(named) && shownFile(named, '') === '')
      return { action: 'running a program', written };
    return { action: `running ${program}`, written };
  }
  // An interpreter: known-safe options, then its script. Inline code, a module or any other option hides the operand.
  const options = optionsFor(program);
  const rest = words!.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    const inline = { action: `running ${program} inline`, written };
    if (word === '-' || word === inputMark || word.startsWith('<')) return inline;
    if (options.long.some((option) => word === option || word.startsWith(`${option}=`))) return inline;
    if (/^-[A-Za-z]+$/.test(word) && [...word.slice(1)].some((letter) => options.inline.includes(letter)))
      return inline;
    if (word === '-m') return { action: `running ${program} -m`, written };
    if (options.values.includes(word)) {
      i++;
      continue;
    }
    if (options.flags.includes(word)) continue;
    if (word.startsWith('-')) return { action: `running ${program}`, written };
    const script = base(word);
    // The guarded diagnostic runs the command after its `--`: that command is the work.
    const guarded = rest.indexOf('--', i + 1);
    if (script === 'diagnostic.py' && guarded >= 0 && depth === 0) {
      // The guarded words are re-quoted, so code inside a quoted argument stays one argument when parsed again.
      const quoted = rest
        .slice(guarded + 1)
        .map((word) =>
          /^[A-Za-z0-9._/:=@%+,-]+$/.test(word)
            ? word
            : !word.includes("'")
              ? `'${word}'`
              : !/["$`\\]/.test(word)
                ? `"${word}"`
                : `'${word.replace(/'/g, "'\\''")}'`
        );
      const inner = describeCommandDetail(quoted.join(' '), depth + 1);
      return { action: inner.action, written: [...written, ...inner.written] };
    }
    return {
      action:
        plainScript.test(script) && sourceExtension.test(script)
          ? `running ${program} ${script}`
          : `running ${program}`,
      written,
    };
  }
  return { action: `running ${program}`, written };
}
/** The display phrase of `describeCommandDetail`. */
export function describeCommand(command: string): string | null {
  return command.trim() ? describeCommandDetail(command).action : null;
}
const domain = (url: unknown) => {
  if (typeof url !== 'string') return null;
  try {
    return new URL(url).hostname.replace(/^www\./, '') || null;
  } catch {
    return null;
  }
};
/**
 * A file named by a file tool or a heredoc write. The model chooses the name, so it is shown only when it is a plain
 * source-like name; anything else is just "a file".
 */
const shownFile = (file: unknown, otherwise: string) => {
  if (typeof file !== 'string') return otherwise;
  const name = base(file);
  return plainScript.test(name) && sourceExtension.test(name) ? name : otherwise;
};
/** The CH server's `submit` as a raw Codex function call, in exactly the adapter's R6 forms; never its arguments. */
const isSubmit = (name: unknown, namespace: unknown) =>
  name === `mcp__${submitServerName}__submit` ||
  (name === 'submit' &&
    [submitServerName, `mcp__${submitServerName}`, `mcp__${submitServerName}__`].includes(namespace as string));
const record = (value: unknown): Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {};
const parseArguments = (value: unknown) => {
  if (typeof value !== 'string') return record(value);
  try {
    return record(JSON.parse(value));
  } catch {
    return {};
  }
};

export class LiveProgressObserver {
  private searches = 0;
  private reads = 0;
  private commands = 0;
  private readonly files = new Set<string>();
  private unnamedFiles = 0;
  private readonly seen = new Set<string>();
  private readonly messageOutput = new Map<string, number>();
  private codexOutput: number | null = null;
  // The Claude message being streamed: its final output count arrives in its message_delta.
  private streaming: string | null = null;
  private action: string | null = null;
  private declaredStatus?: string;
  /** Only a successful response of the named CH status tool reaches this boundary. */
  status(content: unknown): void {
    if (this.closed || !Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text') return;
    const parsed = declaredStatusSchema.safeParse({ line: content[0].text });
    if (!parsed.success || parsed.data.line === this.declaredStatus) return;
    const first = this.declaredStatus === undefined;
    this.declaredStatus = parsed.data.line;
    if (first) this.flush();
    else
      this.guard(() => {
        this.pending = true;
      });
  }
  private last = Number.NEGATIVE_INFINITY;
  private pending = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private readonly emit: (progress: LiveProgress) => void;
  private readonly now: () => number;
  private readonly intervalMs: number;
  constructor(emit: (progress: LiveProgress) => void, now: () => number = Date.now, intervalMs = 1000) {
    this.emit = emit;
    this.now = now;
    this.intervalMs = intervalMs;
  }

  snapshot(): LiveProgress {
    const claude = [...this.messageOutput.values()];
    const outputTokens = claude.length ? claude.reduce((sum, n) => sum + n, 0) : this.codexOutput;
    return {
      searches: this.searches,
      reads: this.reads,
      commands: this.commands,
      files: this.files.size + this.unnamedFiles,
      outputTokens,
      action: this.action,
      ...(this.declaredStatus ? { declaredStatus: this.declaredStatus } : {}),
    };
  }

  /** The session ended: nothing more is sent, including a change still held back. */
  close(): void {
    this.closed = true;
    this.pending = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** A Claude Code stream-json message, as the adapter received it. */
  claude(value: unknown): void {
    this.guard(() => {
      const message = record(value);
      if (message.parent_tool_use_id) return;
      if (message.type === 'assistant') {
        const assistant = record(message.message);
        this.usage(typeof assistant.id === 'string' ? assistant.id : null, assistant.usage);
        for (const block of Array.isArray(assistant.content) ? assistant.content : []) {
          const b = record(block);
          if (b.type !== 'tool_use' || typeof b.id !== 'string' || this.seen.has(b.id)) continue;
          this.seen.add(b.id);
          const input = record(b.input);
          if (b.name === 'WebSearch') this.searched(input.query);
          else if (b.name === 'WebFetch') this.read(input.url);
          else if (b.name === 'Bash') this.ran(input.command);
          else if (b.name === 'Write' || b.name === 'Edit' || b.name === 'MultiEdit') {
            // Distinct files: several edits of one file count once.
            if (typeof input.file_path === 'string') this.files.add(input.file_path);
            else this.unnamedFiles++;
            const file = shownFile(input.file_path, 'a file');
            this.act(`${b.name === 'Write' ? 'writing' : 'editing'} ${file}`);
          } else if (b.name === claudeSubmitTool) this.act('submitting the answer');
        }
      } else if (message.type === 'stream_event') {
        const event = record(message.event);
        if (event.type === 'message_start') {
          const started = record(event.message);
          this.streaming = typeof started.id === 'string' ? started.id : null;
          this.usage(this.streaming, started.usage);
        } else if (event.type === 'message_delta') this.usage(this.streaming, event.usage);
      }
    });
  }

  /** A Codex app-server notification, as the adapter received it. */
  codex(method: string, params: Record<string, any>): void {
    this.guard(() => {
      if (method === 'thread/tokenUsage/updated') {
        const output = record(record(params.tokenUsage).total).outputTokens;
        if (Number.isSafeInteger(output) && output >= 0 && output !== this.codexOutput) {
          this.codexOutput = output;
          this.pending = true;
        }
        return;
      }
      const item = record(params.item);
      // A raw command call can arrive without its companion item; both name the same call.
      if (method === 'rawResponseItem/completed') {
        // A direct submit call (no `exec`): the CH server's `submit`, by its fixed name. Its arguments are not read.
        if (item.type === 'function_call' && isSubmit(item.name, item.namespace)) this.act('submitting the answer');
        if (
          item.type === 'function_call' &&
          item.name === 'exec_command' &&
          [undefined, 'functions'].includes(item.namespace) &&
          typeof item.call_id === 'string'
        ) {
          const key = `command:${item.call_id}`;
          if (this.seen.has(key)) return;
          this.seen.add(key);
          this.ran(parseArguments(item.arguments).cmd);
        }
        return;
      }
      if (method !== 'item/started' && method !== 'item/completed') return;
      if (item.type === 'reasoning') {
        // Reasoning is free text from the model and is never shown.
      } else if (
        item.type === 'mcpToolCall' &&
        method === 'item/started' &&
        item.server === submitServerName &&
        item.tool === 'submit'
      ) {
        this.act('submitting the answer');
      } else if (item.type === 'commandExecution' && method === 'item/started' && typeof item.id === 'string') {
        const key = `command:${item.id}`;
        if (this.seen.has(key)) return;
        this.seen.add(key);
        this.ran(item.command);
      } else if (item.type === 'fileChange' && method === 'item/started' && typeof item.id === 'string') {
        const key = `file:${item.id}`;
        if (this.seen.has(key)) return;
        this.seen.add(key);
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const paths = changes
          .map((change: unknown) => record(change).path)
          .filter((p: unknown) => typeof p === 'string');
        if (paths.length) for (const changed of paths) this.files.add(changed);
        else this.unnamedFiles++;
        const first = record(changes[0]).path;
        this.act(`editing ${shownFile(first, changes.length > 1 ? 'files' : 'a file')}`);
      } else if (item.type === 'webSearch' && method === 'item/completed' && typeof item.id === 'string') {
        // The kind of call arrives when the item completes: a search, or a page opened, searched in or clicked.
        const key = `web:${item.id}`;
        if (this.seen.has(key)) return;
        this.seen.add(key);
        const action = record(item.action);
        if (action.type === 'search' || (action.type === undefined && item.query)) {
          const queries = Array.isArray(action.queries) ? action.queries : [];
          this.searched(item.query || action.query || queries[0]);
        } else this.read(action.url);
      }
    });
  }

  private usage(id: string | null, value: unknown) {
    const output = record(value).output_tokens;
    if (id && Number.isSafeInteger(output) && output > (this.messageOutput.get(id) ?? -1)) {
      this.messageOutput.set(id, output);
      this.pending = true;
    }
  }
  private act(action: string) {
    this.action = clip(action, actionCells);
    this.pending = true;
  }
  private searched(_query: unknown) {
    this.searches++;
    // A query is free text from the model and is never shown.
    this.act('searching');
  }
  private read(url: unknown) {
    this.reads++;
    this.act(`reading ${domain(url) ?? 'a page'}`);
  }
  private ran(command: unknown) {
    this.commands++;
    if (typeof command !== 'string') {
      this.act('running a command');
      return;
    }
    const { action, written } = describeCommandDetail(command);
    // A file written by a shell heredoc is a file written, like one written by a file tool, counted by its path.
    for (const file of written) this.files.add(file);
    this.act(action);
  }

  private guard(observe: () => void) {
    if (this.closed) return;
    try {
      observe();
      if (!this.pending) return;
      const wait = this.intervalMs - (this.now() - this.last);
      if (wait <= 0) this.flush();
      // A change held back by the interval is sent when it ends, even if no other frame arrives meanwhile (a long
      // command runs with no frames at all).
      else if (!this.timer) {
        this.timer = setTimeout(() => {
          this.timer = null;
          if (this.pending && !this.closed) this.flush();
        }, wait);
        this.timer.unref?.();
      }
    } catch {
      // Display only: a frame this observer cannot read changes nothing about the run.
    }
  }
  private flush() {
    this.pending = false;
    this.last = this.now();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    try {
      this.emit(this.snapshot());
    } catch {
      // A display failure stays with the display.
    }
  }
}
