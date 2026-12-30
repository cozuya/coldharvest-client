// Command-line parsing only: no terminal, filesystem, or network access happens here.
import type { CheckDefaults } from './launch/after-solve.ts';
import { parseProblemRef, transportLimits, type problemRefSchema } from '@coldharvest/contracts/go-v1';
import { idSchema, maxRunSlot, subfieldKeySchema } from '@coldharvest/contracts/go-v2';
import type { z } from 'zod';
import { pageRanges, type PageRange, type PaperFile } from './launch/supplied-paper.ts';
import { isVerificationPrefix } from './launch/verification-selector.ts';
import { displayToken } from './text.ts';

export type AliasAction = 'install' | 'remove' | 'status';
export type CommandProvider = 'openai' | 'anthropic';
export type ProblemRef = z.infer<typeof problemRefSchema>;

export type Command =
  | { readonly kind: 'welcome' }
  | { readonly kind: 'help' }
  | { readonly kind: 'version' }
  | { readonly kind: 'logout' }
  | { readonly kind: 'update' }
  // #179: `--recheck` (not in the help) probes the plan's preferred models again even where a probe found them.
  | { readonly kind: 'setup'; readonly recheck?: true }
  // #192 W8, for a sign-in without a terminal: `--no-wait` issues the browser sign-in, prints its link and code, keeps
  // it pending and exits; a later plain `login` finishes it. `--json` (with it) prints that hand-off as one line.
  | { readonly kind: 'login'; readonly noWait?: true; readonly json?: true }
  // `path` is exactly what the user supplied; resolving it against the invocation cwd is separate.
  // `workTypes`, `fields` and `subfields` are a one-off selection for this attempt (`--work-type KEY`,
  // `--field KEY`, `--subfield DISCIPLINE.SLUG`, each repeatable); a list is present only when its option was given.
  | {
      readonly kind: 'go';
      readonly path: string | null;
      readonly workTypes?: readonly string[];
      readonly fields?: readonly string[];
      // #189 (go-v2.58): a subfield narrows its discipline to the subfields named; other disciplines count whole.
      readonly subfields?: readonly string[];
      // `--choose`: after the ranking, ask which candidate to start (Start / Show other candidates) instead of
      // starting the top pick at once.
      readonly choose?: true;
      // #192 (W5), for a run without a terminal: `--yes` fills missing setup with stated defaults (it never accepts
      // terms, installs or signs in); `--accept-terms` accepts the guest notice it prints in full; `--json` ends with
      // one machine-readable summary on stdout, the human progress going to stderr.
      readonly yes?: true;
      readonly acceptTerms?: true;
      readonly json?: true;
      // `--provider NAME` (repeatable): the providers the person chose, for a setup that has none saved; `--yes` never
      // chooses one by itself. go-v2.63: naming some of the saved providers uses only those, for this run.
      readonly providers?: readonly CommandProvider[];
      readonly afterSolve?: CheckDefaults;
      // go-v2.78: `--slot N` (2-32): the owner's GO in a numbered slot, beside the attempt in the default slot.
      readonly slot?: number;
    }
  // A new attempt on one existing catalog target (number or canonical ID), never a search. `fresh` asks for
  // an attempt that is given none of the earlier attempts' findings.
  | {
      readonly kind: 'run';
      readonly problem: ProblemRef;
      readonly fresh: boolean;
      readonly slot?: number;
      /** Answers Yes to "Run anyway?" after the preview's warnings, as a terminal would be asked. */
      readonly yes?: true;
      // go-v2.46: a human hint given on the command line, published with the run (text, a file path, or both).
      readonly hint?: { readonly text: string | null; readonly file: string | null };
      // go-v2.63: `--provider NAME` (repeatable): use only these of the saved providers, for this run.
      readonly providers?: readonly CommandProvider[];
      readonly afterSolve?: CheckDefaults;
    }
  // go-v1.7: describe a problem in your own words; the text comes only from the interactive editor.
  | { readonly kind: 'target' }
  /** U1c: `--now` resumes a usage pause before the provider's stated reset. */
  | { readonly kind: 'resume'; readonly now?: true; readonly slot?: number }
  | { readonly kind: 'close'; readonly slot?: number }
  // #57 R7c: runs a trivial task on each subscription route of the latest plan. It calls the providers.
  | { readonly kind: 'helpers'; readonly subfield?: string }
  | { readonly kind: 'check'; readonly novelty?: true; readonly verify?: true; readonly publish?: true }
  | {
      readonly kind: 'novelty' | 'verify';
      readonly selector: string | null;
      readonly yes: boolean;
      readonly formalizer?: CommandProvider;
      readonly doi?: string;
      /**
       * `novelty --update`: the person's own copies of papers earlier checks could not read, as named here (paths from
       * the working directory); empty when they are asked for.
       */
      readonly update?: readonly PaperFile[];
      /** `novelty --hide TEXT` (repeatable): masked in the person's copies before a provider is given them. */
      readonly hide?: readonly string[];
      // go-v2.63: `verify --provider NAME` (repeatable): use only these of the saved providers, for this check.
      readonly providers?: readonly CommandProvider[];
      /**
       * #192 W8b (go-v2.61): `verify --proof FILE.lean` (twice): a finished formalization the person supplies, its main
       * Lean file and its Verification.lean, as given (paths from the working directory). No model drafts or proves it.
       */
      readonly proof?: readonly string[];
      /** #192 W8b: the main declaration of a supplied proof, when not its main file's last top-level theorem. */
      readonly declaration?: string;
      /** `verify --citations FILE.json`: the published theorems a supplied proof assumes, by the premises they supply. */
      readonly citations?: string;
      /** go-v2.66: `verify --hint` / `--hint-file`: a public hint the proof rounds read (text, a file path, or both). */
      readonly hint?: { readonly text: string | null; readonly file: string | null };
      /** #179: `verify <one own attempt> --again`: a full new check even though the last one passed. */
      readonly again?: true;
    }
  | {
      readonly kind: 'publish';
      readonly all?: boolean;
      readonly draftAttemptId?: string;
      /** `publish <CH-N, attempt ID or prefix>`: only that target's attempts, published ones included. */
      readonly selector?: string;
      readonly formalizer?: CommandProvider;
    }
  // #67 H03: writes, or rebuilds, the latest attempt's results folder from the service's public artifacts.
  | { readonly kind: 'sync'; readonly path: string | null; readonly attemptId?: string; readonly relocate?: true }
  | { readonly kind: 'seed'; readonly count: number }
  // R2 (go-v2.36): hidden `admin recritique <result revision ID>`, one more critique of a stored result.
  | { readonly kind: 'recritique'; readonly resultRevisionId: string }
  | { readonly kind: 'alias'; readonly action: AliasAction };

