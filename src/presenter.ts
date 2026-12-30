// Terminal presentation for the LOCAL DEVELOPMENT build (issue #2 SHELL-01, LOGIN-00, GO-10P).
// Clack renders the static screens only when stdout is a terminal; redirected, CI, or dumb-terminal
// output is plain text with no colour or cursor control. Words carry every meaning; colour never does.
import type { Writable } from 'node:stream';
import type { BootstrapOutcome } from './bootstrap.ts';
import { BOOTSTRAP_ROUTE } from './contract.ts';
import type { CliContext, OutputStream } from './context.ts';
import { EXIT } from './exit-codes.ts';
import { requestSpinner, type SpinnerEnd } from './spinner.ts';
import { displayPath, wrapExact, wrapText } from './text.ts';
import { profileTitle } from './profile.ts';
import { renderCard, renderOutro } from './ui/card.ts';

export function usesClack(context: Pick<CliContext, 'stdout' | 'env'>): boolean {
  return context.stdout.isTTY === true && !context.env.CI && context.env.TERM !== 'dumb';
}

function title(context: CliContext): string {
  return profileTitle(context.profile);
}

function write(stream: OutputStream, lines: readonly string[]): void {
  stream.write(`${lines.join('\n')}\n`);
}

// Clack writes to the context's stream (process.stdout in the CLI). Only write() is used for these
// static screens, which is all the minimal OutputStream type guarantees.
async function clack(context: CliContext) {
  const prompts = await import('@clack/prompts');
  const opts = { output: context.stdout as unknown as Writable };
  // Clack wraps notes itself but not log lines; keep them inside the guide on narrow terminals.
  // Clack's guide prefix takes three cells. Read on every line: the terminal may be resized meanwhile.
  const width = () => (context.stdout.columns ?? 80) - 3;
  const message = (text: string) => prompts.log.message(wrapText(text, width()), opts);
  // Shown verbatim: the lines join back into exactly the given text.
  const exact = (label: string, text: string) => prompts.log.message([label, ...wrapExact(text, width())], opts);
  return { prompts, opts, message, exact };
}

// Bare invocation stays offline. Guests can start in a release build without signing in first.
export async function presentWelcome(context: CliContext): Promise<void> {
  const name = context.commandName;
  const release = context.profile.kind === 'release';
  const terminal = usesClack(context);
  const start = release ? 'go' : 'login';
  const lines = renderCard(
    {
      compact: true,
      alignLabels: true,
      tone: 'info',
      title: release
        ? 'Try to solve an open problem with your AI providers.'
        : 'Connect to the local development account.',
      rows: [
        ...(release ? ['You can start as a guest. Your runs will be public.', ''] : []),
        { label: name + ' go', value: 'Let ColdHarvest choose a problem' },
        { label: name + ' run CH-N', value: 'Work on a catalog problem by number' },
        { label: name + ' setup', value: 'Change providers and fields' },
        { label: name + ' --help', value: 'See all commands' },
      ],
    },
    terminal ? (context.stdout.columns ?? 80) : null
  );
  if (!terminal) {
    write(context.stdout, [title(context), '', ...lines, '', `Run \`${name} ${start}\` to begin.`]);
    return;
  }
  const { prompts, opts } = await clack(context);
  prompts.intro(title(context), opts);
  write(context.stdout, lines);
  context.stdout.write(renderOutro({ label: 'Start here', command: name + ' ' + start }, context.stdout.columns ?? 80));
}

