# Developing the ColdHarvest client

This is for building the client from source. To use ColdHarvest, see the [README](../README.md). The repository
does not take pull requests ([CONTRIBUTING](../CONTRIBUTING.md)); this page is kept for the project's own work and
for anyone who wants to read or build the code.

This checkout builds two things from the same source:
- **The release build** (`pnpm build:release`, `pnpm pack:release`): the npm package, compiled to
  `https://coldharvest.io`, signing in as a guest or through the website's device flow. Its npm page is
  [npm/README.md](../npm/README.md); see [the release steps](release.md).
- **The `LOCAL DEVELOPMENT` build** (`pnpm install:local`): fixed to a local backend at `http://127.0.0.1:3030`
  with a labelled development receipt, for working on the client and the server together. The rest of this page
  describes it. The backend is the ColdHarvest server, which is not public.

[client-spec.md](client-spec.md) and the governing issues it names set the behaviour;
[client-status.md](client-status.md) keeps the receipts.

## Development install on WSL

**Windows.** ColdHarvest runs inside WSL2; WSL1 cannot run solves (convert it with `wsl --set-version <distro> 2`). Run `wsl --install` in an administrator PowerShell, restart Windows, and open Ubuntu. Install Node 24 there and follow the development install below. Run `coldharvest` or its optional `ch` shortcut in the WSL terminal. The native Windows command exits with status 5. Keep your working directory and results on the Linux filesystem, such as `~/coldharvest-runs`, to preserve owner-only permissions. A results folder with a Windows drive mounted inside it (for example its `files/` or `lean/` directory) is refused like one on `/mnt/c`. An older attempt whose saved results folder is on a Windows drive can still publish a finished Lean check from Linux with `verify`: the check and its receipt stay in private Linux state and the old folder is not written. `resume` can still deliver saved receipts, and `sync --path` makes a Linux copy. `sync --path <directory> --relocate` makes an empty Linux folder the latest attempt's own results folder for `verify`, `novelty` and `publish`; the old folder is neither read nor changed, so copy any files you edited there yourself. An attempt with a Lean verification saved on this machine keeps its folder. See [Microsoft’s WSL guide](https://learn.microsoft.com/en-us/windows/wsl/install).

**1. Linux-side tools.** In the WSL shell, check that `node` and `npm` are the Linux ones
(`command -v node` should not be under `/mnt/c`) and that Node is 24.12.0 or newer:

```sh
node --version          # v24.12.0 or newer; e.g. nvm install 24 && nvm use 24
npm --version
corepack enable pnpm    # or install pnpm (https://pnpm.io/installation); the repo pins 11.25.0
```

**2. Install the development build.**

```sh
git clone https://github.com/cozuya/coldharvest-client.git
cd coldharvest-client
pnpm install --frozen-lockfile
pnpm install:local
```