export type ParseResult =
  | { readonly ok: true; readonly command: Command }
  | { readonly ok: false; readonly message: string };

const HELP_FLAGS = new Set(['--help', '-h']);
const VERSION_FLAGS = new Set(['--version', '-v']);
const ALIAS_ACTIONS: ReadonlySet<string> = new Set<AliasAction>(['install', 'remove', 'status']);
/** Every command name; also what the help and usage tests walk. */
export const COMMANDS: ReadonlySet<string> = new Set([
  'login',
  'go',
  'alias',
  'setup',
  'logout',
  'update',
  'resume',
  'close',
  'check',
  'helpers',
  'novelty',
  'seed',
  'admin',
  'sync',
  'verify',
  'publish',
  'run',
  'target',
]);

const ok = (command: Command): ParseResult => ({ ok: true, command });
const fail = (message: string): ParseResult => ({ ok: false, message });

interface Operands {
  readonly positionals: readonly string[];
  readonly path: string | null;
  readonly help: boolean;
  readonly fresh: boolean;
  readonly all: boolean;
  readonly yes: boolean;
  readonly afterSolve: CheckDefaults;
  readonly novelty: boolean;
  readonly verify: boolean;
  readonly publish: boolean;
  readonly relocate: boolean;
  readonly recheck: boolean;
  readonly choose: boolean;
  readonly now: boolean;
  readonly slot?: number;
  readonly attemptId?: string;
  readonly json: boolean;
  readonly acceptTerms: boolean;
  readonly noWait: boolean;
  readonly providers: readonly CommandProvider[];
  readonly formalizer?: CommandProvider;
  readonly doi?: string;
  readonly update?: readonly PaperFile[];
  readonly hide?: readonly string[];
  readonly workTypes: readonly string[];
  readonly fields: readonly string[];
  readonly subfields: readonly string[];
  readonly hint: string | null;
  readonly hintFile: string | null;
  readonly proof: readonly string[];
  readonly declaration: string | null;
  readonly citations: string | null;
  readonly again: boolean;
}
const paperWithoutFile = 'Each --paper needs your PDF of it: --paper <address or DOI> --file <path>.';
/** The most papers one check's public record names (the contract's). */
const updatePapers = 6;
/** The most texts `--hide` takes, and the longest one. */
const hiddenTexts = 20;
const hiddenLength = 200;
/** The most keys one selection may name, and a key's longest length, in the research contract. */
const SELECTION_KEYS = 100;
const SELECTION_KEY_LENGTH = 200;