export function presentHelp(context: CliContext): void {
  const name = context.commandName;
  write(context.stdout, [
    title(context),
    '',
    'Usage:',
    `  ${name} [command]`,
    '',
    'Commands:',
    context.profile.kind === 'release'
      ? '  login                Sign in with your ColdHarvest account (browser device flow).'
      : '  login                Save an explicit local-development receipt/settings.',
    '  login --no-wait [--json]',
    '                       Print the sign-in link and code and exit without waiting; once the code is',
    '                       approved, run login again to finish. --json prints them as one JSON line.',
    '  setup                Choose providers, keys, disclosures and automatic checks.',
    '  logout               Remove the local receipt; retain keys and research.',
    '  update               Update ColdHarvest to the newest version. It never updates by itself.',
    '  go [path]            Select, check novelty, solve independently and critique.',
    '                       Writes its results folder at [path], or coldharvest-<target>-<run> here.',
    '                       --work-type KEY and --field KEY (each repeatable) scout this one attempt',
    '                       within the named work types and fields; your settings are not changed.',
    '                       --subfield FIELD.SUBFIELD (repeatable, e.g. mathematics.combinatorics)',
    '                       narrows its field to the subfields named; other fields count whole.',
    '                       It starts the top-ranked candidate at once; --choose asks first when',
    '                       prompts are interactive (Start, or Show other candidates).',
    '                       Signed in? Both go and run take the next free slot automatically.',
    '                       Non-interactive use (scripts, CI, agents): with --yes or --json it asks',
    '                       nothing, even in a terminal. --yes fills missing setup with stated defaults;',
    '                       it never accepts the Terms or chooses providers. --provider openai|anthropic',
    '                       (repeatable) names them; naming some of those set up uses only those, for this',
    '                       run, and changes no settings. --accept-terms accepts the Terms and public',
    '                       research for the person running it: pass it only when they have agreed.',
    '                       --json ends with one JSON summary.',
    '  run <CH-number or problem ID> [--fresh] [--yes] [--hint <text>] [--hint-file <path>]',
    '                       Solve the catalog problem you name, here: any number in the catalog. It first',
    '                       says whether your current models already tried it, and warns if it is rated 5',
    '                       stars, resolved or settled, already has a proof on record, is flagged or is a',
    '                       duplicate. With a warning a terminal asks "Run anyway?"; outside one only a',
    '                       repeat starts unasked. --yes answers Yes. By default, solvers can build on',
    '                       earlier research. --fresh skips earlier work and subfield lessons.',
    '                       Add a public hint at the prompt, with --hint or with --hint-file (one text',
    '                       file up to 100 KB). Press Enter to skip. A hint skips the repeat question.',
    '                       --provider openai|anthropic (repeatable) uses only those of your providers.',
    '  go and run           After a supported solve or refutation, use the checks chosen in setup.',
    '                       For one run, use --novelty or --no-novelty and --verify or --no-verify.',
    '                       An earlier answer skips Lean unless you give --verify.',
    '  close                Choose an open run to discard, then confirm.',
    ...(context.profile.kind === 'release'
      ? []
      : [
          '  helpers refresh [--due | --subfield KEY]',
          '                       Refresh due subfield helpers (admin): every due subfield, or the one named.',
        ]),
    '  resume [--now]',
    '                       Continue paused runs one at a time on the computer that started them.',
    '                       After a usage limit it waits for the reset; --now tries sooner.',
    '  check                Run one small task per subscription route in the latest default-slot plan',
    '                       with its real model, effort and output schema. This calls the providers.',
    '                       --novelty checks the configured post-solve subscription lanes.',
    '                       --verify checks the formalization subscription lanes.',
    '  novelty [CH-number, attempt ID or prefix] [--doi <id>] [--formalizer openai|anthropic] [--yes]',
    '                       Check an eligible completed solve for prior work.',
    '                       --doi adds a paper for review. Its identifier becomes public.',
    '                       --yes confirms the selected attempt without prompting.',
    '  novelty <CH-number, attempt ID or run number> --update [--paper <address or DOI> --file <PDF>',
    '          [--pages 40-62]]... [--hide <text>]... [--yes]',
    '                       Check again with your own copy of a paper an earlier check could not read.',
    '                       It asks for the paper and the file; --paper and --file name them instead.',
    '                       Your PDF and its name stay on this computer. The email addresses ch recognizes',
    '                       and your own name are masked in its text; --hide masks another name or text.',
    '  novelty <run number or result ID> [--formalizer openai|anthropic] [--yes]',
    '                       Check another participant’s public result for prior work, from its public',
    '                       record. The check is public, and the run page credits you.',
    '  verify [CH-number, attempt ID or prefix] [--formalizer openai|anthropic] [--yes]',
    '                       Review the proposed Lean statement, then check its proof with Lean.',
    '                       --yes requires one exact attempt and accepts the default stop on an',
    '                       API key and any needed pinned toolchain installation.',
    '                       --provider openai|anthropic (repeatable) uses only those of your providers.',
    '                       --hint <text> or --hint-file <path> gives the proof rounds a public hint.',
    '                       --again runs a full new check of one named attempt of yours whose last check',
    '                       passed, with its usual usage. The earlier check stays on record.',
    '  verify <CH-number or attempt ID> --proof MAIN.lean --proof Verification.lean [--yes]',
    '                       Check a formalization you supply: your main Lean file with its proof, and a',
    '                       Verification.lean restating its main theorem (with a witness that its hypotheses',
    '                       can hold). It is checked locally first; only the statement review is paid for.',
    '                       --citations FILE.json names the theorem a premise comes from, when it has no',
    '                       Lean proof. The result then says that it rests on that theorem.',
    '  verify <run number or result ID> [--formalizer openai|anthropic] [--yes]',
    '                       Lean-check another participant’s public candidate proof. One verifier',
    '                       at a time holds it, and the run page credits you.',
    '  sync [--path <directory> [--attempt <ID>]] [--relocate]',
    '                       Rebuild the latest default-slot results or an existing folder named by --path.',
    '                       Use --attempt with a full local attempt ID to write it to a new folder.',
    '                       Files you changed are kept; nothing private is written there.',
    '                       --relocate makes that Linux folder the attempt’s results folder.',
    '  alias status         Report whether the optional ch shortcut is usable.',
    '  alias install        Create the ch shortcut only if no other ch exists.',
    '  alias remove         Remove only ColdHarvest’s own ch shortcut.',
    '',
    'Options:',
    '  -h, --help           Show this help.',
    '  -v, --version        Show the package version.',
    '',
    'Exit status: 0 success, 1 unexpected error, 2 invalid usage, 3 login/setup needed,',
    '             4 resumable/service error, 5 native Windows, 130 interrupted.',
    context.profile.kind === 'release'
      ? `Resume continues paused runs. Service: ${context.profile.backendOrigin}`
      : 'Login and research are LOCAL DEVELOPMENT only. Resume continues paused runs.',
  ]);
}