`pnpm install:local` packs the client and installs that tarball into npm's global prefix (see
[Local installation](#local-installation-local-development-build)). It prints what it installed and
whether `ch` is usable. If it says the npm bin directory is not on PATH, add that directory to PATH
or run the full `coldharvest` path it prints. If `ch` belongs to another program, it is left alone:
use `coldharvest` instead of `ch` below.

**3. Start the backend in a separate terminal.** In your `cozuya/coldharvest` checkout, follow its
README (usually `pnpm start`) and wait until it reports it is ready on `http://127.0.0.1:3030`.

**4. Try the commands from any directory:**

| Command | Expected result |
| --- | --- |
| `ch` | The `ColdHarvest — LOCAL DEVELOPMENT` welcome; exit 0. |
| `ch login` | Saves a labelled development receipt from the fixed local service; interactive first setup follows. This is not GitHub/OAuth login. |
| `ch setup` | Chooses provider access, then the work type (only while several are active) and fields, then the default provider, stores keys locally and records disclosures. Requires an interactive terminal and local login. An interactive `go` finishes missing setup inline, including a guided install of a missing native harness (#134); a guest whose settings were never saved is asked every first-run question again. |
| `ch go [path] [--slot N]` | Missing/expired login stops offline with exit 3. Configured accounts start the bounded initial research workflow; once a run exists its results folder is written at `path`, or as `coldharvest-<target-no>-<run>` in the current directory. With `--yes` or `--json` it asks nothing, even in a terminal: the terms and the provider choice stop it for a person (`needs_terms`, `needs_provider`), and only `--accept-terms` accepts (README, Non-interactive use). |
| `ch run <CH-number or problem ID> [--slot N] [--fresh] [--yes] [--hint <text>] [--hint-file <path>]` | Solves the catalog problem you name: any number in the catalog. Before anything starts it says whether your current models already tried it in this configuration, and warns if it is rated 5 stars, resolved elsewhere or settled, already has a proof on record, has a flagged statement or is a duplicate. With a warning it asks "Run anyway?" in a terminal; outside one a repeat is only warned about, and any other warning starts nothing unless you add `--yes`, which answers Yes. In a terminal it then asks whether the solvers should know anything: an idea, an approach, or a path to one text file (up to 100 KB). `--hint` and `--hint-file` give it without asking. The hint is published with the run, goes to every solver and critic labelled as a human suggestion that may be wrong, and the end card says the run was hinted; a hinted repeat is not asked "Run anyway?" (a 5-star problem still is). Press Enter to continue without a new hint. With go-v2.59, `go` and `run` can use earlier public research and suggestions on the same problem. `--fresh` skips that history and subfield lessons for this attempt. |
| `ch helpers refresh --due` or `ch helpers refresh --subfield KEY` | Administrators can bootstrap or retry due subfields using a subscription. |
| `ch close [--slot N]` | Discards the latest open attempt in the selected slot after confirmation. A provider call already dispatched may still run. |
| `ch resume [--now] [--slot N]` | Reconciles the latest invocation in the selected slot, preserving its provider allowances and completed work. After a subscription usage limit it says when the usage resets and starts nothing before then; `--now` tries sooner. |
| `ch novelty [CH-number or attempt ID] [--doi <id>] [--yes]` | Searches for earlier work on an eligible completed solve and saves the check on the server and in `~/.coldharvest`. The optional DOI becomes a public lead for each reviewer. `--update` checks again with your own PDF of a paper an earlier check could not read. |
| `ch publish` (admin) | Selects an eligible checked result, creates a private GitHub repository using the local `gh` login, and saves a copyable email draft. |
| `ch sync [--path <directory> [--attempt <ID>]] [--relocate]` | Writes or rebuilds the latest default-slot attempt's results folder from the service's public artifacts, without calling providers. Files you changed are kept and reported. `--relocate` makes the folder at `--path` the attempt's own results folder. |


**Update** after pulling new commits: `git pull && pnpm install --frozen-lockfile && pnpm install:local`.
**Remove:** `coldharvest alias remove`, then `npm uninstall --global coldharvest` (details below).

**Troubleshooting `ch login`:** Start the companion backend on `127.0.0.1:3030` with its
explicit development-login mode enabled. A missing listener or malformed/legacy response exits 4;
service authentication rejection exits 3. No request is automatically retried. A lost login reply
retains its request identity locally so an explicit retry can recover the same receipt.

## Development

Use Node.js **24.12.0 or newer** (`engines`; 24.x is the supported line, tested with 24.12.0) and
**pnpm 11.25.0**.
`package.json` pins pnpm through `packageManager` (with its integrity hash); a newer pnpm or
Corepack switches to that exact version for this repository. pnpm is the development package
manager and `pnpm-lock.yaml` is the only lockfile. npm is still used to pack and install the
finished local tarball.

Ordinary source checks also require Git with `--no-lazy-fetch` support, used by the
read-only observer's real-Git tests. Check the capability with `git --no-lazy-fetch version`
before running the suite; unsupported Git is a prerequisite failure, not a test skip.
CI checks the Git on its isolated system PATH before cloning/installing each lane;
see [CI](ci.md). No script upgrades your Git.

```sh
pnpm install --frozen-lockfile
pnpm check            # format:check, typecheck, build, tests, package allowlist
pnpm format           # format changed/eligible source after editing
pnpm format:test      # formatter + Stop-hook fixtures with the real pinned Biome
pnpm hooks:doctor     # hook/editor configuration and prerequisites
pnpm dev --help       # build and run the CLI from this checkout
pnpm demo             # labelled Clack fixture preview
```

`pnpm demo` is an explicitly labelled, interactive Clack fixture preview. It does not
create files, sign in, call models, or contact a backend. It is a starting point for terminal
UX review, not the final multi-provider renderer.

The package is ESM. `tsconfig.json` is the strict no-emit typecheck for `src/`, `scripts/` and
`test/`; `tsconfig.build.json` emits the runtime JavaScript in `dist/` that the package ships.

### Commands in this build

Omit `--slot` for the default slot. On a server that enables parallel runs for an allowlisted admin,
`ch run CH-42 --slot 2` or (go-v2.78) `ch go --slot 2` selects a separate slot. Use `ch resume --slot 2` or
`ch close --slot 2` for that attempt. A GO in a slot keeps it throughout: its later cycles, the GO it starts again
after a known result, and the run on a candidate chosen with `--choose` (`ch run CH-N --slot 2`). The commands it
prints to type again name the slot, also when `ch resume --slot 2` ends it. The service leaves out of its menu the
targets the owner's other open attempts selected. Without a signed-in account, or as a guest, a slotted command
stops before anything is sent. A slot the service does not offer the account (slots off, not the configured owner
or an admin, or past the limit) starts nothing: `Slot N isn't available to this account on this service.` When a
`go` or `run` is refused because an attempt is already open in its slot, the client says it may be running on
another machine, then (to a signed-in account that is not a guest) that the next slot number starts another beside
it if the account can use numbered slots, then `resume` (here, when this machine started that attempt; otherwise on
the machine that did), and `close` last, which discards that attempt and any work running elsewhere. Numbered slots
range from 2 to the server's configured limit, at most 32. Reducing the limit blocks new starts in those slots and
leaves existing work recoverable. For a numbered attempt with an existing results folder, `ch sync --path <folder>`
selects it by its recorded identity. If the first write failed or you need a new copy after reusing a slot, use `ch
sync --path <new-folder> --attempt <full-attempt-ID>`. Use the ID printed on the failed export. The attempt must be
in the signed-in account's local history. Add `--relocate` to make this its recorded folder. Without an ID or a
matching folder, sync selects the latest default-slot attempt. A standalone `ch check` reads the newest default-slot
plan. Numbered runs offer a route check when they start.

| Command | Behavior | Exit |
| --- | --- | --- |
| `ch` | Clack welcome: what this LOCAL DEVELOPMENT build can do and the next step. | 0 |
| `ch --help`, `ch --version` | Full syntax, or the package version. | 0 |
| `ch login` | Save an explicit LOCAL DEVELOPMENT receipt/settings. First interactive setup records consent and provider choices. | 0, 3, 4, 130 |
| `ch setup` | Configure the work type, fields, modes/default and protected local keys (the seed inventory is always used); no quota or balance probe. | 0, 3, 130 |
| `ch logout` | Remove the active local receipt, retaining provider keys and research. The contract has no server revocation endpoint. | 0, 3 |
| `ch go [path] [--slot N]` | Check login/setup offline, then run selection, novelty, independent solves and required critiques. The scout ranks a menu of catalogued open problems from the seed inventory; when none is left for the selection, the attempt ends saying so plainly (widen your fields with `ch setup`), and nothing searches the internet instead. Once the ranking is in, `Next: CH-N title` names the candidate it puts next and the attempt starts on it without a question; `ch go --choose` asks first when prompts are interactive (Start, or Show other candidates) and otherwise starts it without asking. Write the results folder at the path (or `coldharvest-<target-no>-<run>` here) at the end of an attempt with a run. | 0, 2, 3, 4, 130 |
| `ch run <CH-number or problem ID> [--slot N] [--fresh] [--yes] [--hint <text>] [--hint-file <path>]` | Read the run preview (earlier attempts by this configuration of current models, and the go-v2.50 warnings: resolved, settled, unlisted, a proof on record, 5 stars, a flagged statement, a duplicate) before anything is allocated, print its warnings, and ask before starting when interactive (`--yes` answers); outside a terminal a warning other than a repeat starts nothing without `--yes`. Ask for an optional human hint (text or one text file, published with the run; `--hint`/`--hint-file` give it, and a hint that cannot be sent starts nothing); a hinted repeat is not asked about. Then run novelty, independent solves and critiques on that problem, each solve and critique given the current hint. With go-v2.59, preparation and solve can also receive earlier unverified suggestions alongside the research. | 0, 2, 3, 4, 130 |
| `ch close [--slot N]` | Close the latest open attempt in the selected slot after confirmation. Late receipts remain evidence only. Works across machines once the active lease is released. | 0, 3, 4, 130 |
| `ch resume [--now] [--slot N]` | Reconcile the latest invocation in the selected slot, transfer retained work and continue only safely recoverable tasks. Takes no ID or path. An attempt paused at a subscription usage limit waits for the reset the provider stated, printing the time left and starting nothing; `--now` tries sooner. | 0, 3, 4, 130 |
| `ch alias status`, `ch alias install`, `ch alias remove` | Optional shortcut management (below). | 0 |
| `ch novelty [CH-number or attempt ID] [--doi <id>] [--yes]` | Check a completed solve supported by critique. Use the catalog number for the latest eligible attempt or its ID for an exact attempt. `--doi` adds one public paper identifier. `--update` supplies your own PDF of a paper an earlier check could not read, asked for or named with `--paper` and `--file`. `--yes` confirms without a prompt. | 0, 2, 3, 4, 130 |
| `ch novelty <run number or result ID> [--yes]` | Check another participant's public result for prior work, from its public record. It shows who solved it and the newest novelty check on it, and asks before repeating a usable one. The check is public and credited to you on the run page; its report stays in your own folder. | 0, 2, 3, 4, 130 |
| `ch sync [--path <directory> [--attempt <ID>]] [--relocate]` | Write or rebuild a results folder from public artifacts and record GitHub repositories independently confirmed to be public. Edited files are kept and missing files are restored. `--relocate` adopts the folder at `--path` as the attempt's results folder. | 0, 2, 3, 4, 130 |
| `ch verify [CH-number or attempt ID] [--yes] [--hint <text>] [--hint-file <path>]` | Choose a cap and verify an eligible attempt with Lean. An attempt with no results folder on this machine is checked from its published result. A hint is public and only the proof rounds read it. | 0, 2–4, 130 |
| `ch verify <CH-number or attempt ID> --again` | Run a full new check of one of your own attempts whose last check passed (without it, such an attempt is only named as already Lean-checked). It takes `--proof`, `--provider`, `--hint` and `--yes` as any check does, asks and spends as a new check does, and leaves the earlier check's record and label as they are. | 0, 2–4, 130 |
| `ch verify CH-N` | Under a go-v2.66 session, also lists CH-N's public results (newest run first, with each one's Lean on record) and offers another participant's result that can be checked now beside your own attempts. | 0, 2–4, 130 |
| `ch verify <run number or result ID> [--yes]` | Verify another participant's public candidate proof with Lean. It shows who solved it and holds the result while the check runs (one verifier at a time; a saved check keeps it for 15 minutes). The check is credited to you on the run page; only the solver can publish. | 0, 2–4, 130 |
| `ch publish draft <attempt-id>` (admin) | Reopen the saved email draft for this attempt using local history. | 0, 1, 2, 3, 4, 130 |
| `ch publish` (admin) | Select an attempt with passing Lean verification and qualifying novelty evidence. Create a new private GitHub repository and save a draft for the paper's authors. Needs an interactive terminal and GitHub credentials that can create a private repo, and push contents. For CLI OAuth login use `gh auth login --hostname github.com`. | 0, 1, 2, 3, 4, 130 |
| `ch check --publish` (admin) | Make a live subscription call to validate the default provider's publication route and output schema. | 0, 3, 4, 130 |

Publication uses the configured provider and access mode. New publication policies use Sonnet 5.5 on Anthropic and Terra 6.1 on OpenAI at medium effort, with a $15 API-equivalent cap. The CLI shows the actual route before asking to draft, and on an API key where it stops (#179 W8l). Historical policies keep their original route, and saved publication receipts identify the model that wrote the documents.

Verification uses measured history for its estimate. After three comparable,
fully priced passes, the CLI reads up to 12 checks with the same claim
outcome, statement source, model routes and toolchain pins. With at least three
fully timed samples it also shows provider dispatch time, excluding pre-dispatch preparation, separate Lean checks and pauses.
With fewer observations it shows the sample count. Both say they are the comparable checks known on this machine:
its run index, which holds the account's checks it has read, other machines' included once synced. Earlier checks of the problem being verified, by any model or of a
supplied proof, are listed by outcome before a new check starts; with none there is no line. New runs begin provider work
after the start question (on an API key, under the stop it states). A run started by go-v2.6 keeps its original forecast workflow.
Continuing it may request the low-effort forecast if it stopped before that step.
A saved forecast keeps its original spend.
Verification receipts retain measured phase time and API-equivalent spend,
including available observations from incomplete work. Missing measurements stay unknown.

Published repositories link the scoped result to its final Lean project, original paper, declaration audit and selected passing evidence. The client supplies a Linux reproduction guide and local replay scripts. A fresh checkout verifies the complete tracked file inventory, installs the checksum-pinned Lean release, fetches dependencies at the Lake lockfile revisions, builds, and replays the Verification module in the kernel. The manifest detects changes relative to the checked-out revision. The checkout and its manifest share the trust placed in that Git revision. The reader replay uses Bubblewrap 0.11 or later. It verifies the local dependency receipt, builds in a fresh directory, compares the upstream Lean proof export with the fingerprint measured by the private declaration audit at publication, and invokes the pinned kernel checker with read-only inputs in separate offline namespaces. The reproduction guide lists the systemd and memory requirements. Historical attempts and research archives stay in the participant's retained evidence.

**Operator commands.** `ch target` (a selected attempt from a typed description) is admin-only from go-v2.31 and is
left out of `--help`; `ch helpers refresh` (admin) is listed only in this development build's help and welcome, not
in a release build's; `ch publish` and `ch check --publish` are for administrators (the service refuses anyone
else, and the client says only that the command isn't available) and are left out of `--help`, the READMEs and every
next-step suggestion; `ch run` is open to every participant from go-v2.39. `target` and `run` are described in
[docs/selected-attempts.md](selected-attempts.md).

The publication folder contains the final checked Lean project and passing-check evidence. Its
verification inventory identifies the original check manifest. Earlier proof rounds stay in the
verification history. Original solve files stay in the results folder.
Publication replay compares two fresh builds of the checked source. The compiled digest in the archived
verification log identifies the original build. Replay needs Bubblewrap and a systemd user session with
cgroup v2 memory and task limits.
Publication reads author names and email addresses from the original paper byline. PDF-only
papers require Poppler’s `pdftotext` and `pdfinfo` on Linux. The draft shows the addresses available
in the readable papers. Open it offline with `ch publish draft <attempt-id>` using the same local account.
The command prints the private file path, any missing addresses, and a reminder to share access.
You can edit the text file and reopen your copy while it remains a private, user-owned file. The immutable publication receipt keeps the original email. If the shared index is damaged, restore readable history before selecting the latest of several possible pushes. Individual saved receipts confirm their own repository.
The message links to the original question. Both the email and the repository’s prior-art report include the recorded search limits. The email and About use the independent statement reviewer’s plain-language publication summary and its hypotheses when available. The reviewer can explicitly confirm an unconditional result. Every separately recorded domain and assumption must appear in full in the reviewed summary. The conclusion can be paraphrased. Otherwise the README opening, email and About point to the exact theorem. The provenance document retains the historical solve text and scope notes. Older reviews can confirm the complete result, domain and hypotheses in the original wording.
When a qualification is available only in earlier solver notes, or a complete scoped result would exceed the
space available, the handoff points to the exact theorem. The GitHub About description uses the same rule.
For an older publication, the draft uses the saved source locator and only reuses mathematical prose
recorded in the original email. Linked local checks supply the scope and search coverage on first conversion. Later opens use the private editable copy bound to that receipt.
A confirmed push can also be read from the local journal before indexing finishes. If interrupted cleanup removed part of a journal, matching the surviving repository ID and commit to the account’s saved receipt can recover its draft. If surviving records could still belong to a newer push, the command asks you to reconcile them before opening an older file.
For a new publication, sign in to GitHub CLI with the reported `repo` scope. The client disables Actions on the newly created repository and reports a warning if GitHub cannot confirm the setting. After you confirm the selected provider, model and allowance, the client independently checks the proof before it requests publication documents.
Subscription publication starts one native authoring session and checks its measured spend before
creating a repository. The session can exceed the $15 API-equivalent allowance. Publication stops
when spend exceeds the allowance or cannot be measured. API-key requests enforce the allowance
before dispatch. The terminal names the amount only on an API key; the saved receipts keep the spend.
The private repository starts with an About description of the checked result and scope, including native
evaluation when used. The client initializes the Lean, Mathlib, formal-proof and subject topics on the
new private repository before the first Git push. Immediately before sending Git objects, it checks the private repository ID, owner and URL against the creation receipt. If GitHub cannot confirm the destination, reconcile the receipt and local commit printed by the command. After pushing it only reads the topics. If the topic update fails, the command keeps the push receipt and email. Run `ch publish` again
and exit the attempt picker after recovery. Recovery reads the topics by the recorded repository ID. If any are missing, add the listed topics in GitHub
and run the command again to confirm them. GitHub replaces a whole topic list in one write, so recovery leaves the owner's edits in place. It requires access to the same account and repository and an intact local
journal. The client records topic completion separately, so reopening an email preserves later edits to the repository’s topics. If interrupted before that acknowledgement, recovery checks the current topics again. Once the handoff finishes, the client renames the journal before deleting its files. Cleanup can then resume without contacting GitHub.
The saved package clearance also binds the email template, About description and topics. If private exclusions change and an older paid draft lacks that clearance, the client stops before repository creation. A rename, transfer or conflicting receipt requires reconciliation before the attempt can publish again.

Unknown commands/options and extra arguments exit 2. Login never opens a browser. API keys and
receipts stay in the protected local store; see [local research development](local-research-development.md)
for its location and recovery boundaries. The file fallback supports POSIX/WSL; native Windows
credential protection is unfinished and fails closed. Setup discloses public contribution and the
approximately-$30 BYOK advisory once per version. CH credits are explicitly unavailable.

The server's immutable contract artifact pinned by `vendor/contracts-source.json` (go-v2) is bundled. Requests use its
schemas, statuses and byte bounds. A pong cannot establish
login or a research session. Service diagnostics show only validated codes/request IDs, never raw
response text. Requests are bounded at 10 seconds with no automatic retries or redirects.
Ctrl+C stops new work, performs bounded retention/reconciliation and exits 130; a second Ctrl+C exits
immediately. One terminal owner suspends status rendering for prompts and durable findings. A running
step is one live row with a growing timer (and a row per provider lane); when it ends it collapses to one
durable line with its time. Without a terminal the step's label is printed instead, with no timers. Provider
rows show role, elapsed time and requested versus reported model/effort; unreported identity stays
unconfirmed. Unexpected model names or unrecognized effort values stay in private evidence. If the
live region cannot fit the terminal height, status changes use durable lines instead. Byte counts describe
acknowledged uploads or downloaded bytes, and file counts advance
only after finalization or hash verification. They are not a solve percentage or completion estimate.

Provider tasks allow up to 100 retrieval calls and have a default 90-minute execution deadline.
These limits are separate from the three-candidate-cycle search allowance. Tool exhaustion,
task timeout and output limits are reported distinctly; interrupted/unknown work remains private
and is never automatically redispatched. See [native providers](native-providers.md) and
[API providers](api-providers.md) for derived controls and recovery boundaries.

Instructions name `ch` only when the
shortcut is known to run ColdHarvest, and `npx coldharvest` when the command was launched through npx
(its entry is in npm's `_npx` cache, or npm reports `exec` for a `node_modules` package) (#157); otherwise they name `coldharvest`. The welcome, login and
`go` screens use Clack on a terminal and plain text when output is redirected, in CI, or with
`TERM=dumb`; `--help` and `--version` are always plain text. `NO_COLOR` turns colour off. A results
path is shown exactly: quoted, with escapes for control or invisible characters, whenever it
contains whitespace, quotes, backslashes, or characters that would not show.

Source-only development tooling: [bounded evidence capture](evidence-tooling.md) and
[exact-source / CI observation](ci-observer.md).

### Tests

| Command | What it runs |
| --- | --- |
| `pnpm test` | Build, then unit, terminal-transcript, and local HTTP-fixture tests. Real-terminal cases use util-linux `script` and are skipped without it (for example on macOS). Test commands preload `test/helpers/real-tmpdir.mjs` so fixtures use the resolved temp directory (macOS keeps it under the `/var` symlink). |
| `pnpm format:test` | Formatter and Stop-hook fixtures with the real pinned Biome. |
| `pnpm test:integration` | Packs the client, installs it into disposable npm prefixes, and runs the installed `coldharvest`/`ch` against local HTTP fixtures and a pseudo-terminal. Needs the npm registry or cache for runtime dependencies. |
| `COLDHARVEST_TEST_SERVER_ROOT=/absolute/built/legacy-server pnpm test:coupled --suite go-v1` | Retained go-v1 suite against its exact legacy server pin. Requires Docker, util-linux `script`, and the clean built server revision from `test/helpers/coupled-server.mts`. Uses synthetic sources and isolated Mongo. |
| `COLDHARVEST_TEST_SERVER_ROOT=/absolute/built/launch-server COLDHARVEST_TEST_SEED_ROOT=/absolute/seed-checkout pnpm test:coupled --suite launch` | Launch suite against its separate exact server pin: actual Fastify and isolated Mongo, including the packed/installed CLI with real login/setup and deterministic native/API fixtures. The seed inventory case writes CH's inventory with the real exporter of the seed pinned in `test/helpers/seed-inventory.mts` (a clean checkout with dependencies). Same Docker and host prerequisites. |
| `pnpm test:coupled:harness` | Checks concurrent fixture isolation and cleanup after failure, timeout, runner cancellation and interruption of the harness itself. Uses the retained go-v1 server pin and the same Docker prerequisites as that suite. |
| `pnpm test:qualify` | Owner-run qualification of both pinned server suites, packed integration, formatter checks and scale, with a retained launch package and exact-source receipt. Requires both server roots and a new artifact directory; see [the qualification command](test-performance.md#commands). |
| `pnpm test:live [--backend-checkout <path>]` | Operator-only development-login handshake: installs into a disposable prefix, uses an isolated credential home, and calls the fixed local backend, recording both commits. It never starts, resets or stops the backend. Exit 0 means a validated development receipt, 1 failure, 2 `LIVE_BACKEND_BLOCKED` when no listener exists. This does not qualify research execution. Ctrl+C stops it; the next run cleans its abandoned temporary directory. |


Unit tests use six workers (a CI lane uses one per core on a smaller runner); packed integration stays serial. The coupled runner supports one to six
process-isolated workers with one disposable Mongo replica set and separate database pairs per case.
See [test performance and qualification](test-performance.md) for measured defaults and commands. CI runs `pnpm check`,
`pnpm format:test` and `pnpm test:integration` on Node 24.12.0 and current 24.x, sequentially, on
GitHub-hosted Linux runners for every push to `main` and pull request, and on macOS as well when dispatched by hand;
see [CI](ci.md). The coupled suite
needs the private companion server and runs outside CI; CI does not claim that gate. Avoid running build/pack suites concurrently in one checkout.

Contract tests consume the server-owned synthetic fixtures. The coupled suite checks exact private
input acknowledgment before calls, pause-turn continuations, lost replies, restart, sequence/hash
conflicts, latest-only recovery, isolated initial solves and exact-result critiques. Its installed cases
pack to a disposable prefix, use an isolated home and actual CLI login/setup, and check both native
and both API adapters against Fastify and Mongo. Source-only preloads redirect the fixed loopback
endpoint to that isolated server and refuse all other connections; provider boundaries are synthetic.
Receipts report both commit/tree identities, contract/package hashes, network and database outcomes.
See [qualification and recovery](local-research-development.md) for setup and limitations.

Deterministic qualification does not establish that a live provider currently accepts the interface or
that a research result is correct. The bounded [native](native-providers.md#later-operator-authorized-smoke)
and [API](api-providers.md#later-operator-authorized-smoke) smoke procedures require separate
operator authorization; `AGENTS.md` says when an agent may run live checks.

### Provider and recovery boundaries

| Access | Interface and tools | Boundary |
| --- | --- | --- |
| Own OpenAI subscription | Installed Codex app-server (version recorded per task, not gated); hosted live web search, structured results/files | Fresh ephemeral contexts; exact model/effort catalog and control readback checks; no shell or filesystem tools, except a computation-enabled solve's sandboxed shell in its own scratch directory, with its commands and produced files captured as computation evidence; native ChatGPT authentication required. |
| Own Anthropic subscription | Installed Claude Code print stream (version recorded per task, not gated); WebSearch/WebFetch, structured results/files | Fresh nonpersistent contexts; safe/restricted mode; init tool/model checks; Bash only for a computation-enabled solve, inside Claude Code's sandbox, captured as computation evidence; native `claude.ai` authentication required. |
| OpenAI API key | Responses streaming; hosted web search, structured results/files | Key stays local; designated model/effort comes from the accepted server plan. |
| Anthropic API key | Messages streaming; hosted search/fetch and structured submission | Bounded same-execution continuations require central private-input acknowledgment before each request. |
| CH credits | Unavailable | No automatic subscription/API-key fallback. |

Native harness versions are recorded, not gated ([version policy](native-compatibility.md#version-policy-client-15-c01)).
Behaviour checks stop before provider work where possible and name the missing control or capability with
the observed version. Haiku 5.5 screening support comes from the native model echo or a definitive
rejection, not a minimum version; it has not been live-qualified here.

Provider models and efforts are pinned by the server’s accepted plan; unsupported capabilities stop
explicitly. Setup asks once per disclosure version to keep approximately $30 available for BYOK;
this is not a balance check or estimate. A capacity stop preserves the invocation and prints the
resume instruction. A terminally stopped invocation exits 0 with its reason; this does not mean its
research succeeded. Unknown calls are never blindly repeated. An unconfirmed start that the service
cannot establish as accepted requires an explicit new start. `resume` retries retained transfers using
their original identities; acknowledgment grants retention, not permission for another provider call.
`resume` refuses recovery while the server reports an unexpired worker lease. Wait for the active command
to finish before retrying.
Keep the private local cache when retention is incomplete. The results folder holds only public research
from the service (the target, the screens' sources, results, findings, critiques and produced files); raw provider
streams, usage ledgers and other private local files stay in the state directory.

### Formatting

Biome 2.5.13 formats development source (2 spaces, 120 columns, LF, single quotes, ES5 trailing
commas, semicolons; lint and import sorting off). VS Code formats on save through the committed
workspace settings, and Codex/Claude Code Stop hooks format changed source when a trusted agent
turn ends. Agents must still run `pnpm format` after editing and before review or commit, and
`pnpm format:check` must pass. See [docs/formatting.md](formatting.md) for scope, WSL editor
setup, hook trust, the smoke checks, and which live checks have been performed.

## Local installation (LOCAL DEVELOPMENT build)

From the client checkout, after `pnpm install --frozen-lockfile`:

```sh
pnpm install:local
```

This clean-builds the client, packs that prebuilt JavaScript into
`local-pack/coldharvest-<version>.tgz` (`pnpm pack:local` does only this step), and installs that
exact tarball with npm into npm's global prefix (`npm prefix --global`). It prints the artifact
path and SHA-256, the installed package directory, the canonical command, and whether the `ch`
shortcut is usable. It is not a registry install and not a link to this checkout: the installed
command keeps working without the source tree or its devDependencies. npm downloads the runtime
dependencies listed in `package.json` from the registry or its cache.
The versioned `@coldharvest/contracts` dependency and its pinned Zod are bundled into the client
from an isolated packaging tree. The exact contract tarball is included for provenance; no server
checkout or separately published contract package is needed.

- Run it again after pulling changes to update the same installation.
- It never uses `--force`. It refuses to replace a `coldharvest` package that is not a ColdHarvest
  development install, or a `coldharvest` command that belongs to another program.
- Nothing is published; `package.json` stays `"private": true`.

Then, from any directory: `ch` (or `coldharvest` when the shortcut is not usable).

## Packaging and the `ch` shortcut

npm owns only the canonical `coldharvest` executable. Declaring an unconditional second
`ch` bin can cause npm to fail on an existing global command.

The package runs no install script (0.1.25: npm 11 warned about the old `postinstall`). Instead the first command of
a standard POSIX/WSL global install (any command but `alias` and `--version`) runs the dependency-free helper
`scripts/shortcut.mjs`, which creates `ch` only when no other `ch` exists, and prints one line to standard error when
it did. It does this once per npm bin directory for each user: the bin directories it has handled, and those
`alias remove` was run for, are kept in `$XDG_CONFIG_HOME/coldharvest/shortcut.json` (default `~/.config`), so a
removed shortcut stays removed across updates. Failure is nonfatal and silent. Native Windows installs expose
`coldharvest.cmd` for WSL setup guidance. No browser, login, dependency-tool installation, telemetry, or network
operation is performed.

| Command | Effect |
| --- | --- |
| `coldharvest alias status` | Reports whether `ch` is usable, absent, owned by another program, shadowed by another `ch` earlier on PATH, or not on PATH. Never runs any `ch`. |
| `coldharvest alias install` | Creates the `ch` link only when no other `ch` exists and reuses ColdHarvest's own link; otherwise explains why `ch` is not usable and changes nothing. |
| `coldharvest alias remove` | Removes only ColdHarvest's own `ch` link. |

A foreign `ch` — another program, shim, symlink, or dangling symlink — is never executed,
replaced, or removed. Shell aliases or functions can still shadow an executable; the helper
never edits shell configuration.

The standalone archive (#169) is `pnpm pack:binary`: the release package, its lockfile's production dependencies
and the official Node it is built with (24.12.0), with a launcher in `bin/coldharvest`. `alias` refuses there and
changes nothing; its README gives the links to make. See `docs/release.md` step 7.

### Removal

Remove the shortcut first, because npm does not own that extra link:

```sh
coldharvest alias remove
npm uninstall --global coldharvest
```

Uninstalling removes only the package and its commands. Research directories, sessions, and
settings stored outside the package directory are never deleted.

## Development and production are separate

Local Mongo is for backend development only. Normal participants always use ColdHarvest's
production service. This client must not ship Mongo credentials, a database driver, a
public no-auth switch, or a selectable backend. A source-only operator/test adapter can
support early work before website authentication exists; it is excluded from the package.

**Local-development build exception (issues #2 and #4/#5).** The owner has expressly authorized one
unpublished, locally packed and installed build labelled `LOCAL DEVELOPMENT`, fixed at build time
to the local backend at `http://127.0.0.1:3030`, so the actual `ch` commands can be tried before
production exists. The current build supports an explicitly labelled development receipt and setup. Issues #4/#5
authorize the remaining local research work, without pretending to implement OAuth. It is never published, has no
`--backend`/`--no-auth` option or endpoint environment variable, and any future public production
artifact must exclude it. The build label and origin are compiled in from `src/profile.ts`;
`pnpm install:local` installs this build.

**Release build.** `pnpm build:release [https-origin]` builds the same client for a hosted service, by default
`https://coldharvest.io` (`RELEASE_ORIGIN` in `src/profile.ts`): the one public origin is given at build time and compiled into `dist/profile.js` (`BUILD_PROFILE`); a value that is not a bare
`https://` origin is refused before anything is built, and nothing at run time can change it. A release build
reaches `/v2` through the website server at that origin (Node's HTTPS client with certificate verification on, no
browser `Origin` header), signs in only as a guest or through the website account device flow (it never sends the
development login), shows no `LOCAL DEVELOPMENT` label or hints, prints its origin where the development build
prints `Endpoint: http://127.0.0.1:3030`, and keeps its accounts and journals beside the development build's, one
folder per origin (`$XDG_CONFIG_HOME/coldharvest/release-<host>-<digest>/launch-accounts.json`,
`$XDG_STATE_HOME/coldharvest/release-<host>-<digest>/…`), so a receipt is only ever sent to the service that issued it. Its
home run index is its own too (`~/.coldharvest-release-<host>-<digest>`, beside the development build's
`~/.coldharvest`), and it serves only its compiled origin. Run
`pnpm build` afterwards to return `dist/` to the development build; `pnpm build` and `pnpm pack:local` are
unchanged.

**Release package (not published).** `pnpm pack:release [https-origin]` packs the release build as the public
`coldharvest` npm package, version 0.1.31, into `release-pack/`: the same runtime files as the development package
except the legacy loopback login `dist/development/`, which no installed command loads, with only the staged copy of `dist/profile.js` bound to the origin (the checkout's `dist/` stays the development
build), a manifest without `private`, development dependencies or scripts (no install script: the first command adds
`ch`), [npm/README.md](../npm/README.md) as its README and the owner's chosen license, Apache-2.0, with the
checkout's [LICENSE](../LICENSE) and [NOTICE](../NOTICE). Before packing it audits the file list
(runtime allowlist, the release `BUILD_PROFILE` binding, the npm README, the Apache-2.0 manifest, LICENSE and NOTICE, no
test or fixture files of ours, no credentials) and the release Terms version, and it keeps a tarball only if npm
wrote it fresh with the audited integrity. Nothing is published.

The release Terms version (`RELEASE_TERMS_VERSION` in `src/profile.ts`) is what a release's first-run notice
accepts. A hosted service issues new guests only for its published Terms version, so it must equal the server's
`publishedTerms` (and the hosted `CH_TERMS_VERSION`), and the two move together whenever the Terms change. It is
`2026-12-14`, the #150 Terms text as revised; `pnpm pack:release` refuses the development placeholder.

Full research outputs and recovery snapshots are retained centrally as well as in the
participant's workspace. The prompts ColdHarvest supplies are not shown on the website, but they are not
confidential (Terms of Use, 2026-12-14); a participant's own hint is shown on the run page. A results-only
backend would not satisfy the continuation use case.

## Not implemented yet

- Server-side session revocation: `ch logout` removes only the local receipt.
- Live native/API smoke results. Bounded source-only smoke drivers exist, but running them requires
  explicit operator authorization; quota/balance preflight is excluded by #4.
- Publication: the release package (`pnpm pack:release`, Apache-2.0) is built and audited, but publishing it is the
  owner's step in [docs/release.md](release.md).
- Interactive checks of the Claude Code/Codex Stop hooks and VS Code format-on-save (steps in
  [docs/formatting.md](formatting.md)).

## Development package publication is intentionally blocked

`package.json` contains `"private": true` (and `"license": "Apache-2.0"`, the owner's choice of 2026-12-13).
The GitHub source repository and the public unscoped npm package are separate things. Keep the root publication
guard intact: only `pnpm pack:release` stages a publishable manifest.
The owner-authorized first prerelease lives exclusively in `npm-preview/`, with its own
distribution license and explicit file allowlist. See [preview release checks](npm-preview-release.md).

Neither making a repository nor running `npm pack` reserves the npm name.