// Splits a command's arguments into positionals and the options it accepts. `--` ends option
// parsing so a path such as `-results` stays usable. A lone `-` is an ordinary positional.
function operands(
  command: string,
  args: readonly string[],
  {
    acceptsPath,
    acceptsFresh,
    acceptsSelection = false,
  }: { acceptsPath: boolean; acceptsFresh: boolean; acceptsSelection?: boolean }
) {
  const selection = { '--work-type': new Set<string>(), '--field': new Set<string>(), '--subfield': new Set<string>() };
  const positionals: string[] = [];
  let path: string | null = null;
  let help = false;
  let fresh = false;
  let all = false;
  let yes = false;
  let formalizer: CommandProvider | undefined;
  let doi: string | undefined;
  const afterSolve: CheckDefaults = {};
  let novelty = false;
  let verify = false;
  let publish = false;
  let relocate = false;
  let recheck = false;
  let choose = false;
  let now = false;
  let slot: number | undefined;
  let attemptId: string | undefined;
  let json = false;
  let acceptTerms = false;
  let noWait = false;
  const providers = new Set<CommandProvider>();
  let hint: string | null = null;
  let hintFile: string | null = null;
  const proof: string[] = [];
  let declaration: string | null = null;
  let citations: string | null = null;
  let again = false;
  let update = false;
  const hide: string[] = [];
  const papers: { paper: string; file?: string; pages?: readonly PageRange[] }[] = [];
  let optionsEnded = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (optionsEnded || arg === '-' || !arg.startsWith('-')) {
      positionals.push(arg);
    } else if (arg === '--') {
      optionsEnded = true;
    } else if (HELP_FLAGS.has(arg)) {
      help = true;
    } else if (
      (command === 'novelty' || command === 'verify' || command === 'publish') &&
      (arg === '--formalizer' || arg.startsWith('--formalizer='))
    ) {
      if (formalizer) return `The ${command} command accepts --formalizer only once.`;
      const provider = arg === '--formalizer' ? args[++i] : arg.slice('--formalizer='.length);
      if (provider !== 'openai' && provider !== 'anthropic') return '--formalizer requires openai or anthropic.';
      formalizer = provider;
    } else if (command === 'novelty' && (arg === '--doi' || arg.startsWith('--doi='))) {
      if (doi) return 'The novelty command accepts --doi only once.';
      const value = arg === '--doi' ? args[++i] : arg.slice('--doi='.length);
      // Accept a bare public identifier. Never forward an arbitrary URL, query string or fragment.
      if (
        !value ||
        value.length > 200 ||
        !/^10\.\d{4,9}\/[a-zA-Z0-9._:;()<>/-]+$/u.test(value) ||
        value.split('/').some((part) => !part || part === '.' || part === '..')
      )
        return '--doi needs a bare public paper identifier such as 10.1234/example.1. Quote identifiers containing punctuation.';
      doi = value;
    } else if (command === 'novelty' && arg === '--update') {
      if (update) return 'The novelty command accepts --update only once.';
      update = true;
    } else if (command === 'novelty' && (arg === '--paper' || arg.startsWith('--paper='))) {
      if (papers.length && papers.at(-1)!.file === undefined) return paperWithoutFile;
      const value = (arg === '--paper' ? args[++i] : arg.slice('--paper='.length))?.trim();
      if (
        !value ||
        value.length > 2048 ||
        !(/^(?:doi:\s*)?10\.\d{4,9}\/\S+$/iu.test(value) || (/^https?:\/\/\S+$/iu.test(value) && URL.canParse(value)))
      )
        return '--paper needs the address or DOI of a paper an earlier check could not read, such as 10.1234/example.1.';
      papers.push({ paper: value });
    } else if (command === 'novelty' && (arg === '--file' || arg.startsWith('--file='))) {
      const value = arg === '--file' ? args[++i] : arg.slice('--file='.length);
      const last = papers.at(-1);
      if (!last || last.file !== undefined) return '--file goes right after the --paper it is a copy of.';
      if (!value?.trim() || (arg === '--file' && value.startsWith('--'))) return '--file needs the path of a PDF.';
      last.file = value;
    } else if (command === 'novelty' && (arg === '--pages' || arg.startsWith('--pages='))) {
      const last = papers.at(-1);
      if (!last?.file || last.pages) return '--pages goes right after the --file it is for.';
      const value = arg === '--pages' ? args[++i] : arg.slice('--pages='.length);
      const pages = pageRanges(value ?? '');
      if (!pages) return '--pages needs page numbers such as 40-62, or 3,40-62, counted from the PDF’s first page.';
      last.pages = pages;
    } else if (command === 'novelty' && (arg === '--hide' || arg.startsWith('--hide='))) {
      const value = (arg === '--hide' ? args[++i] : arg.slice('--hide='.length))?.trim();
      // One letter stands on every page of a paper, as a variable of its own.
      if (!value || (arg === '--hide' && value.startsWith('--')) || (value.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 2)
        return '--hide needs the text to take out of your copy, such as a name: at least two letters or digits.';
      if (value.length > hiddenLength) return `--hide takes at most ${hiddenLength} characters at a time.`;
      if (hide.length === hiddenTexts) return `The novelty command accepts --hide at most ${hiddenTexts} times.`;
      if (!hide.includes(value)) hide.push(value);
    } else if (
      (command === 'novelty' || command === 'verify' || command === 'run' || command === 'go') &&
      arg === '--yes'
    ) {
      if (yes) return 'The ' + command + ' command accepts --yes only once.';
      yes = true;
    } else if (command === 'publish' && arg === '--all') {
      if (all) return 'The publish command accepts --all only once.';
      all = true;
    } else if ((command === 'go' || command === 'run') && /^--(?:no-)?(?:novelty|verify)$/.test(arg)) {
      const kind = arg.endsWith('novelty') ? 'novelty' : 'verify';
      const on = !arg.startsWith('--no-');
      if (afterSolve[kind] !== undefined)
        return afterSolve[kind] === on
          ? 'Use ' + arg + ' only once.'
          : 'Choose either --' + kind + ' or --no-' + kind + '.';
      afterSolve[kind] = on;
    } else if (command === 'check' && arg === '--novelty') {
      if (novelty) return 'The check command accepts --novelty only once.';
      novelty = true;
    } else if (command === 'check' && arg === '--verify') {
      if (verify) return 'The check command accepts --verify only once.';
      verify = true;
    } else if (command === 'check' && arg === '--publish') {
      if (publish) return 'The check command accepts --publish only once.';
      publish = true;
    } else if ((command === 'go' || command === 'login') && arg === '--json') {
      if (json) return `The ${command} command accepts --json only once.`;
      json = true;
    } else if (command === 'login' && arg === '--no-wait') {
      if (noWait) return 'The login command accepts --no-wait only once.';
      noWait = true;
    } else if (command === 'go' && arg === '--accept-terms') {
      if (acceptTerms) return 'The go command accepts --accept-terms only once.';
      acceptTerms = true;
    } else if (
      (command === 'go' || command === 'run' || command === 'verify') &&
      (arg === '--provider' || arg.startsWith('--provider='))
    ) {
      const provider = arg === '--provider' ? args[++i] : arg.slice('--provider='.length);
      if (provider !== 'openai' && provider !== 'anthropic') return `A ${command} provider is openai or anthropic.`;
      providers.add(provider);
    } else if (command === 'verify' && (arg === '--proof' || arg.startsWith('--proof='))) {
      // #192 W8b: a supplied formalization, its main Lean file and its Verification.lean.
      const value = arg === '--proof' ? args[++i] : arg.slice('--proof='.length);
      if (!value || value.startsWith('-') || !value.endsWith('.lean'))
        return 'verify --proof needs a Lean file (FILE.lean): the main file, then again for its Verification.lean.';
      proof.push(value);
    } else if (command === 'verify' && (arg === '--declaration' || arg.startsWith('--declaration='))) {
      if (declaration !== null) return 'The verify command accepts --declaration only once.';
      const value = arg === '--declaration' ? args[++i] : arg.slice('--declaration='.length);
      // A Lean name (the local check looks it up): one word, never a path or an option.
      if (!value || value.length > 500 || !/^[^\s\-/\\][^\s/\\]*$/u.test(value))
        return 'verify --declaration needs the Lean name of the supplied main theorem.';
      declaration = value;
    } else if (command === 'verify' && (arg === '--citations' || arg.startsWith('--citations='))) {
      if (citations !== null) return 'The verify command accepts --citations only once.';
      const value = arg === '--citations' ? args[++i] : arg.slice('--citations='.length);
      if (!value || value.startsWith('-') || !value.endsWith('.json'))
        return 'verify --citations needs a JSON file (FILE.json) naming the published theorem each cited premise comes from.';
      citations = value;
    } else if (command === 'verify' && arg === '--again') {
      if (again) return 'The verify command accepts --again only once.';
      again = true;
    } else if (command === 'go' && arg === '--choose') {
      if (choose) return 'The go command accepts --choose only once.';
      choose = true;
    } else if (
      (command === 'go' || command === 'run' || command === 'resume' || command === 'close') &&
      (arg === '--slot' || arg.startsWith('--slot='))
    ) {
      if (slot !== undefined) return `The ${command} command accepts --slot only once.`;
      const value = arg === '--slot' ? args[++i] : arg.slice('--slot='.length);
      if (!value || !/^[1-9][0-9]?$/.test(value) || Number(value) < 2 || Number(value) > maxRunSlot)
        return `--slot needs an integer from 2 to ${maxRunSlot}. Omit it for automatic selection.`;
      slot = Number(value);
    } else if (command === 'resume' && arg === '--now') {
      if (now) return 'The resume command accepts --now only once.';
      now = true;
    } else if (command === 'setup' && arg === '--recheck') {
      if (recheck) return 'The setup command accepts --recheck only once.';
      recheck = true;
    } else if (command === 'sync' && (arg === '--attempt' || arg.startsWith('--attempt='))) {
      if (attemptId !== undefined) return 'The sync command accepts --attempt only once.';
      const parsed = idSchema.safeParse(arg === '--attempt' ? args[++i] : arg.slice('--attempt='.length));
      if (!parsed.success) return 'sync --attempt needs a full attempt ID.';
      attemptId = parsed.data;
    } else if (command === 'sync' && arg === '--relocate') {
      if (relocate) return 'The sync command accepts --relocate only once.';
      relocate = true;
    } else if ((command === 'run' || command === 'verify') && /^--hint(?:-file)?(?:=|$)/.test(arg)) {
      // go-v2.46: a human hint for this run's solvers, as text or one text file. go-v2.66: `verify` takes one too, for
      // its proof rounds.
      const option = arg.startsWith('--hint-file') ? '--hint-file' : '--hint';
      const value = arg === option ? args[++i] : arg.slice(option.length + 1);
      if ((option === '--hint' ? hint : hintFile) !== null) return `\`${command}\` accepts ${option} only once.`;
      // A following option is never taken as the value (`--hint --fresh`); `--hint=<text>` can still say anything.
      if (
        value === undefined ||
        value.trim().length === 0 ||
        (arg === option && (value.startsWith('--') || value === '-h'))
      )
        return option === '--hint'
          ? `\`${command} --hint\` needs the hint text.`
          : `\`${command} --hint-file\` needs a file path.`;
      if (option === '--hint') hint = value;
      else hintFile = value;
    } else if (acceptsFresh && arg === '--fresh') {
      if (fresh) return `\`${command}\` accepts --fresh only once.`;
      fresh = true;
    } else if (acceptsSelection && /^--(?:work-type|field|subfield)(?:=|$)/.test(arg)) {
      const option = arg.startsWith('--subfield')
        ? '--subfield'
        : arg.startsWith('--field')
          ? '--field'
          : '--work-type';
      const value = arg === option ? args[++i] : arg.slice(option.length + 1);
      // The value is a registry key, taken exactly as given; a second mention of one key adds nothing.
      if (value === undefined || value.length === 0) return `\`${command} ${option}\` needs a key.`;
      if (value.length > SELECTION_KEY_LENGTH)
        return `\`${command} ${option}\` accepts a key of at most ${SELECTION_KEY_LENGTH} characters.`;
      // Whether it exists is the service's to say; only its spelling is checked here.
      if (option === '--subfield' && !subfieldKeySchema.safeParse(value).success)
        return `\`${command} --subfield\` takes a key such as mathematics.combinatorics: a discipline, a dot and a subfield, in lowercase letters, digits and hyphens.`;
      selection[option].add(value);
      if (selection[option].size > SELECTION_KEYS)
        return `\`${command}\` accepts ${option} at most ${SELECTION_KEYS} times.`;
    } else if (acceptsPath && (arg === '--path' || arg.startsWith('--path='))) {
      if (path !== null) return `\`${command}\` accepts --path only once.`;
      const value = arg === '--path' ? args[++i] : arg.slice('--path='.length);
      if (value === undefined || (arg === '--path' && value.startsWith('--')))
        return `\`${command} --path\` needs a directory.`;
      path = value;
    } else {
      return `Unknown option for \`${command}\`: ${displayToken(arg)}`;
    }
  }
  if (papers.length && papers.at(-1)!.file === undefined) return paperWithoutFile;
  if (papers.length && !update) return '--paper and --file go with --update.';
  if (papers.length > updatePapers) return `One check takes at most ${updatePapers} papers with --paper.`;
  if (update && doi)
    return 'Use --update for a paper an earlier check could not read, or --doi to have a check look for a new one, not both.';
  if (update && yes && !papers.length)
    return '--update --yes needs each paper and your PDF of it: --paper <address or DOI> --file <path>.';
  return {
    positionals,
    ...(update && {
      update: papers.map(({ paper, file, pages }) => ({ paper, file: file!, ...(pages && { pages }) })),
    }),
    ...(hide.length && { hide }),
    ...(formalizer && { formalizer }),
    ...(doi && { doi }),
    path,
    help,
    fresh,
    all,
    yes,
    afterSolve,
    novelty,
    verify,
    publish,
    relocate,
    recheck,
    choose,
    now,
    ...(slot !== undefined && { slot }),
    ...(attemptId && { attemptId }),
    json,
    acceptTerms,
    noWait,
    providers: [...providers],
    workTypes: [...selection['--work-type']],
    fields: [...selection['--field']],
    subfields: [...selection['--subfield']],
    hint,
    hintFile,
    proof,
    declaration,
    citations,
    again,
  } satisfies Operands;
}