interface OutcomeScreen {
  readonly end: SpinnerEnd;
  // Kept under 55 characters so a 60-column terminal shows it on one line.
  readonly headline: string;
  readonly details: readonly string[];
  readonly closing: string;
  readonly exit: number;
}

// Words for every GO-BOOTSTRAP outcome. Only a validated pong is reported as success.
export function describeOutcome(outcome: BootstrapOutcome, context: CliContext): OutcomeScreen {
  const origin = context.profile.backendOrigin;
  const notStarted = 'No research was started.';
  const failed = (headline: string, ...details: Array<string | null>): OutcomeScreen => ({
    end: 'error',
    headline,
    details: details.filter((line): line is string => line !== null),
    closing: notStarted,
    exit: EXIT.connectivity,
  });
  const requestId = (id: string | null) => (id ? `Request ID: ${id}` : null);
  const unfinished = 'The check did not finish and was not retried.';
  switch (outcome.kind) {
    case 'pong':
      return {
        end: 'success',
        headline: 'Backend replied: pong',
        details: [],
        closing: 'Connection check finished. No research was started.',
        exit: EXIT.ok,
      };
    case 'aborted':
      return {
        end: 'cancel',
        headline: 'Connection check cancelled.',
        details: ['No further requests were made.'],
        closing: notStarted,
        exit: EXIT.interrupted,
      };
    case 'refused':
      return failed(
        'Could not connect to the local backend.',
        `Endpoint: ${origin}`,
        'Start the backend in your cozuya/coldharvest checkout (see its README; usually `pnpm start`), ' +
          `then run \`${context.commandName} go\` again.`
      );
    case 'timeout':
      return failed('The local backend did not answer in time.', unfinished);
    case 'disconnected':
      return failed('The connection closed before the reply finished.', unfinished);
    case 'too_large':
      return failed('The backend reply was larger than 64 KiB.', 'It was not read further.');
    case 'network':
      return failed(
        'Could not reach the local backend.',
        `Endpoint: ${origin}`,
        outcome.code ? `Error: ${outcome.code}` : null,
        'Check that the backend is running on this machine.'
      );
    case 'redirect':
      return failed(`The backend tried to redirect (HTTP ${outcome.status}).`, 'Redirects are not followed.');
    case 'mongo_unavailable':
      return failed(
        'The backend is up, but its MongoDB is not ready.',
        'Check the backend terminal; it reports when MongoDB is ready.',
        requestId(outcome.requestId)
      );
    case 'not_found':
      return failed(
        'The backend has no bootstrap route (HTTP 404).',
        `${BOOTSTRAP_ROUTE.method} ${BOOTSTRAP_ROUTE.path} is missing; the backend may be a different or older version.`,
        requestId(outcome.requestId)
      );
    case 'denied':
      return failed(
        `The backend refused the request (HTTP ${outcome.status}).`,
        'This build sends no credentials, so the client and backend probably do not match. Nothing else was tried.',
        requestId(outcome.requestId)
      );
    case 'unexpected_status':
      return failed(
        `The backend answered with HTTP ${outcome.status}.`,
        outcome.code ? `Error code: ${outcome.code}` : null,
        requestId(outcome.requestId)
      );
    case 'protocol_mismatch':
      return failed(
        'The backend reply was not the expected pong.',
        {
          not_http: `It was not an HTTP reply; ${origin} may be in use by another program.`,
          broken_body: 'Its body was not valid HTTP after the reply started.',
          not_json: 'It was not JSON.',
          invalid_json: 'Its JSON could not be read.',
          research_reply: 'It was a research target or scout task, which this build does not run.',
          unexpected_shape: 'Its contents did not match {"kind":"pong"}.',
        }[outcome.reason]
      );
  }
}

