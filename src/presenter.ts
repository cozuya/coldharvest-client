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

// The commands this build actually offers, with their honest current behaviour.
function capabilities(context: CliContext): string[] {
  return [
    'Start',
    '  go [path]   Scout, screen and solve with your configured providers.',
    '  run CH-N    Solve one catalog problem you choose.',
    '',
    'Continue/stop',
    '  resume      Continue the latest invocation.',
    '  close       Discard the latest open attempt (asks first)',
    '',
    'Checks',
    '  check       Call providers on subscription routes in the latest local plan.',
    '  novelty     Search for earlier work on a completed solve.',
    '  verify      Check an eligible solve in Lean.',
    '',
    'Results',
    '  publish     Package a checked result in a new private GitHub repository.',
    '  sync        Write or rebuild the latest attempt’s results folder.',
    // The admin-only helpers command, like `target`, is left out of a release build's lists (#156 docs pass).
    ...(context.profile.kind === 'release'
      ? []
      : ['  helpers ... Refresh due subfield helpers (admin): helpers refresh.']),
    '',
    'Account',
    context.profile.kind === 'release'
      ? '  login       Sign in with your ColdHarvest account in the browser.'
      : '  login       Connect to the local development account.',
    '  setup       Choose providers, default and local credentials.',
    '  logout      Remove the local login receipt.',
    '  alias ...   Check, install, or remove the optional ch shortcut.',
  ];
}

export async function presentWelcome(context: CliContext): Promise<void> {
  const name = context.commandName;
  const next = `Run \`${name} login\` to begin.`;
  if (!usesClack(context)) {
    write(context.stdout, [title(context), '', ...capabilities(context), '', next]);
    return;
  }
  const { prompts, opts } = await clack(context);
  prompts.intro(title(context), opts);
  prompts.note(capabilities(context).join('\n'), 'Available in this build', opts);
  prompts.outro(next, opts);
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
    '  setup                Configure provider modes, default, keys and disclosures.',
    '  logout               Remove the local receipt; retain keys and research.',
    '  go [path]            Select, check novelty, solve independently and critique.',
    '                       Writes its results folder at [path], or coldharvest-<target>-<run> here.',
    '                       --work-type KEY and --field KEY (each repeatable) scout this one attempt',
    '                       within the named work types and fields; your settings are not changed.',
    '                       --subfield FIELD.SUBFIELD (repeatable, e.g. mathematics.combinatorics)',
    '                       narrows its field to the subfields named; other fields count whole.',
    '                       It starts the top-ranked candidate at once; --choose asks first when',
    '                       prompts are interactive (Start, or Show other candidates).',
    '  run <CH-number or problem ID> [--fresh] [--yes] [--hint <text>] [--hint-file <path>]',
    '                       Solve the catalog problem you name, here: any number in the catalog. It first',
    '                       says whether your current models already tried it, and warns if it is rated 5',
    '                       stars, resolved or settled, already has a proof on record, is flagged or is a',
    '                       duplicate. With a warning a terminal asks "Run anyway?"; outside one only a',
    '                       repeat starts unasked. --yes answers Yes. --fresh leaves out the earlier',
    '                       findings. A terminal then asks for a hint for the solvers; --hint and',
    '                       --hint-file (one text file, up to 100 KB) give it instead. A hint is published',
    '                       with the run, and a hinted repeat is not asked about.',
    '  close                Discard the latest open attempt after confirmation.',
    ...(context.profile.kind === 'release'
      ? []
      : [
          '  helpers refresh [--due | --subfield KEY]',
          '                       Refresh due subfield helpers (admin): every due subfield, or the one named.',
        ]),
    '  resume [--now]       Reconcile and continue only this account’s latest invocation.',
    '                       After a usage limit it waits for the reset; --now tries sooner.',
    '  check                Run one trivial task on each subscription route of the latest plan,',
    '                       with its real model, effort and output schema. This calls the providers.',
    '                       --novelty checks the configured post-solve subscription lanes.',
    '                       --verify checks the formalization subscription lanes.',
    '                       --publish checks the default publication subscription lane.',
    '  novelty [CH-number, attempt ID or prefix] [--formalizer openai|anthropic] [--yes]',
    '                       Check an eligible completed solve for prior work.',
    '                       --yes confirms the selected attempt without prompting.',
    '  verify [CH-number, attempt ID or prefix] [--formalizer openai|anthropic] [--yes]',
    '                       Choose a verification cap and review the proposed Lean statement.',
    '                       --yes requires one exact attempt and accepts the default cap',
    '                       and any needed pinned toolchain installation.',
    '  verify <run number or result ID> [--formalizer openai|anthropic] [--yes]',
    '                       Lean-check another participant’s public candidate proof. One verifier',
    '                       at a time holds it; the run page credits you, and only the solver publishes.',
    '  publish [--all] [--formalizer openai|anthropic]  Select a checked result, create a private GitHub repository,',
    '                       and save an outreach email draft. --all includes published results.',
    '  publish draft <CH-number, attempt ID or prefix>  Open the saved publication handoff from local history.',
    '  sync [--path <directory>] [--relocate]',
    '                       Write or rebuild the latest attempt’s results folder from the service.',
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
      ? `Resume reconciles only the latest invocation. Service: ${context.profile.backendOrigin}`
      : 'Login and research are LOCAL DEVELOPMENT only. Resume reconciles only the latest invocation.',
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