function emptyPath(value: string | null) {
  return value !== null && value.length === 0;
}

export function parseArguments(argv: readonly string[]): ParseResult {
  const [first, ...rest] = argv;
  if (first === undefined) return ok({ kind: 'welcome' });
  if (HELP_FLAGS.has(first) || first === 'help') {
    if (rest.length === 0) return ok({ kind: 'help' });
    const [topic, ...extra] = rest;
    if (topic !== undefined && COMMANDS.has(topic) && extra.length === 0) return ok({ kind: 'help' });
    return fail(`Unexpected arguments after \`${first}\`: ${rest.map(displayToken).join(' ')}`);
  }
  if (VERSION_FLAGS.has(first)) {
    if (rest.length === 0) return ok({ kind: 'version' });
    return fail(`Unexpected arguments after \`${first}\`: ${rest.map(displayToken).join(' ')}`);
  }
  if (first.startsWith('-')) return fail(`Unknown option: ${displayToken(first)}`);
  if (!COMMANDS.has(first)) return fail(`Unknown command: ${displayToken(first)}`);

  if (first === 'helpers') {
    if ((rest.length === 1 || (rest.length === 2 && rest[0] === 'refresh')) && HELP_FLAGS.has(rest.at(-1)!))
      return ok({ kind: 'help' });
    if (rest[0] === 'refresh') {
      if (rest.length === 1 || (rest.length === 2 && rest[1] === '--due')) return ok({ kind: 'helpers' });
      if (rest.length === 3 && rest[1] === '--subfield' && /^[a-z0-9_-]+\.[a-z0-9_-]+$/.test(rest[2]!))
        return ok({ kind: 'helpers', subfield: rest[2]! });
    }
    return fail('Use helpers refresh [--due | --subfield KEY].');
  }
  const acceptsPath = first === 'sync';
  const parsed = operands(first, rest, {
    acceptsPath,
    acceptsFresh: first === 'run',
    acceptsSelection: first === 'go',
  });
  if (typeof parsed === 'string') return fail(parsed);
  const result = commandFor(first, parsed);
  // `<command> --help` shows help, but surplus or invalid arguments still fail as usage errors.
  // A missing required argument (`run --help`, `alias --help`) is not an error when asking for help.
  if (parsed.help && (result.ok || (parsed.positionals.length === 0 && !emptyPath(parsed.path))))
    return ok({ kind: 'help' });
  return result;
}