// GO-BOOTSTRAP screen. The results path is only displayed (never created or sent); the spinner runs
// only while the single request is outstanding, and the screen always ends on a durable line.
export async function presentConnectionCheck(
  context: CliContext,
  destination: string | null,
  check: () => Promise<BootstrapOutcome>
): Promise<number> {
  const shown = destination === null ? null : displayPath(destination);
  const unused = 'It will be used once the research workflow exists. Nothing was created.';
  const connecting = 'Connecting to the local backend…';
  if (!usesClack(context)) {
    const lines = shown === null ? [] : ['', `Results path: ${shown}`, unused, ''];
    write(context.stdout, [
      title(context),
      ...lines,
      `${connecting.slice(0, -1)} at ${context.profile.backendOrigin}…`,
    ]);
    const screen = describeOutcome(await check(), context);
    write(context.stdout, [screen.headline, ...screen.details, screen.closing]);
    return screen.exit;
  }
  const { prompts, opts, message, exact } = await clack(context);
  prompts.intro(title(context), opts);
  if (shown !== null) {
    exact('Results path:', shown);
    message(unused);
  }
  const spinner = requestSpinner(context.stdout);
  spinner.start(connecting);
  let outcome: BootstrapOutcome;
  try {
    outcome = await check();
  } catch (error) {
    spinner.stop('The connection check failed unexpectedly.', 'error');
    throw error;
  }
  const screen = describeOutcome(outcome, context);
  spinner.stop(screen.headline, screen.end);
  for (const line of screen.details) message(line);
  prompts.outro(screen.closing, opts);
  return screen.exit;
}

export function presentUsageError(context: CliContext, message: string): void {
  write(context.stderr, [
    message,
    `Usage: ${context.commandName} [command]`,
    `Run \`${context.commandName} --help\` for the list of commands.`,
  ]);
}