function commandFor(
  first: string,
  {
    positionals,
    path,
    fresh,
    all,
    yes,
    afterSolve,
    novelty,
    verify,
    publish,
    relocate,
    recheck,
    choose,
    now,
    slot,
    attemptId,
    json,
    acceptTerms,
    noWait,
    providers,
    formalizer,
    doi,
    update,
    hide,
    workTypes,
    fields,
    subfields,
    hint,
    hintFile,
    proof,
    declaration,
    citations,
    again,
  }: Operands
): ParseResult {
  if (emptyPath(path)) return fail(`\`${first} --path\` needs a non-empty directory.`);
  switch (first) {
    case 'login':
      if (positionals.length) return fail('`login` takes no arguments.');
      if (json && !noWait) return fail('`login --json` is only for a sign-in that does not wait (--no-wait).');
      return ok({ kind: 'login', ...(noWait && { noWait: true as const }), ...(json && { json: true as const }) });
    case 'setup':
      if (positionals.length) return fail('`setup` takes no arguments.');
      return ok({ kind: 'setup', ...(recheck && { recheck: true as const }) });
    case 'logout':
      if (positionals.length) return fail('`logout` takes no arguments.');
      return ok({ kind: 'logout' });
    case 'update':
      if (positionals.length) return fail('`update` takes no arguments.');
      return ok({ kind: 'update' });
    case 'publish': {
      if (!positionals.length) return ok({ kind: 'publish', ...(all && { all }), ...(formalizer && { formalizer }) });
      const publishSelector = (value: string | undefined) =>
        value !== undefined &&
        (idSchema.safeParse(value).success || isVerificationPrefix(value) || /^CH-[1-9][0-9]{0,28}$/i.test(value))
          ? /^CH-/i.test(value)
            ? value.toUpperCase()
            : value
          : null;
      if (positionals[0] === 'draft') {
        const draft = positionals.length === 2 ? publishSelector(positionals[1]) : null;
        if (!all && !formalizer && draft) return ok({ kind: 'publish', draftAttemptId: draft });
      } else if (positionals.length === 1) {
        const selector = publishSelector(positionals[0]);
        if (selector && all)
          return fail('`publish --all` lists every result; name a target without --all to publish only that one.');
        if (selector) return ok({ kind: 'publish', selector, ...(formalizer && { formalizer }) });
      }
      return fail(
        'Use `publish`, `publish <CH-number, attempt ID or prefix>` or `publish draft <CH-number, attempt ID or prefix>`.'
      );
    }
    case 'go': {
      if (positionals.length > 1) return fail('`go` accepts at most one results path.');
      const supplied = positionals[0] ?? null;
      if (emptyPath(supplied)) return fail('`go` needs a non-empty results path when one is supplied.');
      return ok({
        kind: 'go',
        ...(Object.keys(afterSolve).length && { afterSolve }),
        path: supplied,
        ...(workTypes.length ? { workTypes } : {}),
        ...(fields.length ? { fields } : {}),
        ...(subfields.length ? { subfields } : {}),
        ...(choose ? { choose: true as const } : {}),
        ...(yes ? { yes: true as const } : {}),
        ...(acceptTerms ? { acceptTerms: true as const } : {}),
        ...(json ? { json: true as const } : {}),
        ...(providers.length ? { providers } : {}),
        ...(slot !== undefined && { slot }),
      });
    }
    case 'alias': {
      const [action, ...extra] = positionals;
      if (action === undefined || !ALIAS_ACTIONS.has(action) || extra.length)
        return fail('`alias` needs exactly one action: install, status, or remove.');
      return ok({ kind: 'alias', action: action as AliasAction });
    }
    case 'close':
      if (positionals.length)
        return fail('`close` takes no positional arguments. Choose a run or confirm the one in the selected slot.');
      return ok({ kind: 'close', ...(slot !== undefined && { slot }) });
    case 'resume':
      if (positionals.length)
        return fail(
          '`resume` takes no positional arguments. It continues paused runs, or just the run in the selected slot.'
        );
      return ok({ kind: 'resume', ...(now ? { now: true as const } : {}), ...(slot !== undefined && { slot }) });
    case 'check':
      if (positionals.length)
        return fail(
          '`check` takes no positional arguments. By default it checks the routes of the latest default-slot plan.'
        );
      if (novelty && verify) return fail('`check` accepts either --novelty or --verify.');
      if (publish && (novelty || verify)) return fail('`check --publish` must be used by itself.');
      if (publish) return ok({ kind: 'check', publish: true });
      if (verify) return ok({ kind: 'check', verify: true });
      return ok({ kind: 'check', ...(novelty ? { novelty: true as const } : {}) });
    case 'novelty':
    case 'verify': {
      const selector = positionals[0] ?? null;
      const catalog = selector !== null && /^CH-[1-9][0-9]{0,28}$/i.test(selector);
      const prefix = selector !== null && isVerificationPrefix(selector);
      // HW-C2: verify (and HB31: novelty) also takes another participant's result by its public run number (or
      // result ID).
      const run = selector !== null && /^[1-9][0-9]{0,15}$/.test(selector) && Number.isSafeInteger(Number(selector));
      if (
        positionals.length > 1 ||
        (selector !== null && !catalog && !prefix && !run && !idSchema.safeParse(selector).success)
      )
        return fail('Usage: ' + first + ' [CH-number, attempt ID or prefix, run number or result ID] [--yes].');
      if (first === 'verify' && yes && !selector) return fail('Usage: verify <CH-number or attempt ID> --yes');
      // #179: a pass is redone only for the one result named, never picked from a list.
      if (again && !selector) return fail('Usage: verify <CH-number or attempt ID> --again');
      // go-v2.63: the formalizer is one of the providers this check uses.
      if (formalizer && providers.length && !providers.includes(formalizer))
        return fail('A verify --formalizer is one of the providers named with --provider.');
      // #192 W8b: a supplied proof is checked for one named result, written by no model of ColdHarvest's.
      if (declaration !== null && !proof.length) return fail('verify --declaration goes with --proof.');
      if (citations !== null && !proof.length) return fail('verify --citations goes with --proof.');
      // go-v2.66: a hint is for the proof rounds, and a supplied proof has none.
      if (proof.length && (hint !== null || hintFile !== null))
        return fail(
          'A supplied proof is checked without a hint: leave out ' + (hint !== null ? '--hint' : '--hint-file') + '.'
        );
      if (proof.length) {
        // As the command reads the files: `/` is the only separator (Linux, WSL and macOS).
        const base = (file: string) => file.split('/').at(-1)!;
        const verification = proof.filter((file) => base(file) === 'Verification.lean');
        if (!selector || !(catalog || prefix || idSchema.safeParse(selector).success))
          return fail('Usage: verify <CH-number or attempt ID> --proof MAIN.lean --proof Verification.lean');
        if (formalizer) return fail('A supplied proof is checked without a formalizer: leave out --formalizer.');
        if (proof.length !== 2 || verification.length !== 1 || base(proof[0]!) === base(proof[1]!))
          return fail(
            'verify --proof takes two files: the main Lean file with the proof, and its Verification.lean (a restatement of the main theorem and, when it has hypotheses, a witness that they can hold).'
          );
      }
      return ok({
        kind: first,
        selector: catalog ? selector!.toUpperCase() : selector,
        yes,
        ...(formalizer && { formalizer }),
        ...(doi && { doi }),
        ...(update && { update }),
        ...(hide && { hide }),
        ...(providers.length ? { providers } : {}),
        ...(proof.length ? { proof } : {}),
        ...(declaration !== null && { declaration }),
        ...(citations !== null && { citations }),
        ...((hint !== null || hintFile !== null) && { hint: { text: hint, file: hintFile } }),
        ...(again && { again: true as const }),
      });
    }
    case 'seed': {
      const [count, ...extra] = positionals;
      if (!count || !/^[1-9][0-9]*$/.test(count) || extra.length || Number(count) > transportLimits.adminCycles)
        return fail(`Usage: seed <count>, with a whole-number count from 1 to ${transportLimits.adminCycles}.`);
      return ok({ kind: 'seed', count: Number(count) });
    }
    case 'admin': {
      const [action, resultRevisionId, ...extra] = positionals;
      if (
        action !== 'recritique' ||
        !resultRevisionId ||
        !idSchema.safeParse(resultRevisionId).success ||
        extra.length ||
        all ||
        yes ||
        novelty ||
        verify ||
        publish ||
        relocate ||
        choose ||
        now ||
        formalizer ||
        path !== null
      )
        return fail('Usage: admin recritique <result revision ID>.');
      return ok({ kind: 'recritique', resultRevisionId });
    }
    case 'sync':
      if (positionals.length) return fail(`\`${first}\` takes no positional arguments; use --path <directory>.`);
      // #106: relocation names the Linux folder that becomes the attempt's results folder.
      if (relocate && path === null) return fail('Usage: sync --path <directory> --relocate.');
      if (attemptId && path === null) return fail('Usage: sync --path <directory> --attempt <full attempt ID>.');
      return ok({ kind: 'sync', path, ...(attemptId && { attemptId }), ...(relocate && { relocate: true as const }) });
    case 'run': {
      const [value, ...extra] = positionals;
      // The catalog label `CH-<n>` (as the preview shows it) names the same problem as the bare number.
      const problem =
        value === undefined || extra.length
          ? null
          : parseProblemRef(/^CH-[1-9][0-9]*$/i.test(value) ? value.slice(3) : value);
      // A malformed reference never reaches the service or a provider.
      if (!problem)
        return fail(
          '`run` needs exactly one problem: its catalog number (e.g. 12 or CH-12) or its problem ID. Add --fresh to skip earlier work and subfield lessons.'
        );
      return ok({
        kind: 'run',
        ...(Object.keys(afterSolve).length && { afterSolve }),
        problem,
        fresh,
        ...(slot !== undefined && { slot }),
        ...(yes && { yes: true as const }),
        ...((hint !== null || hintFile !== null) && { hint: { text: hint, file: hintFile } }),
        ...(providers.length ? { providers } : {}),
      });
    }
    case 'target':
      // The description is typed or pasted into the editor, never taken from argv or shell history.
      if (positionals.length) return fail('`target` takes no arguments; describe the problem in the editor it opens.');
      return ok({ kind: 'target' });
    default:
      return fail(`Unknown command: ${displayToken(first)}`);
  }
}
