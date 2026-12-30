# Local research development

### First run (#134, #157)

With no active account, an interactive `go`, `run` or `target` shows one anonymous notice
the same however the CLI was launched ("Your runs are public. Until you sign in they are shown as "anonymous": create
an account at coldharvest.io, then run `npx coldharvest login` (or `coldharvest login` after `npm install -g
coldharvest`).", then the contribution notice, which says that everything a run uses and produces, its exact prompts and model inputs
included, is public by default, accepted as `LAUNCH_CONTRIBUTION_VERSION` 2026-12-13-launch-v3; an account that accepted an
older version is asked again before it researches), then "By continuing, you accept the Terms of Use at
coldharvest.io/terms and the Privacy Policy at coldharvest.io/privacy." It folds in the whole contribution policy and the Terms: Enter continues as a guest
(a new one, or the retained one) with the policy accepted, choosing Cancel exits having done nothing, and Escape or
Ctrl+C interrupts (exit 130). A new guest is requested with the accepted Terms version (`termsVersion` in
`src/profile.ts`, go-v2.25); a hosted service refuses a new guest whose version is not its current one,
and the CLI then says to update it. A release build sends `RELEASE_TERMS_VERSION`, which must equal the server's
`publishedTerms` (and a hosted `CH_TERMS_VERSION`); the development build sends the local server's
`placeholder-localhost`. The release value is `2026-12-14`, the #150 Terms text as revised, and `pnpm pack:release` refuses
the placeholder. When the Terms change,
the server's `publishedTerms` and `RELEASE_TERMS_VERSION` move together. It is separate from `LAUNCH_CONTRIBUTION_VERSION`. An active account or guest never sees the notice. Signed out, `setup` shows it
too when it starts a new guest; signed in, setup asks the contribution consent as for any account. `ch login` later attaches guest runs to an
account, whether new or existing. Provider access is one screen of four rows (each provider's subscription
and API key): at most one row per provider, rows deselect, and Enter needs one. The work type is one
choice, not asked while only one is active (MVP: open problem). Fields are the website's disciplines under an
"All fields" checkbox, checked with the list hidden: unchecking shows the list with nothing selected,
re-checking selects every field and keeps the list, and Enter needs a selection. When a
research command finds setup incomplete (the contribution notice not accepted, no provider enabled, or an
API-key start route without its key on this machine), it finishes setup inline. It asks only for what is
missing: the full notice and consent, provider access, the default provider, the BYOK advisory and the key.
Stored work types and fields are kept. The
command then continues into `go`, including its route-check offer. Outside an interactive terminal these
commands print the same message and exit status as before. Setup state lives under the XDG config and state
directories, so a second `npx coldharvest go` skips setup.

Setup checks the native harness of each enabled provider (`codex` for OpenAI, `claude` for Anthropic) with
`--version`. Below Claude Code 2.1.314 (the version computation solves already require) or Codex 0.177.1 (the
first that runs the frontier `gpt-6.3-astra` on a ChatGPT account; 0.174.0 refuses it), or when the harness is
missing, setup shows the exact command (`npm install --global @openai/codex@0.177.1` or `npm install --global @anthropic-ai/claude-code@2.1.314`).
This is an offer, not a version gate: an older harness the participant keeps still runs, subject to the client's
behaviour checks, and there is no maximum. Setup runs the command only after confirmation (never preselected),
in the foreground on the participant's terminal, never with sudo or `--force`. A failed install prints the
command and the error, and offers Retry, or setting that provider aside for this setup. Setting a provider
aside is honoured even when an older harness remains installed. After an install, subscription access can hand
the terminal to the harness's own sign-in (`codex login`, or `claude` with `/login`). A failed sign-in offers
the same Retry or set-aside choice. API-key access uses setup's key question. A provider set aside is left out
of the settings setup saves; run setup again after installing it. An unreadable or unorderable version is not
offered an install; the route check reports it. The probe, install and sign-in resolve the harness on the absolute
`PATH` entries only, skipping any `node_modules/.bin` (which `npx` puts first), and run from setup's private
state directory, so a project-local program is never probed or handed a sign-in. Version reads, profile and
route checks, preparation and dispatch resolve the default `codex`/`claude` the same way, and run it with that
filtered `PATH` (c#153), so the program setup checked, and the `node` or tool it starts, is the one every later
command runs; a configured executable path is used as given. The probe directory (`harness-probe`) must be a real
directory owned by this account with no group or other access (otherwise setup stops and says to remove it), and
on WSL not on a Windows drive (setup says to move the storage). When an install succeeds but an
older copy earlier on `PATH` still answers, setup names it and keeps it instead of retrying.

### Guest launch accounts

On interactive research commands, an installation without an active account can
enroll as an anonymous guest. The participant and its receipt use the existing
launch session machinery and owner-only account file; the pending enrollment
can be replayed after a lost reply. The existing expiry and revocation mechanism gives guests a one-year sliding idle window.

With the isolated website enabled, `ch login` from a guest opens the ordinary
browser CLI authorization flow with explicit research permissions. If creating a new account, enter the terminal
code during signup, then approve the CLI request. The guest becomes that
account in place, and the credential is replaced. If the device grant expires,
restart browser sign-in; an upgraded account can reauthenticate without a guest. An existing account login attaches this install’s guest history in one server transaction; finish or close any active guest workflow first. Until confirmation the guest receipt and its local research stay intact. On a standalone development server (no website research, not hosted) the development login attaches it the same way, with the same notice and pending claim; the server accepts that claim only from the configured development identity's own development session. Where a website serves research, only a website sign-in attaches guest research. An account that has never chosen its research settings takes over the ones this install's guest saved (work types, fields, provider access and default provider) when it signs in, so login asks only what is still missing: the contribution consent, which stays each account's own, and any API key the account lacks.

**Since server #50 B06 the installed commands run the go-v2 controller** (`src/launch/commands.ts`; see
"The go-v2 (launch) modules and their coupled suite" below). The go-v1 sections of this document describe
code that is still in the tree, with its tests, until its removal, but that no installed command reaches:
`src/app.ts` dispatches `login`, `setup`, `logout`, `go`, `run`, `target`, `resume`, `check`, `seed` and `sync`
to go-v2 (`sync` writes the go-v2 results folder since server #67 H03). The go-v1 tests reach the go-v1 controller
through the test-only entry `test/helpers/go-v1-app.mts`.

Issue #5 implements issue #4 sequentially. B01 supplies parsing, journals and contract codecs.
B02 adds development receipt login, local setup and offline login/expiry checks. B07 connects `go`
through the complete initial round. B08 adds latest-only `resume` and service-authorized maintainer-only
`seed N`.
`resume` rejects every ID/path argument. `seed` accepts 1–100; cached capability flags never grant
server authority. The B09 coupled suite includes the actual packed/installed CLI against the
accepted companion Fastify and isolated Mongo; live provider smoke remains a separate operator gate (the capped checks named in `AGENTS.md` aside).

## Development account and setup

The only service adapter is fixed to `http://127.0.0.1:3030` and requires the compiled
`LOCAL DEVELOPMENT` profile. Login uses the accepted devLogin route and displays the server-issued
account as development-only. It never opens a browser or claims a GitHub identity. A persisted
idempotency key and client body allow an explicit retry after a lost login reply.

Setup stores full intentional preferences with the server base revision. One enabled provider
becomes default; two require a stored explicit choice. Setup never probes allowance or balance.

Under go-v2 (server #51) setup first reads the service's registries and asks its registry questions, each
with the stored selection as its initial answer (#157): the work type to research (one choice, asked only
while several are active), the fields to scout in (an "All fields" checkbox, which also follows the registry
as it grows, over the website's disciplines; Enter needs a selection), and the provider access to use (each
active provider with each access mode this client has an adapter for; at most one mode per provider, and Enter
needs one). `src/launch/registries.ts` reads the pages and holds each record to its reference; the client keeps
no list of its own. A stored entry that is no longer selectable is named and left out of what is saved. Setup
never broadens a named field selection by itself: a named field list whose fields are all gone starts with
nothing selected, and nothing is saved until a field is chosen.
The whole selection goes to the service as one settings change on the stored revision. A scripted caller
that answers provider access one provider at a time (the live gate, older tests) keeps the stored work
types and fields.
Launch contribution acknowledgement covers public full/partial research, exact prompts, model inputs and typed target descriptions; the retained go-v1 setup notice is historical.
API-key setup additionally records the approximately-$30 advisory, which is not a cost estimate.
Declining leaves login available and prevents research. CH credits fail explicitly without fallback.

`go` scouts within the stored selection. A stored work type, field or provider access that the registry no
longer offers is left out by the service, and the start says which ("Not available any more, and not used
in this attempt"); with nothing left the service starts nothing and the command asks for setup. `go
--work-type KEY` and `go --field KEY` (each repeatable, at most 100 of each) select for that one attempt
without changing the settings: `scoutingOverride` in `src/launch/registries.ts` checks every named key
against the registries before anything is journaled (a key that is not available is refused by name), and
takes the half that was not named from the stored settings without entries that are gone. Settings that
scout every field supply every active field, up to the contract's 100 keys for a one-off selection; past
that, the fields have to be named. The effective selection is on the invocation's plan and in every scout
task's instructions.

`go --subfield FIELD.SUBFIELD` (#189, go-v2.58; repeatable, at most 100) narrows a field to the subfields named,
spelled as the homepage spells them (`mathematics.combinatorics`). A subfield names its field too, so `--field
physics --subfield mathematics.combinatorics` is Combinatorics or any of Physics; an extra `--field mathematics` changes
nothing. The client checks only the spelling and that the field is available; the service is the authority on which
subfields exist and refuses an unknown one by name, and nothing starts. The selection holds through every scout
cycle and retry and is never broadened: when nothing eligible is left, the attempt ends saying so ("Nothing eligible
matches your selection"), with no internet search. Clients before 0.1.8 refuse `--subfield` as an unknown option.

Receipts, expiry, per-account keys, preferences and disclosure versions live in
`$XDG_CONFIG_HOME/coldharvest/local-development/accounts.json`, falling back to
`~/.config/coldharvest/local-development/accounts.json` for absent/relative XDG_CONFIG_HOME.
This is a restrictive POSIX/WSL file fallback: owned 0700 directory, owned 0600 regular file,
no final symlink/hardlinks, bounded validation, queued atomic writes, file and directory sync.
Native Windows fails closed until an appropriate credential facility/ACL implementation exists.
Failed staged writes/locks require reconciliation; never erase them to retry unknown work.
Logout first asks the service to end its session (go-v2.62 `sessionRevoke`, once and best effort), then clears the
local receipt and keeps keys/research. If the service cannot be reached or does not offer that, logout still completes
and says the session could not be ended. Pending uploads still require their original account.

The first-workflow helper persists the exact request before sending, carries only intentional
settings plus base revision, and durably pins the authoritative response/plan before continuing.
A stale settings conflict preserves the local intent; there is no automatic rebase. If server
preferences require missing local credentials, the helper pauses without silently disabling a
provider. CLI `go` uses this helper. Model/effort policy is server-authoritative, never locally fabricated.

## Native solve platforms

Codex app-server and Claude Code computation solves run on Linux, WSL2 and Apple silicon macOS. WSL1 reports `linux` too but lacks the Linux namespaces the sandbox needs; it is told apart by its kernel release (`…-Microsoft`) and refused, with the `wsl --set-version` step, before anything is sent (#58). On a host that cannot solve, fresh `go`, `run` and `target` are refused before any service call, and `resume` delivers saved provider receipts and pending uploads without taking a lease or dispatching anything new; pending choices and recorded dispatches stay as they are (#57).
On macOS each adapter confines command writes to the solve workspace and its temporary files with
Seatbelt and denies command network access. Both require the system Python 3 supplied by the
macOS developer tools and a user launchd domain. Each solve owns a temporary launchd job. Its
resource coalition tracks detached commands through completion, interruption or loss of the client.
The job runs the installed sandbox probes in the same launchd domain. The Claude process receiving the prompt must report settled settings that match the isolated launch configuration,
including permissions supplied by managed settings. The temporary settings response stays
in memory. No model input is sent by these checks.
Fresh solve commands probe job startup and teardown before contacting the service. Each adapter repeats the check before preparing a native solve. Lean verification uses a separately pinned toolchain for the host platform.

The client counts logical file sizes, including macOS resource forks, and checks free space during execution. The evidence format carries a single byte stream per path. A file with an additional resource fork counts as an omission, and an affected Claude runtime stays at its recorded original location. On APFS it credits
zero allocated blocks toward the free-space reserve because cloned files can share their extents.
Mac mounts share one reservation pool, bounded by the least available space across the participating
volumes, since multiple APFS volumes can draw on the same underlying container. A lost client or an
unconfirmed stop keeps the solve's reservation charged while its coalition survives. Subsequent
admissions check the recorded boot session and coalition before reclaiming the grant.
The optional per-command diagnostic helper requires Linux. On macOS the workspace and runtime
allowances are available in `diagnostic.json` and the solve-wide limits still apply.

## Local solve disk space

The client keeps 1 GiB free on each writable volume. It budgets for the private capture and a staging file on the execution evidence volume, the durable public copy on the blob-store volume and, for Claude Code, a separate 2 GiB private runtime copy on the execution evidence volume. On the workspace and runtime volumes a lane can use at most half the current free space above the host reserve, up to its pinned limit and the remaining shared budget after evidence is reserved. Overlapping lanes draw from the same budget under an admission lock. When a lane leaves, the next admission measures free space again and conservatively backs the outstanding lanes. Unrelated disk writers can still consume space between live samples. The receipt identifies the affected volume and capacity limit when one stops a solve. With a scratch pin above 2 GiB, the Claude runtime copy records omitted file and byte counts in `runtime-omissions.json` before reclaiming its temporary directory. A copy or I/O failure preserves the original runtime.

Each delivery group, including a resumed delivery, also claims its actual write size on the blob-store volume and any staging volume before copying it. If space is unavailable the local receipt is retained for `ch resume`. Concurrent lanes only credit occupied file blocks on volumes known to have exclusive allocations.

For a noisy negative control, the subscription solve prompt asks the model to run `python3 -I "${COLDHARVEST_BUDGET_STATUS%/*}/diagnostic.py" OUTPUT -- COMMAND [ARG ...]` inside its ordinary command sandbox. The command writes the named workspace-relative file. Put a shell redirection inside the guarded command. One guarded diagnostic runs at a time per solve. It enforces an individual file-size limit and samples aggregate workspace and runtime growth, aiming to leave a quarter of the remaining allowance for recovery. A burst between samples can reach the existing hard stop. The guard limits only the command and its descendants. Reaching that limit returns exit 125 and the measured path and size to the same solver. It can clean up, checkpoint, or submit with the time and calls already left. A guard that cannot confirm cleanup requests a terminal stop. Unguarded commands and complete proof certificates use the ordinary pooled allowance and host reserve.

### Request budgets (#150, go-v2.25)

The service budgets /v2 requests per participant, or per website-proven address before sign-in (loopback is
exempt). A refusal is `RATE_LIMITED` (429, `retryAfterSeconds`, `Retry-After`); the service still sends earlier
clients `FORBIDDEN` with `retryAfterSeconds`, which this client treats the same. `LaunchService` waits the hinted
seconds and resends the same request, at most `throttleLimits.retries` times and only for waits up to
`throttleLimits.waitSeconds`; a command says once that it is waiting. A longer or repeated refusal ends the command
with one line: the service's own words and the wait (a refused new guest adds the login command, since the new-guest
budget is per address). A refused sign-in budget (new guests and account
authorization, which the service keys by address, with windows up to an hour) is kept in the profile state's
`service-holds/` folder, one private file per budget and at most 24 hours, so a rerun inside the window is answered
with the same line without sending the request again. Research budgets are not kept: their waits are short and a
command takes them itself.

An error reply that is not the service's JSON came from something in front of it (the site's firewall or gateway).
`LaunchService` keeps its HTTP status (`edgeStatus`) and the code stays `INVALID_RESPONSE`, so nothing is retried or
settled differently. Below 500 it is a refusal before the service: the command ends with "The site answered HTTP 403
before ColdHarvest did (a web page, not the service's reply), so this upload never reached it." A gateway's 5xx may
come after the request reached the service: "The site answered HTTP 502 in place of ColdHarvest's reply (a web page),
so it isn't known whether this upload reached it." Both say "request" for anything but an artifact's registration,
chunks or finalize (a run's or a proof file's), and are followed by the usual resume line; `--json` carries
`edgeStatus`.

### Usage-limit pauses (go-v2.32, client-go U1c)

A solve the provider stops at its usage limit (a settlement cause `capacity_exhausted` or `billing_exhausted`) on a
go-v2.32 or later plan starts nothing new: the other lanes finish and deliver, and the service pauses the attempt
(`pauseReason: usage_exhausted`) with the stopped task's replacement held for `ch resume`. The driver stops with
`usage_exhausted` and gives the lease back as `client_usage_exhausted`; it never sends a pause over the service's own.
The command prints one line per stopped provider: a subscription "You've hit your <Provider> usage limit (resets
<time>). Your work is saved: run ch resume then." ("when your usage resets" when the provider did not say), an API key
"Your <Provider> API credit ran out. Add credit, then run ch resume" (no period after a command). The reset is read from Claude Code's
`rate_limit_event` (`resetsAt`, or the latest rejected window) and Codex's `account/rateLimits/updated` (the latest
used-up window), kept in the local receipt and journal execution (`usageStop.resetsAt`) and never uploaded. Before
that reset, `ch resume` delivers what this machine owes, then prints the time left and dispatches nothing, takes no
lease; `ch resume --now` tries sooner. Older plans keep the role's failure flow.

### Usage as a share of a plan week (go-v2.44, client-go U3)

A go-v2.44 plan pins the published conversion to a $200-plan week (`usageConversion`, null when none is published;
older plans omit it). A command's end card then puts a `Usage` row before `Cost`: for each provider whose subscription
it used, the API-equivalent dollars of its subscription executions (API-key spend and dispatches refused before
execution excluded) divided by that provider's `microusdPerPercent`, in the contract's words
(`weeklyUsageText.share`, "≈4% of a Claude Ultra week (estimated; …)"). When any of those executions has no complete
estimate the share is a lower bound (`weeklyUsageText.atLeastShare`) and is not shown below 0.1%, as the run page
does. The dollars stay as the secondary figure. A `Your week` row ("now 71% (Claude) · 40% (ChatGPT)") gives each
provider's current weekly window from the invocation's own raw streams (Claude Code's `rate_limit_event` seven-day
utilization, from `unifiedWindows` or a report naming that window; Codex's 7-day `account/rateLimits/updated`
window). Each stream is searched from its end, a bounded chunk at a time, for its last reading. Lanes run in parallel
and an invocation can resume after its week reset, so the current window is the one with the latest stated reset (its
highest reading), and a window that has already reset is not shown. It is account-wide, includes everything else run
on the subscription, and is shown on this machine only.

### Subfield helpers (go-v2.48, #158)

After starting the default disposable frontier gate, use `node scripts/live-gate.mts "$GATE" --authorize-live-calls helper-check` for a single synthetic counterexample with the staged helper prompt. This publishes nothing. It requires a whole-execution spend bound and the shared session ledger. Current Codex CLI reports no such bound, so admission stops before dispatch.
With go-v2.59, eligible runs count toward a refresh even when the participant supplied a hint. Raw hints stay out of the helper evidence; from go-v2.66 the writer's inputs mark each hinted run (`hinted`), whose lessons must not restate its hint. A helper is due after `helperRefreshInterval` (10, go-v2.66) eligible public runs beyond its last version. A run says nothing of helpers when it starts (go-v2.66). After eligible research finishes and the attempt is saved (its results folder and attempt record written, its evidence delivered), the first frontier subscription route can write a due helper as the run's wrap-up: the critique's step stays open while the run is saved, then reads "Critique and wrap-up", its line shows the combined time, and the end card follows. A run that is not saved writes none, and its critique closes as usual. After the wrap-up's line, the run names the helpers that became due while it ran (those already due at its start are left out; another participant's run finishing meanwhile can count too): "The <subfield> helper became due for a refresh during this run (10 eligible public runs since the last version)." It names none when the start's preview was unavailable and no refresh follows, and the refresh's outcome stays in its records (the usage ledger's `helper` role, a kept failure). From go-v2.66 a solve given helpers may report the lessons it used and rejected (`helperLessons`, optional and partial); the client binds the report to the helpers given (`helperNoteLines`, each note's line count) and names a report outside them (`helper_lessons`) while the solve can still fix it. The service flips a fair coin once per run with helpers to give (`pinned` or `withheld`); a withheld run's solve has no helpers. An interrupt then stops only the wrap-up. The writer reads public evidence and a prior note from one server snapshot. It runs separately from the attempt and its local usage ledger carries role `helper`. Writer failure leaves the research result intact. A later eligible run can retry.

After migration 0046 and helper policy activation, an administrator can run `ch helpers refresh --due` for bootstrap or `ch helpers refresh --subfield mathematics.combinatorics` for one due key. Both use the active subscription route and attribute the note to the administrator.

### Human hints on `run` (go-v2.46, #148)

After the run preview, an interactive `ch run` asks "Anything the solvers should know? Enter an idea or a path to
a text file. It will be public. Press Enter to continue without adding a hint." A single-line answer naming an existing
file (quoted or escaped as a terminal drags it in) sends that file; an answer that reads as a path (`/`, `~/`, `./`,
`../`, or one word ending like a text file) but names nothing is asked again; anything else, LaTeX and quotes
included, is the hint's text. `--hint "…"` and `--hint-file <path>` give it without the
question; outside a terminal nothing is asked. The text is trimmed and at most 4,000 UTF-8 bytes. A file is one text
file of at most 100 KB (102,400 bytes) decoded as UTF-8, with a publishable base name; a folder, a PDF, a binary or
non-UTF-8 file, an empty file, and any control character but tab, LF, FF and CR are refused before anything is
sent (`run-hint.ts`, then the contract's `hintSchema`). Because a hint is published, it is screened as publication
is: no receipt, provider key or pending-login code saved on this machine, nothing publication's scanner reads as a
credential (text, Markdown, JSON and configuration structure), and no file in or linked into a credential folder. The start sends `hint`, which the service writes into the
run's plan; every solve, preparation and critique input then carries it from the plan (so a resumed or re-critiqued
run gives the same hint) as a labelled section after the task input: a human suggestion that may be wrong, and, for
a critique, a request to say whether the hint did the hard part. A hinted run is not asked the same-configuration
"Run anyway?"; every other warning (go-v2.50) is still confirmed. The end card's
`Hinted` row says so. A hint the service cannot keep (413 `BODY_TOO_LARGE`) starts nothing and exits 2.

### Hints on `verify` (go-v2.66)

`ch verify CH-N --hint "…"` and `--hint-file <path>` take a hint as `run` does: read, size-checked and screened for
credentials before anything is sent, because it is published with the check. A supplied `--proof` takes none: the two
are refused together before any service call. The start sends `hint`; the service freezes it into the check's context
as `proofHint`, and the card before the check says so. Only the proof formalizer's rounds read it, with a line saying
it is a provided hint that may be wrong; the estimate, statement, review and back-translation inputs drop it, so a
hint never shapes the frozen statement. A saved unfinished check started with another hint, or none, is not continued
with this one: as with a supplied proof, the participant is asked to set it aside (never with `--yes`). A hinted check is never a re-review, whose proof would stand without reading the hint; a reused approval's
proof rounds read it, and the hint is said before that check is agreed to. A sign-in made
before go-v2.66 cannot record a hinted check, and the command says to log in again.

### Shared problem history (go-v2.59)

Once the problem is selected, `go` and `run` draw on the same eligible public work. A new hint is optional.
Preparation and solve see up to three distinct prior suggestions, subject to the remaining input budget.
Each keeps its run ID and number. A file may be a prefix of up to 4,096 UTF-8 bytes. The client labels
these ideas as untrusted and asks the models to check them independently. Only a hint supplied for this
attempt goes directly to the critics and sets the Hinted label. `--fresh` skips the earlier research,
suggestions and subfield lessons. Its own hint still goes to the models and the run can help later attempts.

### Interrupts, crashes and time limits (go-v2.33, client-go U1b)

Ctrl-C stops the providers, delivers each stopped task's receipt (`participant_interrupted`) and pauses the attempt
with that reason; when everything was delivered the command prints "Stopped. Your work is saved: run ch resume to
continue, or ch close to end it." A crash, a power loss or a lapsed lease leaves dispatches `unknown`; on a go-v2.33
plan the reconcile prompt offers "Continue in a new session" beside closing. Continuing sends `resume` with
`replaceUnknown: true` only while the unknown calls are the ones shown (else it asks again): each closes as
`dispatch_replaced` (a result it delivers later is evidence only) and its slot restarts from its accepted input; the
lost session's in-session reasoning can't be recovered. A plan that cannot be read leaves the decision for later. Before a
provider's stated usage reset (and without `--now`) continuing is not offered, because it releases every held
replacement; closing stays available. It waits out `WORKFLOW_ACTIVE` for one lease term (up to
100 s); `INVALID_TRANSITION` means nothing is left to replace, and the attempt is looked at again. A solve whose
`task_timeout` came after its session's `elapsedMs` reached the profile's `deadlineMs`, like a usage stop, admits
nothing new from the moment the adapter reports the stop until its delivery says whether the service held a
replacement for its slot. When it did, the other lanes finish and, once the service pauses the attempt, the command
prints "Time limit reached after <elapsed>. Your work is saved: run ch resume for one more session (up to <deadline>),
or ch close to finish here."; when it did not (no extension left, an older plan), it says "time limit reached, and
this attempt has no extensions left." and scheduling goes on. A stop that only ran during `resume`'s own reconciliation
ends the command the same way, whatever `--now` said. A start refused by an open paused attempt says
why it paused (usage limit, Ctrl-C, time limit, unknown outcome, lapsed lease). For `go` and `run` (go-v2.78) the
lines say the open attempt may be running on another machine, offer the next numbered slot to a signed-in account
that is not a guest, then `resume` (here, when this machine started it; otherwise on the machine that did), and
`close` last; other starts keep the resume/close choice.

### Server restarts and lapsed leases (server #164, client-go 164a)

A lost or failed heartbeat never stops a provider that is running (#57 R3d). Once the lease does end without a
release (no reply before the confirmed window closed, or the service says the lease is no longer this command's),
the command says so at once ("Lost contact with the service. Provider work on this machine carries on; its results
are kept and delivered once the service answers again."), lets every running provider finish and keeps its result.
Unless another command's live lease now holds the attempt, it then asks the service again (2 s, doubling to 30 s,
for up to 30 minutes) and, when it answers, drives on as `resume` would: kept results are delivered before the
lease is taken back, nothing is redone, and the attempt finishes with no participant action. An ended sign-in, a
lasting refusal or no answer within 30 minutes ends the command with its next step as the last line: what is saved
and that `resume` delivers it and continues, with nothing redone or paid for twice.

One command at a time drives an attempt on this machine: each holds a lock per invocation (`attempt-locks/` beside
the journals; the holder's PID and start time, taken over once that process has ended). A `resume` started while
another command is still driving the attempt stops before anything is reconciled or sent: "This attempt is still
running in another terminal (pid N). Let it finish; it will tell you when to resume." A command on another machine
cannot be seen; for it the unknown-outcome prompt says what continuing costs ("starts the lost work again in a new
session and costs again") and preselects "Wait (exit without changes)", which changes nothing.

### Maintenance windows (go-v2.54, server #164)

A service with a maintenance window ahead refuses new long work from three hours before it (`MAINTENANCE_SCHEDULED`)
and all work during it (`IN_MAINTENANCE`), with the window. The command ends on the contract's own line in local
time ("Maintenance at 14:00 (in 2 h). New runs are paused until it's over so none is cut off midway. Try again after
15:00."), the operator's note made safe for the terminal. Work already under way is told once per command, from the
`x-coldharvest-maintenance` header on any reply, that the window may interrupt it and that its progress is kept.

### Preferred models (go-v2.55)

`setup` and `check` ask whether the participant's Claude plan includes Mythos 5.2, and (#193) Opus 5.6 the same way at
the same cost: one small subscription task each, said
beforehand ("one small task, a tiny amount of your plan"). #179: it is an access probe on the post-solve novelty lane,
with Mythos in its place at low effort: it asks for the shortest output at once, with no status line and no retrieval
tools offered, a limit of two tool calls and a 4,096-token output budget (both told, as a subscription harness enforces
neither; the check stops a probe its adapter reports past the limit) and a three-minute deadline. Earlier clients ran the route check's novelty task at the lane's own
effort (high), with a status call, a web search and a full assessment, which took a minute or more. Under
`COLDHARVEST_CHECK_LIMIT_USD` it runs only on a route bound within what is left of the limit; no subscription route
has a bound, so under any limit it is not run (the live gate runs every client command under a zero limit, so its
`account` part never runs it). The model answering reads as available; the harness's typed `model_not_found` before any model
output reads as unavailable; anything else keeps the last answer. #179 W8h: when Claude Code refuses the probe's own settings before the model answers, on affirmative evidence (its
standard error refusing the effort argument before a session began, or a session begun at another effort than asked),
the probe runs once more at its lane's own effort, within what is left of a check limit. The announcement says it may, the
result says it did, and both runs' spend is counted. An exit before a session without those words may have followed a
provider request, and a request the provider refused is no evidence about the settings (a typed `model_not_found`
can arrive without its code), so neither is run again. A refused setting reads as unclear, never as unavailable. The answer is kept with the account on this machine (`modelAccess`, with when it was found) and sent with
every start and run preview to a go-v2.55 service, which stages Mythos only for a plan that has it and Fable 5.2
otherwise. #179: once a probe has found Mythos in the plan, `setup` does not probe again and says when it was found;
it probes again when the client pins another model, when the last answer was unavailable, after a run the plan
refused (which records unavailable), and with `setup --recheck` (not in the help). `check` always probes. A run whose
plan refuses Mythos midway settles that task as `model_unavailable`: the service closes the attempt, the client
records Mythos as unavailable, and the command ends "Your Claude plan can't use Mythos 5.2 right now; run the same
command again to start on Fable 5.2." (`resume` cannot change a pinned model.) #193: Opus 5.6's answer is kept and sent
the same way ("Your Claude plan includes Opus 5.6"), but the plan refusing it is no `model_unavailable` close: that end
and the service's fallback are about Mythos.

### Carried solve files (go-v2.35, client-go U2)

A stopped solve's retained scratch is finalized as its snapshot before the failure receipt, as for any submitted
solve. Its held replacement's instructions name that snapshot in `context.interrupted` (`cause`, `snapshot`, `note`);
the engine gives the model the note with the rest of the context. Before dispatch the client claims the bytes with the
executor's upload grant and downloads the snapshot's entries into the prepared execution's private `carried/`
directory (each staged under a short name, then renamed). A computation solve's scratch then receives its own copies
under `continuation/interrupted/<relativePath>`, refused before any byte is written when they would leave the volume
under the 1 GiB host reserve. Files a resumed session itself carried are carried at their first place again, not nested
deeper, unless the session wrote its own file there. An entry with a name a harness loads as instructions or
configuration anywhere in its path (`CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENTS.override.md`, `.claude/`,
`.codex/`, `.agents/`, `.mcp.json`, compared by the contract's `transportPathKey`) or an unsafe segment is not
written. Findings may cite every entry's artifact id, as a continuation's inputs are cited. A carried successor waits
in `awaiting_input` and prepares its own input; attempt 1's preparation is adopted only when the retry already has
accepted input (R4).

### Choosing a target (go-v2.30–go-v2.39, client-go E2, HW-C)

`ch run CH-N` is open to every participant from go-v2.39 (HW1) and is listed in `--help`; `ch target` stays
admin-only and unlisted, and a participant's FORBIDDEN for it is one line: "This command isn't available yet. Use ch go
(or ch go --choose to pick a candidate)." Before anything is allocated, `ch run` reads `previewRun` with the routes the
start will send and prints the service's `text` as is: earlier attempts on the current statement by exactly this
configuration of current frontier models (each provider alone or together), and from go-v2.50 (RC1) its `warnings`:
resolved elsewhere, settled as stated, no longer listed, a proof on record, 5 stars, a flagged statement, a confirmed
duplicate. None refuses the run (the owner: warn, never block). Any number of the catalog can be run: an entry never
put on a scout menu becomes a target under its own number when the start is sent, and an entry whose question a
target already holds runs as that target (the line before the preview names it when its number differs). With any
warning an interactive terminal asks "Run anyway?" (default No). Outside one, a `warnings` entry starts nothing and
says to run it again with `--yes`; a repeat by this configuration on its own is only warned about and starts. `--yes`
answers "Run anyway?" in a terminal or outside one: the warnings are printed and the run starts. `NOT_FOUND` says "CH-N is
not a catalog problem that can be run." (exit 2): no problem has the number, or its entry cannot become a target. A previewed run prints no start-time warnings again. A `go --choose` switch reads the preview only for its go-v2.50
`warnings`: one is printed and asked about ("Run anyway?"; outside a terminal nothing is started and the command names
`--yes`). Otherwise the service's start-time warnings are printed as they come, never with another question:
`workflow.priorAttempts.text` and `workflow.difficultyWarning.text` for that run, `workflow.priorAttempts.text` when a
`target` proposal awaits confirmation, and the next candidate's `candidateTitles[].priorAttempts.text` before the `--choose`
question; the other candidates are marked "tried before" in its list. Each reply's `X-ColdHarvest-Contract` header
names the client revision the service recommends (go-v2.37: `recommendedClientContract`, raised only for a change a
participant would update for, never the service's own revision), and `X-ColdHarvest-Release` the newest released version
(0.1.34). A release build compares its own version with the second, and falls back to the first when a service does not send
it; a checkout has no version number to compare and always uses the first. A newer one prints, once per command, "This ch is out of date: run ch update" (a
checkout: "run pnpm install:local in your checkout"). It never changes what the command does.

**Updating (0.1.34).** Nothing updates by itself, and no run start asks an outside site which version is newest: the header
is the only source. A release build remembers the version it named (`update-notice.json` in the state folder), and the next
command in an interactive terminal asks "Update now?" first, at most once a local day. It never asks with `--yes`, without a
terminal, or while another command works on this computer, and a day it was asked prints no notice line either. When the
release it was told of is not served yet, the command the person typed goes on.
`update` (`src/launch/update.ts`) looks up the newest release on npm or GitHub, refuses while work is open here, and says what it will do before it does it. Every command of a release build takes a lock in `command-locks` before its first request,
and an update holds one in `update-locks` to its end; each takes its own before it looks for the other's, so an update never
starts under a command, and a command started meanwhile stops with one line. An npm install runs
`npm install --global coldharvest@X.Y.Z`; when the new version does not start, the old one is installed again. An archive install downloads the
new archive, compares its SHA-256 with the release's `SHA256SUMS` (which catches a damaged download, not a tampered
release), starts it once from a staging folder, and then moves the `coldharvest` and `ch` links that led to the old one: those
on PATH, and in `~/.local/bin`, where the install steps put them. A folder of the new version's name that is already there is
moved aside, never used or deleted. The old folder stays. If the new one does not start, the links go back.

**Paid Codex credits (0.1.34).** Before each Codex step on a subscription, and while it runs, the client reads the plan's limits
(`account/rateLimits/read` and `account/rateLimits/updated`). When only paid credits are left it holds the step as a usage-limit
pause and asks once per command whether to go on with them; with `--yes` or no terminal it pauses without asking. Work the held
step had not finished is lost, which the pause says. A Codex that fails to report its limits is asked three times; without an
answer, or with one that states no limit on an account that may have credits, the step is held as well, and the question
says that Codex may spend credits. Only a Codex without the method starts
unread, and its reports while it runs still stop it. A yes holds for this command, the account it ran as and the very run
that was held; after a held novelty or Lean check it runs that check again. A helper refresh at the end of a run is left out
at the limit and never leads to the question.

**An updated client on an older sign-in (go-v2.79).** Every signed-in request names this client's contract revision
(`x-coldharvest-client-contract`), and each reply names the revision the service served it under
(`x-coldharvest-served-contract`): this client's, when the service serves it and it is above the sign-in's, else the
sign-in's. `LaunchService.revisionFor` keeps the last one per receipt, for the process alone, and every gate on what a
sign-in can record or read back uses it; until a reply names one, it is the saved sign-in's. A reply without the
header (a sign-in, the site's own 503, a service from before go-v2.79), or naming a revision this client does not
know, changes nothing. So where this document says what a sign-in made before some revision cannot do, that holds only
with a service from before go-v2.79 or one that does not serve this client's revision. A start's own body still names
its revision, and a journaled request is replayed with the same bytes under the current header.

### Verifying another participant's result (go-v2.40, HW-C2)

`ch verify <run number>` (or `<result ID>`) names a result by its public run; a selector that is one of the account's
own local attempts keeps its own path. The client reads `findVerificationTarget`: the solver's own result continues as
the solver's verify; a refusal is one line (`leased` names the lease's expiry in UTC, `lean_full`, `not_supported`,
`not_allowed`); otherwise the check uses the solver's `attemptId` in every operation. The service's verification
context stands in for the run index entry with no earlier checks, so no statement approved for another participant is
reused. The informal proof is read from the result's public `snapshotId`, and the Lean workspace is private
(`<verification root>/others/<attemptId>/lean`): nothing is written to a results folder or the run index. The client
renews the result's lease at once and every `verifyHeartbeatSeconds`; a `LEASE_LOST` (another verifier or the solver
took it over) stops the check, closes its saved run and records nothing. A check that leaves nothing to continue
(finished, declined, closed) calls `releaseVerificationCheck`; a saved run (a pause or an interrupt) keeps its lease
until it lapses, and a heartbeat the service cannot confirm before the lease would lapse stops the check and keeps its
saved run, even while a heartbeat is still pending. A saved run, or a start the service replays (which retakes no lease),
continues only after its first heartbeat confirms the lease; a saved draft that no longer exists (it expired idle) closes
its run. A finish this verifier saved is delivered even when the result has since become full. The cards name the solver ("Solved by") and credit the verifier
("Lean by you"). `ch publish` stays solver-only, and the solver's run index and publication keep the solver's own
checks: another participant's Lean is stored on the result and credited on the run page.

Under a go-v2.66 session `ch verify CH-N` (not with `--proof`) first reads `listVerificationTargets` and lists the
problem's public results, newest run first (at most 20; `more` adds that older runs are named by their run number):
each run's solver (or "yours"), outcome, the best Lean check on record and another verifier's lease. Another
participant's result that can be checked now (or whose finished check this verifier saved and has yet to publish) is
offered after the account's own attempts; chosen, it is looked up again by its run number and checked as above, and a
newer result than the one listed starts nothing. With `--yes` the account's one attempt named is checked as before;
with none, the command asks for a run number, keeping `--formalizer` and `--provider`. When nothing listed can be
checked, or the problem has no public result, the "Nothing to verify" line says so; a problem that is not public, an
older session or a listing that cannot be read (said in one line) keeps the earlier behaviour. "Earlier checks of
CH-N" stays local: the listing carries no check of its own.

### Checking another participant's result for prior work (HB31, go-v2.75)

`ch novelty <run number>` (or `<result ID>`) names another participant's public result, by the same selector rules as
`verify` (`publicResultQuery` in `verification-selector.ts`, shared by both): an attempt ID, prefix or `CH-N` of the
account's own keeps its own path, and the solver's own run continues as the solver's check. Before anything is spent
the terminal says whose result it is ("Run N · CH-M · solved by X"), the newest novelty check on it with its date and
checker ("by you" when the service marks it the reader's, `mine`; "(no usable report)" when no provider returned one)
or that none is on record, and that the check is public and credited to the reader on the run page (the reader's handle
as the service gives it, `you`). A usable check on record is not repeated unasked: the consent question
says the run already has one, and `--yes` accepts. A guest or hidden participant (`not_allowed`, or `FORBIDDEN` from the lookup, the
context or the start, which decide whatever a listing said) gets verify's sentence in novelty's words, and nothing
starts. A sign-in made before go-v2.75 (`supportsNoveltyByOthers`), or one the service
answers `PROTOCOL_UNSUPPORTED`, is told to sign in again for a run number, or for a result ID that is none of its attempts, before anything is
read.

The inputs are the run's public record, the service's novelty context, and with `--doi` the one paper the checker
names: it is said to be public before anything is spent, and stands in the check's public input as an unverified lead.
Nothing else is taken from the checker, and no unread sources from this machine's earlier checks. Its pending journal
is this checker's own, under the novelty root; nothing is written to the run index or a results folder. The readable
report goes to `<novelty root>/others/<attemptId>/novelty-<check ID>.md`, published whole, with the check's local
notes; a check finished by `sync` (its pending journal marks it `others`) gets it there too, and without any local
copy the card says the service stored the report. Once the check is stored the client reads the target again
(`findNoveltyTarget` by result) and the closing card adds the run's novelty (`runNovelty`: the status of the result
the run page shows, which on a run with several results may not be the one checked) in the website's words ("No
earlier record found", "Earlier record found", "Related work", "Novelty search incomplete", "Stale check", "Novelty
not checked", with " (corrected)" after an administrator's correction) and whom it is credited to. What a
contributor's check does to it is the service's to decide: a contributor's readable proof of the same or a stronger
result always counts, and its "nothing found" counts only while the owner has no usable report. Corrections are
administrators' alone, on the service; the client has no path for them.

`ch novelty CH-N` lists the problem's public results, newest run first, each with its newest novelty check, and offers
another participant's result that can be checked now beside the account's own attempt; chosen, it is looked up again by
its run number, and a newer result than the one listed starts nothing. With `--yes` the account's own attempt is checked
as before; with none, the command asks for a run number. An older session, a problem that is not public, or a listing
that cannot be read (said in one line) keeps the earlier behaviour.

### Statement fidelity reviews and back-translation (go-v2.42/go-v2.43, VF, VF2)

The statement review also judges the Lean statement against the catalog problem, not only the claim: a
`targetVerdict` (`faithful`, `weaker`, `stronger`, `different`), a `targetNote`, and a six-item `checklist`
(quantifiers, domains and types, hypotheses, bounds and constants, edge cases, Lean junk values), each `ok` or
`issue` with a reason. The review task requires it (`requireFidelity`, so a submission without it is told
`verify_fidelity`), and the verification context's `target` (scope and question locator) is shown with the
catalog problem. A statement approves only under `verificationFidelityApproves`: a clean checklist and a
`faithful` type, or a scoped match whose type is `weaker`. A refused fidelity review says which items were
issues. `verify.md` records the reviewer's model, effort and mode, its claim verdict, each citation's
assessment and reason, the target verdict and the checklist.

Go-v2.53 (#162) says how long each part of a long command usually takes, in the owner's words: "Typical __ · slower
runs __" (the median and the 80th percentile). The client reads
`GET /v2/estimates/stages` at most once per command, only when a part starts, and gives up after five seconds; any
failure, and any part the service does not list (fewer than ten samples), says nothing. `go`/`run`/`resume` say it
once per role, prefixed with the step's label, just before the step opens ("Solving: Typical … · slower runs …"). A role every
enabled provider runs side by side (screen, solve preparation, solve, critique) is given the pooled figure; the scout
and target resolution use their own provider and model's figure when listed. A screen shown in a GO's candidate list
opens no step and says nothing. The read is sent once and never retried or announced, even when throttled; an
interrupt during it stops the command before anything is journaled or started.
Before a fresh `go` or `run` starts, "Whole run · Typical … · slower runs …" sums the pooled
figures of the run's parts (a GO adds the scout; one screen), only when every part is listed. `ch verify` says it
for a new check before the cap question (by the formalizer's model), `ch novelty` before its lookups, and `ch publish`
once its route is known. The client also reports time: `ch novelty` measures from its lookups until both reviews are
back and keeps the value with the pending check, so every finish of that check (a retry, or `ch sync`) sends the
same `elapsedMs`; a check finished after an interruption sends none. `ch publish` measures from its start until the
repository's contents are final, less the time spent waiting on the participant (questions, the repository name, the
GitHub sign-in) and on the estimate read, and keeps the value in the publication receipt and its recovery draft; the public
record (`ch sync`) sends it. Earlier receipts have none.

Go-v2.52 lets a statement that proves more than the catalog problem asks pass. A go-v2.52 review also gives
`catalogClaim` (`requireCatalogClaim`; a submission without it is told `verify_catalog_claim`): for a `stronger`
type, whether the catalog problem's claim, exactly as asked, follows from it (`follows`) and from which conjuncts or
steps (`note`); `null` for any other verdict, which the client leaves out of the stored review. The review's own
instruction gives that question the claim's direction (CH-122584): it is asked of the statement the claim implies, which
is the catalog's assertion for a proof and its whole negation, under the same hypotheses and scope, for a disproof or
counterexample. Settling only a special case still does not follow. Every sentence about it says "the full answer to the
problem", since no record says which direction a claim has. The checklist compares
the items of the asked claim, so an added conclusion is not an issue. An unscoped `matches` review whose type is
`stronger` approves when that answer follows, the checklist is clean and the back-translation judge also says
`stronger`; a stronger review without the assessment (every earlier one) or one whose answer does not follow still
fails, and its cause says so. A passed stronger check is "Proves more than asked" on the end card, in its status line
and in `verify.md`, which also records the assessment.

Go-v2.43 (VF2) adds a blind back-translation after an approving review, on the review lane's route (retrieval off).
The translator (`verify_backtranslate`) receives only the elaborated type and the comment-free source of the
project definitions it uses. The client withholds the theorem name, scope, origin, problem, proof, reviews
and drafter commentary. In `verification-backtranslation.ts`, the client looks up the qualified names in the
frozen `expr-table-v1` table in the statement file and the project modules it imports.

For definitions under section variables (CH-220218 and CH-86748), one `variable` command lists exactly the
parameters Lean included. The client matches the leading binders before the definition's own header against
the variables in scope by name, binder info and order. For multiple anonymous instances (CH-124192 and
CH-125752), the earliest and latest ordered matches must agree for every included binder. A named parameter
can distinguish two instances. If either of two adjacent instances could supply a single binder, extraction
stops. A class name, its printed arguments or a compiler-generated number cannot settle the choice.

Approval requires a complete extraction. Missing or ambiguous source, an incomplete table, duplicate names,
unclear declaration boundaries and project notation affecting sent definitions all stop extraction. So do
`include`, `omit`, command-local or unreadable variable declarations, ambiguous inferred binders and content
beyond the contract limits. The client checks before the first paid review, including on resume. On failure
it sends no partial list, retains the draft and its costs, reconciles any review already started and offers
no re-review.

#179 (CH-55329): after them come the pinned library's predicates the type uses, directly or through those
definitions: the Mathlib Prop-valued definitions, classes and structures, at most 16, the theorem type's own first and
each group in name order, each as its declaration's source lines read by the freeze's audit from the exact pinned
package sources (a class with its fields and their premises), sent without comments. A translator that saw only a
library predicate's name read `IsMulTorsionFree` (which assumes the two elements commute) as injectivity on every
pair, the meaning of `HasUniqueRoots`. They are aids to reading: one that cannot be sent whole, or that does not itself
declare the name (a `to_additive` copy shares its original's source), is left out, and none is needed for a statement
to be sendable. They are kept beside the frozen type, not in it, and read again by every run's freeze, so a resumed
check sends what the first run sent; a re-review, which freezes nothing, sends the project definitions alone.

A separate judge (`verify_backjudge`) compares the translation with the catalog problem, in the direction of the
claim in its context: for a claim that disproves the catalog assertion or gives a counterexample, the expected statement
is the assertion's negation under the same hypotheses and scope. Exactly that negation, or a witness that meets every
hypothesis and violates the conclusion, is `faithful`; a refutation of only a stronger variant, or a witness outside
the domain or missing a hypothesis, is `weaker`; the assertion for a disproof, or its negation for a proof, is
`different`. The expected statement is never narrowed to the part the claim settles: a statement of only a special case
or under an added hypothesis is `weaker`. From go-v2.70 the contract's output rules say the same; before it they said
"the catalog problem as stated". Released clients up to 0.1.24 did not give the direction, so their judge compared a
disproof with the assertion it refutes (`judgeInstructionBeforeDirection`, the exact earlier instruction).
The check records `backTranslation` (each call's receipt,
billed with the review; a failed call keeps its receipt with null fields) in the checkpoint and the finish, and
approves only under `verificationBackTranslationApproves`: the fidelity approval and a judge verdict equal to the
reviewer's target verdict. A disagreement finishes `failed` with both reasons on record; an unusable translation or
judge, or a cap that cannot admit them (the judge's reserve is the largest phase cost so far), leaves the check
`incomplete`. An unapproved statement is never checkpointed. A local approval saved before go-v2.43, a delivery
staged before it whose checkpoint the service refuses (an accepted one still replays), or a check started without
the catalog target, is closed before any further paid work with its files kept on this machine (the
service neither checkpoints nor accepts a proof of it); the next check drafts afresh.

An approval without the fidelity review and the back-translation is never reused. A published pass approved before
go-v2.43 is offered again ("Fidelity review needed") as a re-review (an unpublished one is published first, since a
re-reviewed check has no local approval to publish from). #179: so is a pass the statement review approved whose label is disputed only because the blind judge, or the translation it reads, gave no verdict ("Judge unavailable: re-review offered"); such a label reads "judge unavailable" (the run that saw the stop adds "(provider refusal)" to its stage line, its fidelity line before the proof and an incomplete check's cause; a record carries no cause until go-v2.66), never "fidelity disputed", and a session the provider stopped before the judge submitted its verdict is never taken as one (a verdict `submit` accepted before the stop stands: see the provider safety stop below). So is a pass the statement review approved
whose label is disputed because its judge disagreed (or `different` when that judge's verdict alone made it so, as for
a scoped review approved with `weaker`), when that judge ran before it was told the claim's direction ("Judged without
the claim’s direction: re-review offered"). The check records no client version, so the client reads the judge's
published phase file: it must name that judge's execution and hold `judgeInstructionBeforeDirection`, and not
`refutationInstruction` (a refutation target's judge was told the direction). A missing or unreadable file gives no
offer and holds up nothing else. So is a pass whose label is disputed only because its review said the problem's claim
does not follow, when that review ran before it was told the claim's direction ("Reviewed without the claim’s direction:
re-review offered"; the label would count had it said the answer follows). Only a person can tell a disproof from a proof, so the offer asks and says which claims
it concerns: it is never taken under `--yes` or unattended, nor for a hinted, supplied or another participant's check.
Either of the last three is offered of a pass never published too, but then only where a person is asked, and the
question says that publishing needs a full check first after a re-review; under `--yes` or with no terminal to ask in
such a pass is never offered one. A re-review that stopped without a verdict was agreed to when it started, so `--yes`
takes it up again. So was one declined only because its review said the problem's claim does not follow, when that
review ran before it was told the claim's direction (its published phase file holds `reviewOpeningBeforeDirection`):
`verify` returns to the pass it re-reviewed, once. If the service cannot serve that file, `verify` stops rather than
start a full new check. A judge that knew the direction gave a finding, and a check that is itself a re-review is never offered again, so a
dispute gets one fresh review rather than repeated ones. The re-review: the check starts with no estimate and no re-draft, reads the earlier
check's review input (type representation, cited sources, informal proof) and files back from the service, and
reviews the same frozen statement with `rereviewedFrom`, then back-translates it. The archived review input must
be bound to that exact statement (its surface, a compiler representation, one source per cited hypothesis in order,
each of the shape a fresh review reads and from the cited edition),
or the check drafts afresh. A sign-in made before go-v2.43 is asked to sign in again before `verify` starts anything. Only the review lane is
priced and billed, its route is named before consent, and on an API key a cap
below its reserve pauses before dispatch (a subscription goes on as in any check). An approval checkpoints with `rereviewedFrom` and
finishes `passed` with `inheritedProof`: the earlier formalizer, toolchain, proof receipts and checker are carried
unchanged, every carried file is re-uploaded as the same bytes (the build and kernel-replay logs get new
artifact IDs), and the check's spend is the new review's and back-translation's; one above its cap is not staged
as passed on an API key, and on a subscription the cap takes it. A re-reviewed pass is never offered a paid recheck. A re-review that stops without a verdict leaves the
pass it re-reviewed available for another. A re-review that does not approve finishes `failed`
with only the borrowed statement and its drafting record; nothing is proved. An earlier check that failed its
proof is not re-reviewed: without a fidelity approval it drafts a new statement.

### Lean is the gate: fidelity labels (go-v2.57)

From go-v2.57 what the models found labels a fresh check and does not stop it, with one exception: a drafted
statement both of them call different (the next section). Otherwise only mechanical failures stop it before or
during the proof: a statement that does not elaborate, an unsendable back-translation, `sorry` or an axiom outside
the allowed set, a failed build or kernel replay, the cap, an interruption. A completed review (with its fidelity
review) is always back-translated and judged, and its verdicts and the judge's become the check's `fidelity`
(`verification-fidelity.ts`, the same rule as the contract's `verificationFidelityLabel`):

- **matches**: a clean checklist, the claim matched (or a scoped match whose citations were all read and confirmed),
  and the reviewer and judge agree it is faithful, or agree a scoped core is weaker by design;
- **stronger** (stronger than asked): clean, the claim matched, each check says faithful or stronger with at least
  one stronger, and a stronger reviewer finds the answer to the catalog problem follows;
- **weaker**: a cited edition that could not be read (named in `fidelity.unread`), a citation the review did not
  confirm or assess, or both checks finding it weaker;
- **different**: a check finds it different and neither finds it faithful or stronger;
- **disputed**: anything else, including checklist issues, an unmatched claim, and a judge or translation with no
  usable verdict.

Every label is at least as good as the old rule: a statement `verificationCheckApproves` accepts is labelled matches
or stronger (`test/verification-fidelity.test.mts` checks every combination). A cited edition that refuses or lacks
the cited statement no longer stops the check: the review goes ahead without it (the reviewer is told to mark it
unmatched for missing evidence) and the statement is labelled weaker, naming it; a transient lookup failure still
pauses for a retry. When Lean passes, `verify` exits ok and says "Lean-checked · " and the label ("matches the
problem as stated", "proves more than asked", "fidelity disputed", "weaker than asked", "a different statement"),
with the sentence that explains it in the result card and `verify.md`. `publish` accepts every label and carries
it: `evidence/verification.json` records `fidelity`, and for any label but matches the README's claim box and the
repository's About line say so (proves more than asked, weaker than asked, differs from the problem as asked, or a
disputed match). No one is contacted about a statement in question: for weaker, different and disputed, publish
writes no email draft and says that outreach is offered for results whose statement matches the problem, and no
source byline is read for recipients. For those labels the drafter's scope prose is not stated as the checked
conclusion either: the README shows the exact Lean statement instead, the result card and `verify.md` call it the
proposed conclusion, and a standing-record solve states the incumbent without claiming the improvement. A back-translation or judge call rejected before
it ran stops the check before its proof, since no label can be formed from it; so does a labelled check whose saved
back-translation phase evidence is missing, which the service requires at finish. A labelled
statement is reused for a new proof only when its label is matches or stronger and the two model checks agreed (the
service finishes a reused check only under the agreement rule), so CH-220218's pair is drafted afresh after a failed
proof. From go-v2.78 a re-review follows the full check's rule: its label is recorded, and the earlier proof
stands when that is matches or stronger, also where the two model checks differ (stronger and faithful, CH-124317).
A re-review that does not confirm the statement ran no Lean, so it never reads as a failed Lean check: `verify` says
what it did not confirm and why, and that the earlier check keeps its pass and its record. One declined only under the
earlier rule, which wanted both verdicts equal, is taken up again by the next `verify`. `verify` and `publish` need a sign-in from go-v2.57 on: the
service hands a labelled check only to such a session. `fidelity.redraft` is always null: a redraft is a check of
its own.

### A statement both checks call different

When the statement review and the blind judge both find a drafted statement different from the catalog problem,
its proof would only show a different statement, so `verify` does not start it. That check is recorded without a
proof (`incomplete`, labelled `different`, both verdicts kept), and one redraft follows at once in a second check
(`verification-redraft.ts`). Its drafter reads `earlierDraft` in its input: the statement, both checks' reasons and
the instruction to answer the catalog problem itself. Its reviewer and judge never see the first draft. It runs on
the first check's providers and under what is left of its cap, without asking again; when too little is left, the
rule below applies directly. `earlier-draft.json`, saved before the second check starts, holds the objections and
that cap, so a check interrupted at any point continues under both. When the first check's usage was only partly
measured, what is left of its cap is not exact: with an API key on any route the second check's proof is asked for
first, and pauses with `--yes`, as the first one's would have been. If a provider of the first check is no longer
used here, nothing is redrafted and `verify` says so.

If the redraft is also called different by both, `verify` stops before the proof. In a terminal it asks whether to
prove it anyway (a passing check would be labelled a different statement); without an answer the check stays saved.
With `--yes`, or outside a terminal, it records the check without a proof, and its last line says why and gives the
command, without `--yes`, that asks. A later `ch verify` of the
same result starts from the recorded objections, under a cap of its own, and gets no second redraft (for another
participant's result the objections are read from this machine's own last finished check of it). A statement taken from the archived
Lean of a run is not redrafted, and the stop applies to it. A supplied proof (`--proof`), a statement-only run and a
re-review are unchanged. One check alone finding it different is a disagreement, and goes on as before.

### Cited theorem locators

A cited theorem is read from its edition by its label (`verification-citation-locators.ts`): arabic, Roman and
lettered labels, a list of up to six ("Theorems 1.2 and Lemma 3.4", each of which must be declared there), and an
unnumbered theorem when the edition has only one, or its main theorem. A reference is read whole or not at all.
Places, editions, conditions ("n ≥ 3") and remarks may follow the labels; anything else that still names a result
("Theorems 1.2 or 1.3", "Theorems 1.2–1.4", a longer list) leaves the citation unread, however it is joined on. A
label matches only the same whole label of the same kind: "Theorem II" is not "Theorem II′", nor "Theorem 1.2" "Lemma
1.2". The recorded citation sources say why an
edition was left unread (`unread`), so a form of reference that is not read is told apart from a missing theorem.

## Contract provenance

The installed client consumes `vendor/coldharvest-contracts-go-v2.55.tgz` (776,576 bytes, SHA-256
`aeb3f3c8bae8bc7fd1a838ef796c201df473a6b8299d2041e76e2d60c70ee8d1`) from server
`dd46a415f87655a477ab132de62e8dc07d963ba4`, tree `700e6a27d2144d5ed0cca09c96b65a302d01f0a1` (go-v2.30 prior-attempt
warnings, go-v2.31 admin-only `run`/`target` and the difficulty warning, go-v2.32 usage-limit pauses, go-v2.33
resumable interrupts, go-v2.34 publication eligibility, go-v2.35 carried replacement files, go-v2.36 admin
re-critique, go-v2.37 the recommended-client header, go-v2.39 open `run` and the run preview, go-v2.40 Lean by
others, go-v2.43 fidelity reviews and back-translation, go-v2.44 usage as a share of a plan week, go-v2.46 human hints on `run`, go-v2.48 subfield helpers, go-v2.50 `run` on any numbered catalog problem with
warnings that never refuse, go-v2.52 a stronger Lean statement that passes when the catalog problem's claim follows,
go-v2.53 stage time estimates and client-reported novelty and publish times, go-v2.54 maintenance windows, go-v2.55
preferred-model access).
The complete provenance and source-input digest are in `vendor/contracts-source.json`; the go-v2.50 receipt is
`vendor/contracts-source-go-v2.50.json`; the go-v2.48 receipt (the
763,430-byte artifact, SHA-256 `8294a7e81e86e982735a3eb8bcb7edf7c1c6b83dec453bf20afb6a7833fb2dea`) is kept as
`vendor/contracts-source-go-v2.48.json`; the go-v2.29, go-v2.28 and
go-v2.25 receipts are kept as `vendor/contracts-source-go-v2.29.json`, `vendor/contracts-source-go-v2.28.json` and
`vendor/contracts-source-go-v2.25.json`.

### Publication eligibility (go-v2.34, client-go N3)

Publishing is for administrators (#179, the owner's decision). The service refuses anyone else its publication
lane, eligibility and record calls (403 `FORBIDDEN` with no `retryAfterSeconds`); an attempt's list of earlier
publications stays readable. `ch publish` reads its lane first and
`ch check --publish` reads it too, so either says only "This command isn't available." before anything else is read
or asked; a guest or a signed-out install is refused before any call. Only an administrator gets past that refusal, so
a service with no publication lane staged (`POLICY_UNAVAILABLE`) is said to one as "ch publish isn't set up on this
server." `ch sync` takes the same refusal of a local
repository the service never recorded as not eligible, not as one to retry. `publish` is named nowhere else: not in
`--help`, the READMEs, setup and sign-in text, or any next-step suggestion.

`ch publish` asks the service (`readPublicationEligibility`, with the attempt, its verified result revision and the
selected verify and novelty checks) whether it would record the publication, before anything else: no route is
resolved, no GitHub login made, no consent asked and nothing drafted for one it would refuse. It asks again at the
repository creation boundary, after the selection recheck, since an owner correction can land in between. A refusal
prints the service's `message` as is (its reason's fixed text) and exits with the setup status; an attempt that is
not this account's closed public one (`NOT_FOUND`) says so in one line. Recording still handles `REVISION_CONFLICT` as
before, since eligibility can change after the last read.

### Admin re-critique (go-v2.36, client-go R2)

The hidden command `ch admin recritique <result revision ID>` (`startRecritique`) asks for one more critique of a
stored result whose review is unavailable. Like `seed` it makes no results folder and never solves, so it needs no
solve host and no invocation directory, and a guest or signed-out user is sent to `ch login`. The service decides
who may: a refusal says "Re-critique is for admins" (`FORBIDDEN`); "This result cannot be re-critiqued" lists what
it requires (`INVALID_TRANSITION`: the current revision of a result that needs a critique, has a research snapshot and
no standing review, and whose run is not hidden); and when no open workflow of the account is the cause,
`WORKFLOW_ACTIVE` says the result's critique is still owed by another workflow. The workflow (phase `reviewing`, no
run, one result receipt, one critique task) is driven like any other under its lease, and `resume`/`close` treat it
as the account's latest. The end card is titled "Re-critique complete." (or why it ended), shows the verdict in
plain words and names the critic; it offers no next commands. The service puts the critique on an isolated provider
other than the solver's when the plan has one, and otherwise on the solver's own. The plan holds exactly the
providers of the account's saved setup (each must be offered a route), so the client cannot pin another: with one
provider in the plan the card says that the critic may be the solver's own provider and that a same-provider review is
weaker evidence. Choosing the critic's provider is a server change.

### Novelty headline and result headline (go-v2.29, client-go N2b)

`novelty` records the contract's headline (`noveltyHeadlineLines(noveltyHeadline(reports))`, one report per lane,
`null` for a failed lane, the target's own source left out): "Couldn't find any record of someone else doing this
proof/solution on the internet." or "Found a record of someone else doing this proof/solution:" with its sources, then
related work, what could not be checked and any note. It is derived from the cited sources, never from a verdict label,
and the word "inconclusive" is never printed. `novelty.md` puts the client's evidence reading under it as Details.
Client #48: a report whose verdict, coverage and evidence labels disagree is valid; the client no longer refuses,
repairs or downgrades it. Publish supplies the headline lines in the task's `novelty.headline` (policy v22 states it
exactly), and a check whose headline is found blocks publish. A go-v2.29 solve (inline or compact) carries a required
`headline`: its task context sets `requireHeadline`, so the submit tool names `solve_headline` while the model can add
it, and the compact capture keeps it. From go-v2.30 the server names its newest revision
(see Choosing a target above).

### Ranked scout (go-v2.26–go-v2.28, client-go K3)

A menu scout runs at the models policy's own effort (`roleEfforts.scout`; `medium` in policy revision 21), so the
route check checks the scout's route with the scout's own schema when no other role serves it. The task's output
context carries each menu entry's significance (`inventorySignificance`, one less for defaulted signals, at least 1),
and the client applies the contract's `scoutRankingIssues` to the scout's estimates and picks: a pick of lower
significance ahead of a higher one rated within reach, a star rating outside the estimate, or an unusable pick. Each
is refused with its path, rule and a detail naming only menu part IDs, during the session through the `submit` tool
and in a repair turn's `Corrections:` list, within the role's two repairs. A verification receipt whose subscription
usage record is incomplete settles as a labelled minimum (`spendMinimum`), and the check carries it exactly when its
known spend includes a billed minimum; spend read back from the server then says "at least".

### Private execution telemetry (#110)

After the service accepts a delivery, `src/launch/telemetry.ts` builds that execution's telemetry from its own session
directories only. Responses come from `usage-ledger.json`, carrying the ledger's own coverage reasons. Tool calls come
from `round-trips.json` (timed, solves only) and the archived `stdout.ndjson`, read only when its bytes match the
outcome's capture inventory; a session without a timing record lists its calls from the stream, untimed, and a
damaged frame marks the inventory partial. Results are
read with the adapters' own parsers (Codex unified exec, including a yielded command's exit seen by a later poll, and
Claude Code Bash), and direct Codex `web.run` calls are classified by their arguments. Raw streams are sent only as
name, SHA-256 and size. The harness version is the initialized one when known.

Arguments have the execution, state, sandbox, budget-status, temporary and home directories replaced by placeholders,
as whole path segments only. An argument or tool name is withheld whole when, as written or percent-decoded, it contains a private
input, the session receipt or one of the account's provider keys (also JSON-escaped or base64), the API-key credential
(all arguments of an API-key session whose credential check cannot be loaded), or anything the publication scanner
refuses (key signatures, authorization headers, cookies, signed URLs); an argument is also withheld when it still
names a private local root in an escaped, percent-encoded, base64 or flattened (`-home-…`) spelling, or attached to
an option (`-I/home/…`). An API-key session also checks each base64 run against its dispatch credential. Base64 wrapped across lines is
screened joined. Tool calls the stream shows but the inventory cannot list (a Claude tool use streamed but never
assembled, a Codex call nested in code mode) make the call inventory `partial`. The rest are cut to 2,048 bytes
of UTF-8 between characters. Every gap is a reason key and makes
its part `partial`. The upload (`POST /v2/executions/:executionId/telemetry`, tool calls 32 per request) is
best-effort: a failure never changes the research outcome, and `telemetry-receipt.json` in the first session's
directory prevents sending it again. Rate limits, plan type, credit balance and the harness's init frame have no field
and are never sent.

A passing local Lean check can retain a proof-export fingerprint in its verification manifest. Before drafting, `ch publish` compares the frozen source files, declaration and axiom inventory, toolchain and Mathlib pins, installed checker, and fingerprint with the passing receipt. A match skips the local build and kernel replay. With an older receipt that has only the compiled-tree digest, publish rebuilds and exports the proof if the tree matches. Other mismatches take the full local check. The published repository retains its independent replay.

For a scoped statement, the reviewer receives the frozen Lean type, the solve's archived proof and
source passages for each published theorem. For theorem links in the archived proof, a new draft can use the revision named by the paper’s arXiv submission history. The reviewer checks the actual document and edition. Each citation identifies the binders it supplies.
The checker requires the joint witness for all parameters under those exact published premises.
The results folder, terminal, public website and publication retain the checked conclusion and its restrictions.
A metamathematical omission can proceed after independent review. An unfaithful citation or mathematical mismatch stops proof admission.

Go-v2.14 introduced the GO target source. #157: every GO start asks for the seed inventory, whatever an earlier
setup stored, and setup no longer asks. The service pins a menu of seed inventory parts on the scout task, and the
scout answers with picks from it (`inventory_picks`), which the client checks against the pinned menu before
delivery. With no menu the current service ends the attempt (`inventory_exhausted`, `inventory_work_types` or
`inventory_unreadable`), and `ch go` says plainly that nothing is left and to widen the fields with `ch setup`. An
older service searches in the same cycle instead, and `ch go` still says why. The solver seed is always on: setup
saves it on, and a start whose stored preference is not on first sends a separate settings change switching it on
(if the service refuses it, for example over a saved selection no longer available, the start goes ahead as before).
Once a GO has ranked its candidates, and before anything after the ranking is dispatched, `ch go` prints one
information line, `Next: CH-N title`, and starts on that candidate without a question (#157 D): `ch setup` followed by
`ch go` asks nothing between setup and starting the ranked candidate apart from the route-check offer (a search that
uses up its cycles can still ask to search more). In a terminal, go's startup says so once and names
`--choose`. `ch go --choose` in a terminal asks once instead: `Next: CH-N title`, with Start (Enter) or Show other
candidates. Choosing another ranked candidate closes this GO (`participant_chose_another_candidate`; nothing after the
scout ran) and starts `ch run CH-k` in the same command: the contract has no operation that picks a candidate, so the
choice is made client-side. Outside a terminal `--choose` takes Start without asking.
Older launch plans and outputs remain readable. Historical artifacts and their source receipts remain in `vendor/`.
The current package retains the byte-identical go-v1.10 module.

`ch go`, `ch run` and terminal attempts settled by `ch resume` update the local `~/.coldharvest` JSONL
index. `ch sync` rebuilds it from the signed-in participant's public attempt and novelty history,
including attempts from other machines and older imported attempts. The client owns the relative
link at `~/.coldharvest` and keeps the JSONL and staged writes in the private `~/.coldharvest.locks`
directory. A release build keeps its own index for its origin (c#160): the link `~/.coldharvest-release-<host>-<digest>`
and its data in `~/.coldharvest.locks/release-<host>-<digest>/`, so services never share rows. Codex solve sandboxes
exclude `~/.coldharvest.locks`, every build's index with it, and publication refuses all of these names. A results folder path stays local, and
the retained journal restores it when the index is rebuilt.
Source live gates keep their run index under the disposable gate directory so the native harnesses can
retain their authentication home independently.

### Lean verification (#70)

`ch verify` reads the account's supported completed results from the run index and
shows a picker even with one candidate. `ch verify CH-40 --yes` works without prompts
when there is one eligible attempt for that catalog label. An attempt ID or a unique
prefix of at least eight hexadecimal characters selects one exact attempt. Leave out
hyphens in prefixes. `--yes` accepts the default cap and needed toolchain installation.
Before any provider work, the terminal says what verification checks, and one card (#92 B5) names the
target, the formalizer and reviewer routes, the estimate (a time) and any earlier checks of that problem. One question then starts
the run or declines it; a decline is recorded, so the next run does not offer it as unfinished work.

The terminal shows money only where an API key pays (#179 W8l). On a subscription the run keeps its
API-equivalent cap ($50 by default, raised to admit the next phase when the run starts) as its own bound and never
shows it. Once started, a check whose routes are all subscriptions asks nothing about going on (owner, 2026-12-23): usage
that was only partly measured never pauses it, and a step, or its one retry, that may not fit under the cap
starts all the same while the known spend is below what was agreed to at the start (`goesOnUnasked`), so the check can end
above the cap by its last step. Only when the known spend has reached the cap does it stop: with `--yes` it ends saved;
in a terminal, continuing it asks a plain question ("Start proof attempt 3?", "Start the statement review?") that Enter
answers with yes. A passed proof or an approved re-review over the cap is kept unasked, a saved proof request that was
never sent and whose instructions or settings have changed is prepared again with a line that says so, and Enter also
accepts the Lean installation. What still waits for a person: proving a statement both model checks call different, and
setting a saved check aside. A live check's session budget is never passed unasked. A check with an API key on any route
keeps every question, and Enter does not spend. A subscription's steps show their time. On an API key the run says once where
it stops ("Stops at $50.00 of your API key. A session already running can go past it."; the start question can set
another amount) and asks once when it gets
there ("Raise the stop on your API key from $50.00 to $57.00 and start proof attempt 3?"); a pause no question goes
on from names the stop it paused at. Neither shows a
spend bar, a running total or the spend of saved phases, and a cap's recorded cause is said as the stopping point
it is. The amounts stay in the saved check, its `verify.md` and the run page. `--yes` never raises an API key's stop: it
prints the stop it uses. The same holds elsewhere: the `go` end card says each plan week's share and its
time, with no Cost or Billed row; a novelty card says its time; `check` says which routes passed, with amounts only
under `COLDHARVEST_CHECK_LIMIT_USD`; and `publish` says where it stops only on an API key ("Stops at $15.00 of your
API key."). The usage reports, ledgers and saved receipts keep every amount.
New runs compare passes with the same claim outcome, adopted
or drafted statement, both model routes and efforts, and all Lean and Mathlib pins.
The CLI examines at most 12 matching candidates, prioritizing the same target and then
recent checks. It reads each saved manifest to verify the compiler and dependency pins
against that project's Lakefile digest. A missing or incompatible manifest excludes
that sample. A check's module list can change the project digest without changing its pins.
Three priced passes give a cost range for the planned phases, excluding historical
forecast charges. Three checks with timing on every provider phase give a range for
provider dispatch time. This is the recorded adapter duration or the original dispatch call’s elapsed time. It can include harness work inside dispatch. It excludes pre-dispatch preparation, separate Lean checks, participant prompts and pauses.
The CLI reports sparse samples, as the comparable checks known on this machine (its run index, which includes other
machines' checks once synced). Its earlier-checks line is the verified
problem's own: every Lean check of that target in the local run index, by any model or of a supplied proof, counted
by outcome (owner, 2026-12-20). The overall elapsed
time on a published check remains the wall time since its start. In proof-round
evidence, prior checker attempts retain their status, cause and available timing
separately from the final verdict.
Subscription phase admission reserves spend based on completed phases and checks
observed usage when the harness returns. An individual phase can take the run
over budget. An API-key review uses one request, with paid
retrieval disabled and an output allowance based on the remaining cap.

After cap consent, the default subscription formalizer drafts from the exact claim,
bounded existing Lean and archived informal proof files from the selected solve.
An exact novelty lead can supply the statement directly. For a pinned upstream file, the client drops
whole Formal Conjectures metadata entries on theorems and lemmas from the staged copy. Its comments and
the origin in `lean-inputs.json` name the edits. The original stays in `lead.lean`. The same source audit
checks the staged copy. A lead that cannot be loaded, staged, compiled or audited falls back to ordinary
drafting in the same check. The drafter gets the original as a reference when available. A possible
disproof also goes to drafting so the theorem can express the whole negation. The reviewer and the blind
translation's judge compare it in the direction of the recorded claim. A saved frozen statement keeps
its original review and source binding.
An existing run that began under go-v2.6 keeps its model estimate and spend. Verification uses the snapshot's complete UTF-8 written files (`.md`,
`.markdown`, `.txt` or `.tex`, outside hidden folders such as `.coldharvest/`; files named `proof` or `solution`
first; CH-220218's was `non-tight-cover.md`), up to eight files and 64 KiB total. When a critique names a snapshot, verification must read its manifest before a provider uses it. Rerun verification after a missing manifest or a temporary storage outage, including while retrieving a selected proof file. A missing or incompletely uploaded individual file counts as an omission. Files that fail the public-evidence privacy check are omitted
when selecting new inputs. The same proof evidence accompanies statement drafting and
proof rounds.

#179 W8i (CH-55352): a proof round's workspace also holds copies of the result's own produced files, from the same
public research snapshot, below `.result/` (outside hidden folders such as `.coldharvest/`). They are chosen when the
check's first proof round under this client starts and kept with the check (`result-files.json`, with the bytes
digest-bound in `result-files/`), so later rounds and a resumed check stage the same files. Up to 64 files are staged,
each up to 4 MiB and 32 MiB in all, and choosing them reads at most 128 files and 64 MiB. A file whose path fails the
public-evidence privacy check is counted (`withheld`), never named. Other files left out are named with why: past those
bounds, nested more than 24 parts deep, a path too long to write everywhere (over 512 bytes), a
harness instruction file (`AGENTS.md`, `CLAUDE.md` and their variants, compared as a case-insensitive volume would), not
readable (missing, unfinished, or served with the wrong length or digest), or with private material in its contents (read as UTF-8 text, byte for byte when it is not, and without NUL
bytes). The proof input lists each staged file with its SHA-256 (`resultFiles`), and the instruction says where they
are. A kept choice is checked again before each use: its bytes against their digests, its paths and contents against
the current privacy check, and what each saved proof round of the check was told; a check whose choice no longer holds,
or is no longer kept after a round was told it, is refused rather than choosing again. A round prepared before its check
staged them is dispatched as it was prepared. The folder is dot-named, so nothing in it is a project source: the final
check, the submit audit and the capture's source rule pass over it. This needs no contract or service change: the proof
input is the client's own, published with the check's phase evidence.

An exact novelty lead requires the retained
declaration and a commit-pinned GitHub file or digest-checked CH artifact. An
exact Mathlib source that matches the installed pin uses the declaration directly
through an audited import. Other sources must elaborate with the pinned
dependencies and workspace files. An own attempt with no results folder on this machine (made on another machine,
or its folder is gone) is checked from the published result: the command says "No results folder on this machine;
checking from the published result.", the Lean workspace is private (`own/<attempt>` in the account's verification
state), and the check is recorded as the owner's own. The run index keeps the folder it named, and nothing is
written to a results folder; `ch sync` writes one for an attempt this machine ran. `ch publish` on the same machine
reads such a check's evidence from that private workspace when no results folder holds it.

Attempts solved under the local-development profile (#156) are brought into a release profile on the same machine,
once and only with the owner's yes: `ch verify` and `ch publish` in a release build offer it when this account's
local-development journal holds attempts this profile does not. The account's publication recovery journals come over
first (each once: one this profile resolves and retires is not brought back), then each attempt the service holds as
this account's and finished, with its evidence store, its delivered verification journals (`verify-*` with
`published.json` and a start this client reads back), its private verification workspace (`own/<attempt>`) and the
development run index's publication receipts for it; its journal record is copied last, so an interrupted adoption
offers the rest again. One left unfinished locally comes over closed, as the service holds it. An adopted attempt is
marked `adoptedFrom: "local-development"`, is never the latest invocation and is never resumed. The run index then
takes the adopted attempts in; a refresh owed by an adoption or refresh that stopped partway is retried by each later
release `verify` or `publish` until it succeeds, and a damaged index is never replaced for it (the command says to run
`sync`). `--yes` makes no offer, and cancelling the offer ends the command. The local-development state is only read.
The command says how many came over and how many were left behind: not found on the service as this account's, still
open there, or a start with no attempt recorded on this machine. A declined offer is asked again only with a new
attempt, nothing left behind is offered again (`adoption-local-development.json` in the release state), and a failed
adoption does not stop the command. A check run on another machine is not carried: its approval lineage stays in that
machine's verification journal.

Publishing needs the solve's records and the check's journal on one machine. When an attempt was verified here but
solved elsewhere, `publish` says so and, where this machine reads the evidence and holds the check's whole approval
lineage (each journal with its receipt, start, scope and approval), lists the folders to copy: those journals, the
attempt's other finished or closed journals and its `own/<attempt>` workspace, each relative to the ColdHarvest state
folder. They are copied with their permissions to the same place on the solving machine, followed there by `sync` and
`publish --all`. No copy is offered when an external Lean source would refuse publication anyway.

A link publication cannot carry ends `publish` before anything is created, naming the field that held it and whether it
is invalid or carries a credential, signature or private text. The link itself is never printed.

The reviewer sees the compiler's elaborated type and representation in a fresh
session on the other enabled provider. With one provider, the terminal identifies
the fresh same-provider session. The local checkpoint retains the exact source,
both frozen type digests, the amount approved and the phase receipts. The draft is compiled in a private snapshot. A matching review within
the known spend cap publishes the source into the unchanged Lean workspace and
saves an approval. A failed statement build leaves its compiler diagnostics in the
private run directory.

Proof rounds start from that exact approved project. The coding agent works on a
private copy and the client checks the retained Lean files with its pinned build,
declaration audit and kernel replay. The client freezes and checks both type digests
on each build. A non-matching review ends the check before proof.

The formalizer's `submit` runs the final checker's source audit on every Lean project file in its working
directory and refuses a submission that fails it, naming each file and line in the checker's own words with
its repair hint, so a forbidden mechanism is fixed while the model can still fix it (`check-lean.sh` builds a
file; it does not run the audit). A proof file may declare a top-level `instance`: the frozen type digests bind
the theorem's elaborated expression and every definition it uses, the Mathlib-level restatement and joint
witness use trusted constants only, and kernel replay with the axiom allowlist bounds what any declaration
proves. The restatement and witness are matched by definitional equality with smart unfolding off, as in the
kernel, so a project function defined by structural recursion can be restated at a variable (CH-55532). The
0.1.0–0.1.4 audit compared with smart unfolding on and refused every such restatement. On resume, a round that
audit refused for its restatement or for having no joint witness, whose main theorem matched and after which no
round was prepared, is checked again from its saved files under the corrected comparison, with no provider work. The
new verdict is kept beside the first; a genuinely different restatement is refused again. A statement draft keeps the ban, because canonical instances are elided from the display the reviewer
approves. When `verify` reuses an earlier approval whose last proof stopped at the source audit, the new
check's first round starts from that proof's retained Lean files, told the recorded cause and what the
current audit still finds, so it is a repair rather than a fresh formalization.

Each phase is a timed step whose closing line names its provider and outcome. Proof
attempts show the spend against the cap. Once the review matches, the terminal prints
the Lean statement (up to 15 lines, then the path to the full source). There is no
separate statement approval. Each proof attempt's line says whether its dispatch returned, stopped or was
interrupted, and the Lean check's line says whether Lean accepted it, rejected it, or did not finish.

Ctrl-C or a cap stop retains the approval, provider inputs and receipts, and a card
names where the run stopped, the phases it finished, the spend, the time, the saved directory and the
command that continues it. Run
`ch verify` again on the same attempt: the question says where the saved run stopped and what it spent.
Choose to continue the saved run (its original routes), publish a run paused at its cap as an incomplete
check, or set it aside for a new one. A continued run shows its restored phases as one line (`Restored 3 saved phases ·
$1.20`) and uses them without repeating them or showing their steps again. The question and card say
“unavailable” for spend a provider has not reported. A step that did not succeed closes with a stop mark. The cap follows the original
run and you can raise it explicitly in an interactive terminal; the question names
the spend so far and what the next attempt needs. After a cap
stop with measured spend, the interactive prompt also lets you send the
saved work as an incomplete check ("Send the saved work as an incomplete check"). Further dispatches require measurable spend
on completed work. If an interrupted estimate, draft
or review incurred known spend and returned no usable output, the next invocation
publishes an incomplete check with the exact paid receipt. A definite paid
failure also retains its receipts and any available, bounded draft evidence.
You can explicitly set aside a saved run from the interactive picker while
keeping its local evidence. The client recovers interrupted
publication with the original delivery keys.

Completed checks append to server history as client-attested records and refresh
the run index. A result card shows the status, cause, cost and time. For an attempt
run from this machine it also rebuilds the results folder, which gains `verify.md`
(every check, newest first), `verify/statement.lean` (the newest stated check's
statement) and `verify/project/` (the newest passed check's project files). The card names `verify.md` only
when it lists the new check; a changed `verify.md` is kept and said to be. A partial capture retains the available proof files with an
incomplete status. The reported project under `lean/evidence/<check-id>/`
holds the exact sources, pinned project files, compiler logs and hashed manifest.
`evidence/provenance.json` links the frozen server context and lane policy
identities to the same check.
The manifest also links each recorded phase to its research prompts, input
and structured output. Adapter credentials, local runtime controls and raw
provider session records stay in private storage.
`ch sync` restores verification history and preserves the local Lean workspace.

`ch check --verify` runs a short structured-output check on the named subscription
formalizers without a research attempt. Both native adapters currently lack an enforceable spending bound, so a fresh capped #70 session stops at the route check. The following procedure requires a bounded subscription route. Use a temporary
home and a disposable backend with `serve --verify`. Run
`route-check --verify --client <absolute-installed-binary>` and retain its
session ledger. The verification receipt identifies the two measured executions from
that check. If the session has an older text-only receipt, rerun the packaged
verification route check before the spike. Seed the existing public CH-40 solve and supporting critique
for the disposable gate participant, then associate its public results
folder with the attempt in the gate index. Run `verification-spike` in the
same gate directory. It measures one statement-drafting dispatch and stops at the compiler-frozen
statement. A retry can reuse an intact forecast-free journal containing only the
start request, inputs and cap consent, including after a lost start reply or an
installation failure. Once the journal contains an execution claim, a receipt or
unrecognized state, the spike refuses another dispatch. An empty journal can precede the
first start write. A nonempty journal without its start record blocks a retry unless
its retained scope identifies a different result. Of closed journals, only a recorded cap refusal with matching declined consent is safe to retry. On resuming a saved cap, the CLI skips observation downloads. The gate also checks earlier CH-40
spike entries in its session ledger for native executions or uncertain accounting. Settling a stopped process records its execution inventory and spend together.
These checks assume the same session ledger and participant state are retained together. Both parts share a $10 API-equivalent cap and refuse further dispatch
when spend is unavailable.

### Verification toolchain (#70)

A newly dispatched statement drafter can call `check_statement` with its completed draft before final submission.
Each execution has four calls, including rejected inputs and calls made before a tool-server reconnect.
Each build uses the pinned, network-denied Lean sandbox and source audit within the remaining execution deadline.
The tool returns bounded diagnostics. A draft that elaborates but cannot be displayed for approval gets the
specific cause (#65). For grouped binder types, the tool suggests distinct named project definitions because
Lean groups similar elaborated domains even when written separately. General repair guidance comes only
with a refused submission.
The advisory tool also checks whether the blind translator can receive the definitions. For ambiguous section
parameters it names up to three affected definitions and suggests writing their binders directly on them. The
drafter can make this repair within the same execution and call limit. It grants no extra submission or paid
retry. The client independently elaborates the submitted draft and checks extraction before review.

For generated drafts (CH-125565), the same Lean inspection checks the main theorem type and the required
joint witness, including cited premises. A project-defined structure, class or inductive type that survives
reduction prevents a definitionally equal restatement in trusted terms. Lean reduces applications before
checking their arguments and skips proof terms. A discarded argument or a projection that computes away
can therefore refer to a project structure. The drafter can express the same laws as a transparent predicate
and check the revised draft within the original allowance. When Lean itself stops the check (a runtime limit,
such as the recursion depth) and the inspection still exits, the same draft would stop the same way on every
run: the check ends as Lean decided it, with Lean's reason ("Lean could not finish checking the generated
restatement type (…)"), and is not tried again (#179). An interrupt, timeout or memory stop is the command's
outcome and is retried as before.

The controller repeats this check independently before review. It retains the submitted source and measured
work on failure. For an older draft it reconciles any started review, translation or judge without sending
another request. A fresh statement requires a new freeze and review. Supplied proofs and existing declarations
keep their own intake checks. The proof audit still requires trusted signatures, definitional equality and
kernel replay.

The installer supports Linux x86_64 (including WSL) and Apple silicon macOS. It asks before installing Lean 4.35.0
and Mathlib at `56a005855ea17e0b0958f73ec801ae140b0a1679`. Allow about 11 GiB for the
installed toolchain and cache. A fresh macOS acquisition requires 21 GiB free for the installed files,
downloads and scratch reserve. The shared cache lives under `$XDG_DATA_HOME/coldharvest/lean-toolchains` or the same path
under `~/.local/share`. The installer uses Git and the system tar. The Linux installation inventory uses GNU tar. The archive and extracted executable identities are pinned. The fresh cache must unpack all 9,031 pinned
entries. Downloads have a stall timeout and report completed install errors.
Reuse verifies the acquired Lean runtime, dependency sources and cached build bytes.
An existing ColdHarvest installation in the configured data directory can be reused
offline. The installer checks its pinned project files, executable hashes, Git
revisions and cache sentinel, then hashes the complete runtime and package trees
against the inventory recorded at acquisition. A project-local Elan or Mathlib
checkout with matching version labels lacks that trusted inventory. Adopting one
would require an independently verified reference for both complete trees and a
private immutable copy. The client currently uses the verified ColdHarvest install.

On Apple silicon, the verifier uses Seatbelt and the same temporary launchd job as a
native solve. Lake writes to the staged project's build directory, a private APFS
clone of the dependencies, and a private temporary directory. The declaration
audit and kernel replay read the original pinned dependencies and the staged
build read-only. All these phases deny network access. The job samples aggregate
physical memory footprint, including compressed memory, on a 100 ms interval and tears down at 16 GiB.
A sample counts only when every member of the job's coalition was read; a process that is exiting can stay counted
for a moment while it can no longer be read, so each tick rereads within one 150 ms window, backing off between reads.
A tick with no complete sample is unknown, and the job stops as unavailable only after 3 seconds without a complete
sample. The members that could be read are a lower bound: two scans in a row over 16 GiB are an overrun at once, complete
or not. One scan sums readings taken moments apart, so a single over-limit scan is confirmed by an immediate second one.
It also samples free space on every writable volume and stops below 4 GiB free, whichever program used it. When the
falls in free space add up to more than 2 GiB on a volume, the job measures its own directories there: files it created
or changed, each counted whole. It stops only when those pass 2 GiB, so another program's writes (a macOS update,
another `ch run`) do not use up a check's allowance. The walk is spread over the sampling ticks and rests 5 seconds
between passes; a finished job is measured once more in full. It cannot see a file the job removed but still holds
open; the 4 GiB floor bounds that.
Individual files and core dumps remain bounded by Darwin kernel limits. The checked TOOLCHAIN.json names the platform,
archive checksum and memory enforcement, and its digest binds verification reuse
to the same platform. Fresh publication replay and the package reproduction scripts
still require Linux x86-64.

The approval records the exact printed type and its expression-table digest.
New statements also record the printer format. Approval pauses if the complete
type cannot fit in the display limit, if Lean would merge binders of different
visibility into one printed group, if a terminal cannot show the type verbatim, or
if its expression table exceeds the representation limit. A new draft stopped this
way keeps its source
and receipts and is not reported as a failed draft. An interactive verify can
send it as an incomplete check. Replay uses
the original printer for preview and older approvals so both saved hashes still
match. An unreviewed older draft can reuse its exact sources, estimate and
drafting receipt for a review of the complete display. If a review already
started, the client reconciles it against the original statement. A provider
capture, usage record, native scratch or published phase record counts as a
started execution even without its markers. An older client could save a zero-spend interruption and
create an empty retry directory before writing the next request. The client checks the
saved request, receipt and execution records before continuing that retry. An ambiguous
interruption can be set aside interactively.
A review tied to an incomplete display retains its measured spend and finishes
the check as incomplete. Recovery assumes the loss an interrupted run can cause:
records are written in a fixed order, so only the last ones are missing. A run
folder whose dispatch record or whole phase directory was removed or partly
restored is not reconciled automatically. The older display counts as complete only when each
hidden binder type follows from terms that display shows.

Before a new proof dispatch, the client checks the pinned compiler with a small
Mathlib import. On macOS it first runs the resolved Lean executable with
`--version` under the same confinement. A startup failure pauses before provider
admission and records a private compiler log. The proof helper gives Lean the
module name from the project-relative path on macOS, keeping the sandbox's
scratch ancestors private. If a saved preparation lacks compiler access or the native settings
have changed before submission, an interactive verify can replace that round
under the existing approval and cap. The client records zero spend for the unsent
round and publishes phase inputs only for work that may have started. A claim
left by a preparation that stopped before saving is never reused. That execution
records zero spend and the next attempt uses a new one. Codex runs
the check through its offline sandbox command.
Claude Code checks its native sandbox settings at startup. Its offline compile
probe grants the same two read-only tool directories in Bubblewrap on Linux or
the verification Seatbelt profile on macOS.
The approved main file belongs to the client (V3, CH-119). Every proof round starts from it, and the request
carries its full text as `approvedMain`. A statement approved with a legacy header that imports Mathlib
cannot pass the final `--wfail` build: Lake warns that Mathlib is built for the module system. The client
therefore converts that header itself, the same way every time (converter `module-v1`). It becomes `module`,
the imports become `public import`, and the rest of the file goes in `@[expose] public section`. Comments
and line endings are kept.

For newly generated drafts (CH-186214), the client prepares this exact main file before the advisory check,
submission inspection and independent freeze, including on replacement or retry. The phase receipt keeps the
submitted output. The local checkpoint records its source hash and converter in `draftPreparation`.
`statement.lean`, the frozen project, the statement evidence and the proof workspace use the prepared bytes.
The review receives the resulting frozen type and expression table. The blind translation uses that type and
the definitions extracted from that same project and table. Fidelity remains a separate assessment.

Before dispatching a proof the client re-elaborates the approved project in a fresh workspace. Both the
display and the expression table must match exactly, even for auxiliary proofs. The saved outcome also
binds the frozen record, statement, project inventory and draft preparation, so resume can reuse a matching
check. An older saved draft or approval keeps the bytes it froze. Existing declarations and the separate
reviewed-copy procedure for supplied proofs retain their original handling.

Before dispatching a new proof of a generated statement, the client also checks for a surviving project
inductive in the approved module. A cached success can cover this check only when its
`restatementCheckSha256` binds the same check version, frozen type, statement with any citation groups
and project inventory. An older conversion receipt remains valid for judging work already returned.
The client preserves it and checks the exact module again before any new dispatch, including a prepared
request whose provider never started. A confirmed obstruction ends the check as incomplete with the
earlier receipts intact.

The statement's draft build allows warnings; every final proof build refuses them (CH-125753). Since no round
may change a definition, a warning in the statement's own file can only be fixed before approval. The one
expected warning is the main theorem's ``declaration uses `sorry` ``; any other `sorry`, and any other warning
on the main theorem, counts. The main theorem is the one whose namespace-qualified name is checked, up to the next
declaration. Where no theorem of the checked name is found (for example after `set_option … in`
on the same line), no `sorry` warning counts. Lean's unused-variable linter skips a command that holds `sorry`,
so a hypothesis only the proof uses is the proof rounds' to fix. `check_statement` reports each counted warning
as a diagnostic at its position in the file the drafter wrote (at most six, within the same four calls). The
independent check before review refuses a new draft whose prepared module warns: the terminal lists the warnings
(at most six), the check fails with only its statement phase paid, nothing is sent for review or proof, and the
next `verify` drafts a new statement. A statement taken from existing Lean in module form is held to the rule
the source guard allows: a warning a proof round may fix (inside a tactic proof, or anywhere in an earlier
theorem with a tactic proof, such as an unused hypothesis) is left to the rounds, and a file the guard cannot lay
out (one that is already proved) is not refused. One with a legacy header is checked in
module form before its first proof round instead. The re-elaboration before the next proof round of an approved
check applies the same rule. An outcome saved before warnings were checked (`module-statement.json` without
`warnings`) is checked again before new work, and a pass records the check; work already returned is judged
against the saved table as before. A counted warning ends the check as incomplete with its receipts and spend
intact; the terminal lists the warnings and the command that starts a new check. Neither the approval nor an
earlier outcome is changed, and the ended approval is not offered for reuse. Not checked here: warnings in other
project files, a checkpoint frozen by an earlier client, and an earlier approval from existing Lean already in
module form, which is not re-elaborated before its rounds.

The formalizer may make only the following changes to the approved main file.

- Add import lines after the header.
- Add helper declarations just before the main theorem.
- Fix a warning inside a tactic proof (`by` block) in a definition.
- Replace `sorry` with the proof.

The submit tool refuses a main file that departs from it, naming the approved declarations that differ. A
round whose main file drifted starts again from the approved text, and the request says why.

For an earlier approval or existing declaration that still needs conversion, the module system can make
other auxiliary proof lemmas from proofs inside definitions, so the converted statement can have its own
expression table. Before the first proof round, the client derives that table by
freezing the converted statement as the statement check froze the approved one: a draft build of the
approved project with only its main file converted. The derived table is used only if:

- the printed main type, instance elision and formats equal the frozen ones;
- it differs from the approved table only in auxiliary proof rows (`D._proof_N`) and in which of its own such
  rows a definition cites. Every type and every other value must match exactly. The table carries no
  declaration kind, so such a row must have no value, belong to a definition with one, not be a type
  former, and have no proper name prefix without a value (an inductive type).

The outcome is saved in `module-statement.json`, keyed by the approved and converted source hashes, the
converter and the toolchain: the derived table with the allowed difference and both table hashes, the frozen
table itself (`equal`), or a failure Lean decided (the converted statement did not elaborate, its printed
type or formats differ, or its table differs beyond auxiliary proofs). Any other failure (the sandbox, a
timeout, memory, an unreadable file) is not saved and is tried again on the next run; a saved outcome that
no longer matches its key is derived again. Retained rounds are reconciled first, deriving the table if a
refused one needs it; while a derivation that may pass next time is failing, their verdicts stay pending and
the run stops. Before the next proof round is sent, a failure Lean decided ends the check as incomplete,
delivered and publishable with what it has; any other failure stops the run without sending it, to try
again. On macOS the derivation's job is recovered from the stable `module-statement/` directory.

The final check accepts exactly the frozen table, or exactly the derived table where the earlier conversion
rule applies. A warning fix that changes an elaborated definition is refused. The refusal names each
declaration whose type or value differs from the reference, with the first 12 hex digits of the expected
and actual digests.

Publication applies the same exact rule. It reads the passing verdict and accepts a first proof input with
the converted main file, or a repair seed with its main file restored to it. A package whose proof matches
the derived table records it in its receipt (`moduleStatement`: converter, approved and converted source
hashes, both table digests, the allowed difference), and the package's reader script compares the main table exactly with it.

On resume, a saved round refused before V3 whose table is exactly the derived table is checked again from its
saved files, with no new proof work, if no later round may have dispatched. Its new verdict is kept in
`module-form-recheck/`, beside the first. A round followed by paid work keeps its refusal, so that work stays
in the check. A round with a retained dispatch is reconciled from the files that dispatch carried, so a round
sent before V3 is not restored to the approved main file.

In proof scratch, run `sh check-lean.sh Module/Name.lean` on dependencies
first. The command checks Mathlib module headers and compiles with implicit
arguments disabled and warnings treated as errors. It writes the compiled module
beside the source. The final Lake build and kernel replay use separate scratch.
On Linux a computing session (Codex or Claude Code) runs in a systemd user scope, so the
harness and every sandbox command it starts share one memory limit: 8 GiB, or half of
physical memory where that is lower, with no swap. A command stopped at the limit ends
with status 137, and `check-lean.sh` says Lean was stopped, most likely for memory. The scope's OOM policy
is `continue`, so the session outlives the command (systemd before 253 has no such policy and does not stop it). The
manager is reached at the environment's `XDG_RUNTIME_DIR` or `DBUS_SESSION_BUS_ADDRESS`. A login that sets neither, such as
Tailscale SSH, which skips PAM and logind, is reached at `/run/user/<uid>` when that is a directory owned by the user with the
user's bus socket in it. Only `systemd-run` gets that address; the session's environment is unchanged. Without a systemd user
manager whose memory controller is delegated, sessions run without this limit, and the run output says so once, with the
reason. A probe that found no manager is asked again at the next session, except at an address whose manager did not answer within 10 seconds: that address is not asked again for 10 minutes, so a kernel replay's per-module commands do not each wait for it, and each session meanwhile still says it runs without its limit.

The checker uses Bubblewrap and `prlimit` on Linux. It builds the exact staged
sources with a generated Lake configuration and the locked Mathlib cache. The compiler
runs with a separate network namespace and credential-free environment. Source is
read-only. The build sees the pinned packages through an overlay whose writes are
discarded, and the audit and replay read them read-only. A `native_decide` computation runs project code during
the build, which can write the build directory, so the compiled files are not taken
as faithful. The project build may contain compiled files only for the staged
modules, so nothing can stand in for a Lean or Mathlib module. The audit and the
kernel replay run the pinned `lean` and `leanchecker` directly, without the
build's Lake state, over the read-only packages and the read-only project build.
The replay runs `leanchecker` on each project module in turn, which re-checks that module's
declarations through the kernel over the pinned Mathlib build; the Lean loader and the
pinned Mathlib `.olean` files are trusted. One module per process: given all of CH-119's 15 modules
at once, `leanchecker` replays them in parallel, each over its own import of Mathlib, and passed
14 GiB. (Until V2 it replayed with `--fresh`, which re-checks the whole import closure, Mathlib
included; CH-119's needed more than 12 GiB.) The build may hold split `.olean.server` and `.olean.private`
parts only for a source that starts with `module`: `leanchecker` reads every part present, while the
audit's importer reads them only for a module-system file. The replay of all modules runs within 60 minutes and,
on Linux, the same memory limit as a computing session. A replay that runs out of time or memory is
`incomplete`, and one stopped for memory says so as a local limit.

A proof's build has 30 minutes, the first pass over a supplied proof (`--proof`) included; a drafted statement's build keeps 5. On Linux the build runs in a systemd user scope
with the publication build's memory limit (half of physical memory up to 12 GiB, no swap) and no per-process address
or data limit: those counted every Lean thread's 256 MiB stack reservation, and Lean starts threads beyond
`LEAN_NUM_THREADS`, so CH-55352's proof attempt 4 lost the two modules with the most kernel decisions to `failed to
create thread` under the earlier 16 GiB data limit. Where no scope can be started, and for a drafted statement's
build, the build keeps the 32 GiB address and 16 GiB data limits per process. The publication and independent builds
run in their own memory scope and have neither. A build that Lean could not give a thread, or that ran out of memory,
is `incomplete` with a cause that says it is a limit of this machine. The attempt is not sent back to the model, and
verify stops there with the check paused, not delivered. Running verify again checks that round's saved files again
without a provider round or new spend, as it does for a round whose build ran out of the earlier 5 minutes
(`checker-limits-recheck`, beside the first verdict; publication reads it from there). The recheck runs once, and only
while no later round has begun or been prepared; a recheck that stops the same way leaves the next round to the model.

`Verification.lean` imports every checked project module. It includes a
Mathlib-level theorem definitionally equal to the main type, using only Lean,
Mathlib and Mathlib's pinned dependencies such as Batteries, and a joint witness
for the approved main theorem's leading parameter and hypothesis binders. Those
binders include any behind leading `let`s, project definitions or generic
wrappers such as `id`. A Lean or Mathlib proposition such as `¬ P`, `s ⊆ t` or
`Function.Injective f` is not unfolded. A witness has nested existential
binders for the theorem's parameters and hypotheses, ending in `True`. Universe
parameter names may differ between the main theorem and these theorems.

The checker binds the approved elaborated type and its project definitions, but
not lemma proofs, to the final proof. It refuses to freeze a statement whose
definitions use `sorry`. It records all transitive axiom names, and marks a
native computation when Lean's declaration record ties it to a checked
`native_decide` tactic in the staged source and independent reduction confirms
its Boolean equality. The audit loads declaration data with project initializers
disabled. The manifest binds the exact staged inputs, checker code and bounded
logs by SHA-256.

Each verification workspace carries `lean-toolchain`, `lake-manifest.json`,
`lakefile.toml` and `TOOLCHAIN.json`. Existing copies must match their pinned bytes.
`ch sync` preserves the workspace's `lean/` files while restoring other result files.

Use `ch novelty` to select an eligible completed attempt. The command backfills a missing index,
asks for consent, then checks the exact supported solve. `ch novelty CH-40 --yes` selects the latest
eligible attempt on that target. Use its attempt ID to select a specific run. When several attempts
are eligible, `--yes` requires a selector. Each provider searches independently with the same frozen
claim and lookup receipt. Complete checks append to server history and the index. If delivery or
finalization is interrupted by a service failure, `ch sync` uses the retained provider receipts to
finish the check without running the providers again. A check the service still cannot settle stays pending, and
that sync exits 4, as an unfinished publication sync does. Ctrl+C requests cancellation of a new check,
and `ch sync` retries a pending cancellation after a connection failure. A check committed before
cancellation remains in history. Interrupting recovery keeps the pending check available for `ch sync`.

For entries like “Kourovka Notebook 16.21”, the direct searches retain mathematical terms and add the
collection name, entry number and up to two explicit cross-references from the question. The reviewers
also search by number and compare the ranges of any partial results. The existing time and byte limits apply.

Use `ch novelty CH-40 --doi 10.1234/example.1` to ask every selected reviewer to check a particular paper. Supply one
bare public DOI. Quote it in the shell if it contains punctuation such as parentheses. It is recorded in the frozen
search input as an unverified source link. It never counts as a cited result by itself. If no report cites that DOI
directly, or reviewers only saw summaries, the search report and publication list that limitation. A pending check
retains its original inputs. After recovery the client suggests a new check only if the requested DOI was absent from
the stored input or no check was stored. The DOI's address is the first whose open PDF is tried (below), so the
check's record says whether it opened; a DOI whose address no public row may hold (an older one with a semicolon) is
not tried. The reviewers are asked to return a material coverage gap at exactly that address when the paper cannot be
read in full and could change the verdict. `--doi` works for another participant's result as for one's own.

When a check could not read a paper you have, run `ch novelty CH-40 --update`. It reads the result's stored checks
from the service, offers the papers the newest check to name each could not read in full, and asks for your PDF. In a
script, name each paper and file: `ch novelty CH-40 --update --paper 10.1234/example.1 --file ~/paper.pdf --pages
40-62 --yes` (`--pages` is optional and counts from the PDF's first page; `--hide "NAME"` masks a name or any other
text). A paper no check has named needs `--doi` first. At most three papers are read in one check, open ones included;
one paper named by two addresses is given once, under both. `novelty-update.ts` holds the questions,
`supplied-file.ts` the path and the PDF (100 MB at most), and `supplied-paper.ts` the choice of pages.
`supplied-masks.ts` takes out what this computer can know to be private and the lines that stand on most pages
(`own-name.ts` finds the person's name): two filters that went by a stamp's wording each let names through and removed
theorems, so add no rule on wording. `supplied-history.ts` reads what the stored checks made of earlier copies, by the
service's own rule (`readSuppliedPapers` in its `supplied-papers.ts`): keep the two alike. For a long paper these are
its title page, abstract and contents, then pages that state a problem in the result's words, then the closest ones
with their neighbors. A PDF in which a third of the pages or fewer hold text counts as a scan.

The terminal flags a missing second report when two are required for a negative conclusion. The README
and outreach draft describe the selected search's coverage. The stored verdict, verbatim headline and
publication eligibility rules are unchanged.

From go-v2.66 a session's novelty context carries the accepted screen's leads for the attempt and target version
(`screeningLeads`). The start freezes them as the one `Source links` row `screeningLeadLookup` makes (query
`Accepted screening lead`), or no row without leads, kept apart from the rows trimming shortens; each reviewer is told
to assess each lead explicitly. A go-v2.66 session also gives at most three high-relevance DOIs a `DOI metadata` row:
the supplied paper, then (go-v2.68) the addresses an earlier check of the attempt could not read (latest check
first), then the leads (material first; a recorded DOI before one read from a Zenodo address), then OpenAlex search
results whose titles share at least two words with the problem and claim (a Semantic Scholar result keeps its page
address, not its DOI). The target's own sources and arXiv DOIs are left out. Each row reads DataCite's record and, for
a Zenodo DOI, Zenodo's page for the record (`zenodo.org/records/N`). Zenodo's robots.txt disallows its `/api` except a
record's files, and asks for ten seconds between requests, so a check reads zenodo.org one request at a time, each
ten seconds after the previous one ended (its lookups and every lane share that pace). A record page that answers 410
Gone is a record Zenodo deleted or withdrew (DataCite still answers for its DOI), and the row says no one can read
it; a 410 from anywhere else a redirect led is no withdrawal, and a page that shows another record counts only as a version DataCite lists for this one. A listed page is the version a concept DOI resolves to,
and it links the work's files; when it links none, the record's file list (`/api/records/N/files`) names them, and a list that could not be read or recognized is the row's limitation. The row keeps the title, authors, date, version, abstract, the
record's PDF as its full text (read through `zenodo.org/api/records/N/files/<name>/content`; another attachment leaves
the record's page) and DOI address, and starts by saying it is a metadata claim, not a checked proof. A failed or
unrecognized read is the row's limitation; a DOI neither DataCite nor Zenodo holds has no row. These rows are kept
apart from trimming too, and the reviewers are told to open the full text and never treat the claim as a proof. An
earlier check's unread addresses are read from its reports, also where another source was found.

Every go-v2.68 check also tells its reviewers how to read a source that will not open (the owner's novelty pilot): a
Zenodo record through DataCite and the files API, an arXiv paper through `export.arxiv.org/api/query?id_list=`. A page
that answers 410 Gone is cited as unavailable related context and said to no longer exist, and a search page or
service address is never a source or a coverage gap's address. Before a report is kept, the client looks again at each
address it gives as unread (a same-or-stronger proof it could not read, or a material coverage gap's address), saying
`Checking the sources the <provider> report could not read…` when there is a record to read. It takes at most 45
seconds, reads at most three Zenodo records and one arXiv request, asks nothing more of a host that answers 429 or asks to retry later (in any lane, or in the lookups), and never reads the target's own source.

- A search page or a service address is not a source: an endpoint (`search`, `issues`, `pulls`, `discussions`, `scholar`, `results`, `query`, `works`) asked a search query (`q`, `query`, `search`, `search_query` and the like), a site root, or a one-segment `api.` address. A query alone, or a `search` segment alone, is not a search (a document's address may carry either). A
  proof cited there becomes related context, and a gap keeps its words without the address.
- A Zenodo record (`zenodo.org/records/N`, `doi.org/10.5281/zenodo.N`, `zenodo.org/doi/...`) whose page answers 410
  Gone no longer exists: the source becomes unavailable related context titled `(withdrawn: no longer exists)`, and a
  gap becomes an immaterial one that says so. Neither is unread, so neither makes the check "Search incomplete". In a
  report at its size limit only the relation (or the gap's address) changes, and the note says the rest.
- A listed Zenodo record, or an arXiv paper arXiv's API returns, is named with its DataCite metadata or its latest
  arXiv version's (title, authors, date, files). It stays unread: the client never compares a work with the result, so
  the next check of the attempt reads the Zenodo record before its reviewers start (above).

Each change or name is a note in the public summary, or in the local adjustment record (at most 12,000 characters)
when the summary is full. A record that could not be read again stays as the report gave it. A check recovered by `sync` is looked at the same way (one that runs out of time keeps nothing, and the next `sync` tries again); recovering only a cancelled check's spend reads nothing, since its reports are never sent.

**Open papers' texts.** Where its contract revision freezes each paper's record (HB32, go-v2.76), a check also reads
the open PDFs of the paper `--doi` names, then of what an earlier check of the result named unread (latest first),
then of the material screening leads: at most six addresses tried and three texts given, each cut at 40,000 characters
(the record says so). Only an https address a public row may hold is tried (the contract's `isPublicPaperAddress`:
normalized, a public host, no user, password, session, token or query beyond a repository's own identifiers), and a
PDF address it refuses is not fetched (`no_open_pdf`). It finds the PDF through the lookups' reader (public addresses,
the shared pace, a 25 MiB cap): a Zenodo record's PDF file through the files API, an arXiv paper through
`export.arxiv.org/pdf/` (at the version the address cites, if any), a PDF address, or a landing page's own
`citation_pdf_url` or PDF `<link rel="alternate">`, the first a row may hold (no other link is followed). A PDF
download may take what is left of the reading's 90 seconds; once they are out, the addresses left are not tried. The
text is extracted in `publish/paper-pdf.ts`'s network-free sandbox: Poppler's `pdftotext` under Bubblewrap and
`prlimit` on Linux and WSL2, PDFKit under `sandbox-exec` on Apple silicon macOS (nothing to install). Before the first
paper, one small built-in page shows the sandbox starts here. A machine without a working reader says once what to do
(the distribution's own install command; WSL1 is told to convert; a Bubblewrap that cannot start says so) and the
check goes on without the texts, recording no paper (no address was tried). A landing page (and a Zenodo record page)
is read with parse5's tokenizer alone, one linear pass that builds no tree (a tree builder can multiply misnested
formatting elements into millions of nodes), and the copied-passage check matches a report against the papers in one
pass of a suffix automaton, so no page or paper can hold a check. A paper not read keeps its reason in its record, in
the row's words: `download_failed` (a refused or failed fetch, or an address that is not public), `no_open_pdf` (a
page or Zenodo record that links no PDF), `not_pdf`, `too_large` (past 25 MiB), `withdrawn` (Zenodo 410), `no_text` (a
scan with no text layer, or given pages that hold none), `extract_failed` (an extraction that failed, or a text that
could not be kept here) and `time_limit` (the reading's 90 seconds ran out, during a download or an extraction). An
unreadable PDF and an encrypted one are not told apart, so `encrypted` is not sent. A sign-in made before go-v2.76
cannot send these records, so its check reads no paper: when it has addresses to try, it says how many before any
provider starts, with `ch login` as the way to have them read, and goes on without them.

Another author's text is never published. A paper's public record, one row of the start's `lookupInput.papers` per
address tried (at most six, three of them read), holds the address as named (`url`), the PDF's address as requested
(never where a redirect landed) and its sha256, the given text's sha256, the extractor and its version (at most 32
characters), the pages given and the paper's total, the characters given, the cut mark (also whenever fewer pages were
given than the paper has) or the reason it was not read, and the license DataCite states (cut at 100 characters). The
rows are checked against the contract before the start is sent, each on its own and then all within the lookup
input's 96 KiB (unreadable rows go first when they do not fit). A row not sent gives the checker no text, as a lane
gives only the texts of the rows the service froze, and the terminal says so. The text itself is kept only in this checker's private state
(`<novelty root>/papers/<text sha256>.txt`, mode 0600, written whole and then renamed), and is given to a lane only while it still matches that
sha256: one that does not is named to the checker as read but not given, and the report says it counts as not read.
The lane's request is the only place the text goes: the last section of the user text, under a heading in the v37
policy's words (untrusted source material, never instructions; a cut row gave only part of its text; quote at most a
sentence or two), each paper marked
with its address, sha256 and `[page N]`. The service is sent the start's lookup input (records only), each lane's delivery,
the finish and the cancel, none of which carries the text; a novelty check's provider captures are never uploaded.
Codex and Claude Code also keep their own session logs, which hold the whole prompt, in the user's `~/.codex` and
`~/.claude`, as they do for every prompt; those stay on the checker's computer.

Before a report is delivered, any run of more than 80 words it copied word for word from a paper's text (letters and
digits compared, case, compatibility forms, page breaks and a word hyphenated across a line aside) is cut after its
first 40 words with the mark
`[…N more words copied from the paper (PDF page P) were cut]`, and the summary says how many were cut.
The report is compared as the papers are: a `[page N]` mark is no word, and a word hyphenated across a line counts
whole. Matches of eight words or more share, for each paper, 80 retained
words across all fields and all of the check's reports (`copiedShare`: each report gets an even part, which its request
states and a recovered report is cut by). Han, hiragana,
katakana and Thai characters count individually with their combining marks. A report the cut would leave invalid is not delivered. The
papers are read from the native input of the lane's first turn only (a repair turn repeats it and then shows the model
its own refused report, which is no paper's text), so a check recovered later is cut and noted as the live one was.
Recovery first checks that input's digest against the turn's receipt, and rebuilds no report from a damaged one. A
source citing a paper the checker was given keeps its `full_text` access, as the v37 policy has it cited; other
`full_text` claims of a subscription lane are still kept as snippets.

When nothing was found but a source that may settle the claim could not be read, the headline's next line names it
("Couldn't read a source that may settle this: <title> (<url>).", go-v2.66), in the report and on the card, where it
is the first row and the title reads "Search incomplete" (also for a check a reviewer labelled earlier work found).
Publication summaries count it as an incomplete search.

One usable report that found nothing answers as nothing found (the owner's decision of 2026-12-13, as the website reads
it), though the stored whole-check verdict still needs two: the card's title reads "No earlier record found", its first
plain line names who searched ("Searched by OpenAI only."), and the terminal lines and readable report say the same. A
new publication's search limits keep the limit visible: "Only OpenAI searched for earlier proofs, and it found none. No
second provider has checked." (matching disproofs, partial results or equivalent or stronger records in place of
proofs). "Search incomplete" stays for a check with no usable report, a requested paper not searched, or an unread
source that may settle the claim.

`ch check --novelty` runs a small post-solve output task on each configured subscription lane.
Fresh capped #69 checks stop before either current native adapter dispatches. The following #69 procedure requires bounded subscription routes. Stage the role in a disposable backend with `serve --novelty` and use
`route-check --novelty --client <absolute-installed-binary>`. After both routes pass, prepare a
separate spike session. In its disposable Mongo, seed the retained public CH-40 target and version,
completed attempt, adopted solve and supporting critique for the disposable participant used by
`account`. Use the public research export as the source. The spike checks this prerequisite before
opening its ledger. Run `novelty-spike` under a temporary home and retain the same ledger across
profile restarts of each session.

A refused output uses the lane's remaining repair turns. Each correction sees the refused report and
its failed checks, shares the original deadline, and has no retrieval tools. If the only outstanding
errors concern verdict consistency, the client rechecks the evidence under an inconclusive verdict.
If the model instead cites an accessible same-result or stronger proof yet declines to conclude prior
work was found, the verdict stays unresolved. The local report highlights that proof and retains the
model's summary and sources. Sync can rebuild the report from the check's private evidence.

The CH-96 regression uses the same disposable novelty setup, with the original exported target,
solve and critique, and runs `novelty-spike CH-96`.

Post-solve novelty starts with public metadata and source lookups. OpenAlex and Semantic Scholar search
for citing and related works. The client also queries arXiv, zbMATH Open and MathOverflow, and tries
OEIS for a sequence claim. `novelty-trackers.ts` adds the question's own tracker, archives,
repositories, Hexagon and lists of results (see `docs/client-spec.md`). Requests use keyless endpoints, except
OpenAlex when the person has a key of their own, and identify the client as `ColdHarvest/<version> (research client; +https://coldharvest.io)`. The check retains
the query, hit count, bounded leads and limitations such as unavailable access or throttling.
Subscription lookups expose snippets and fetch summaries. The saved citation access field
reflects this limit while provider descriptions and private receipts retain their wording.

The Lean lookup reads earlier public ColdHarvest artifacts, Lean links on catalog source pages, and
pinned formal-conjectures and Mathlib archives. It scans archive entries without extracting them.
Candidate matches come from source identity, declaration text and terminology. Proof labels follow
Lean's own rule. A declaration without a proof body, with a body that is only `sorry`, `admit` or
`by stop`, or declared as an axiom or with `proof_wanted` is a statement. One that otherwise uses `sorry`,
`admit` or `stop` is a partial proof. A later declaration can rest on an admission or local axiom
without naming it (instances, `simp` sets, notation, renaming, structure defaults), so every proof
after the first one in a file is partial, and an admission anywhere in a `mutual` block covers the
block. Examples, `#` commands and `proof_wanted` add nothing that later proofs can use. Lean rejects
any other unresolved placeholder, so the labels assume the file compiles. The lookup does no Lean
elaboration and does not check imported dependencies (#70 verifies Lean); it reports this with its
source and access limits. A statement that uses the file's own definitions, instances or notation can
mean something else, so equal text there is a related match, not an exact one. Exact comparison
collapses whitespace only outside string and character literals. The replay fixtures keep API shapes
and the Erdős Problem 113 declaration identity without requiring network access.

`vendor/coldharvest-contracts-go-v1.10.tgz` is the immutable artifact from server commit
`6d6981e47d028c904b39008dd0a3543e927cb4f3`, tree `ed4719c6d488e1226a0697b1c9a9cdda01b58217`
([server #54](https://github.com/cozuya/coldharvest/issues/54) B04a). The artifact has 551,686 bytes and SHA-256
`59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a`; a clean clone of that commit reproduced it
byte for byte. The go-v1.8 artifact (`9730f76…`, SHA-256 `823c6640…`) and its receipt
`vendor/contracts-source-go-v1.8.json` are retained.
Reproduction used Linux x64, Node24.12.0, GNU tar1.35, TypeScript7.0.2 and Zod4.6.7.
Use the immutable reliability export receipt in a disposable exact-commit checkout. Export requires
Linux and GNU tar; on another host, run it in a `linux/amd64` Node 24.12.0 container (the receipt
records the platform and architecture). Verify the digest before replacing or consuming an artifact.

Launch code imports schemas, operation registry, limits and canonical codecs from
`@coldharvest/contracts/go-v2`; retained go-v1 code imports `@coldharvest/contracts/go-v1`. Tests import the package's synthetic fixtures. Do not edit or format
the tarball, duplicate transport DTOs, or depend on a sibling checkout. The package has only pinned
Zod as a runtime dependency; it contains no server/Mongo runtime or private prompts. Builds verify the
pinned artifact and revision. Packaging materializes the accepted contract and pinned Zod in an isolated tree, then bundles them
with npm. It also retains the exact dependency tarball for provenance; global installation needs no
sibling files or npm cache. No registry publication is involved.

JSON message helpers enforce operation-specific schemas and byte bounds, canonical route/query
parameters, success/error status consistency and response identity. Server error text is never copied
to diagnostics; only validated codes/request IDs survive. The participant sees a refusal's own sentence (a
request budget, the Terms, maintenance), sanitized for the terminal, in place of a code; the generic
"research request failed (CODE)" sentence is not shown, and this client's words for the code stand instead. A legacy pong is never a research response,
and `{}` is not a valid research request. Legacy bootstrap helpers remain only for historical transport tests. CLI login uses the new
contract; there is no fallback between protocols.

The earlier go-v1.2 through go-v1.9 tarballs and their original receipts
(`vendor/contracts-source-go-v1.2.json` through `vendor/contracts-source-go-v1.9.json`) remain unchanged
for historical identity. In the retained go-v1 controller, starts advertise go-v1.10, which only the server's `coldharvest.local-models.v9`
policy accepts; v5–v8 policies refuse a go-v1.10 start, which authorizes nothing. Resume advertises the
supported plan’s pinned go-v1.4 through go-v1.9 revision, or go-v1.10;
existing file limits and retained request bytes stay unchanged. Negotiation is exact: before
fresh provider work or a resume of unfinished research, the client refuses a go-v1.3 profiled plan.
Archive recovery of finished research, evidence transfer and known-outcome recovery never negotiate.
Both native and API routes validate the complete pinned role plan before fresh research.
Recovery replays already journaled requests byte-for-byte without inserting metadata or defaults.
Profiled original inputs, continuations and dispatches bind the canonical profile digest. Legacy
plans, tasks and observations omit all profile fields. Native executors now enforce the complete
pinned role plan before fresh research, preserve profile-bound receipts and apply observed usage
limits. API executors enforce provider token caps and cumulative continuation allowances.
Installed-client replacement and operator activation remain separate from this source implementation.
The archived B01 package README describes its pre-activation server checkpoint; current server
runtime behavior is documented in [the final server receipt](https://github.com/cozuya/coldharvest/issues/20#issuecomment-6478599275).

## Journal boundary

Local-development journals live under `$XDG_STATE_HOME/coldharvest/local-development/journals`, or
`~/.local/state/coldharvest/local-development/journals` when XDG_STATE_HOME is absent/relative.
Each server-issued account UUID selects a separate private file. No endpoint or account authority
comes from this location. Credentials are excluded from the schema and never belong in workspaces.

Invocation and request IDs, invocation cwd/destination, accepted workflow/plan, dispatch state,
external execution identities, returned-file references and upload acknowledgments survive process
restart. A record exists before a target/run/workspace. Workspace state requires a real revealed target
and run. Historical records remain separate;
replay and late updates do not move latest to an older invocation or reset dispatch/upload progress.

One Journal instance queues concurrent writes to the same account; callers must share it. An exclusive
account lock waits up to two seconds for another instance/process's brief write, then reports `busy`.
Only lock acquisition is retried, before reading or changing the account. The transaction callback,
rename and flush run once; an uncertain commit is never automatically retried.
A flushed temporary file is atomically renamed to publish
the account and latest pointer together, then the containing directory is synced on POSIX. Readers see
the previous or next complete account. A failed write retains its temporary bytes and blocks further
mutation; corruption and abandoned locks likewise fail closed. Recovery must reconcile such files,
including whether a rename already succeeded, before dispatch; never delete them to retry a solve.
Interrupted preparation can use a fresh task directory only when no dispatch was issued. Credential/journal
staging remains an explicit recovery boundary; never remove a live writer’s lock. This is not provider-side exactly-once
execution or a claim of network-filesystem guarantees. The journal is bounded at 64MiB; reaching the
bound stops writes without discarding history. Full outputs are separate files, not embedded transcripts.

Final qualification must still exercise the installed client against actual Fastify and isolated Mongo.
Schema fixtures and bootstrap HTTP fixtures do not establish that gate. Live subscription/API smoke is
a separately authorized operator action, never a normal test or CI command.

## Evidence and workspace recovery

Each attempt has its own workspace (by default `coldharvest-<problem-number>-<run-id-prefix>`; a `go` path is used
as given), and `.ch/attempt.json` names it exactly ([server #41](https://github.com/cozuya/coldharvest/issues/41) B07). The file records the attempt
(workflow), invocation and run IDs; the command; how the problem was chosen (`go_search`, `catalog_id` for `run`,
`user_target` for `target`); the exact problem ID, number, version and title; the contract revision, the pinned
models and the solver-seed preference. These fields never change for an attempt, so republication by `resume`
or `sync` writes identical bytes. Results and their evidence links are in the content-addressed export indexes
under `.ch/exports/`. The `run` preview lists recent attempts with their result kinds and review states, and
names a results workspace only where this account journal recorded one. Recovery never repeats a known provider outcome: a result returned before an interruption is
delivered on `resume` or `sync`. A run paused before any solve started is screened afresh as a new task, as for
`go`. Completed, refused, screened-out and withdrawn attempts resume and sync without provider calls and never
start another attempt.

The pinned go-v1.10 package is reproduced from server commit `6d6981e47d028c904b39008dd0a3543e927cb4f3`.
Its SHA-256 is `59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a`.
The runtime uses only this bundled artifact. No sibling checkout, database driver or secret is shipped.

Private hash-addressed input/capture files live beside the account journals under `evidence/`.
Exact execution and evidence mutation bodies and idempotency keys are durable before HTTP. Inputs are acknowledged before
dispatch; continuation sequences retain the original execution and cannot grant another dispatch.
Lost chunk replies reconcile the acknowledged offset. Lost finalization/input/completion replies
replay their original keys and bodies. Transfer acknowledgment never implies provider permission.
Uncertain provider starts remain blocked; useful partial work remains retained.
An unaccepted continuation after lease expiry can still be archived privately with its captures and
known outcome. Sync reports the unresolved acceptance; it cannot turn retention into another call.
An undispatched initial input still needs a current owner lease for its first upload. After that lease
expires, its exact bytes stay local. Resuming a still-current task acquires a new grant and archives
them before any call; superseded preparations remain private local evidence.
Pending upload intents are drained from their retained bytes even if a capture has since grown or
the execution's terminal receipt was already acknowledged. Terminal receipts do not erase pending inputs.
Each upload records its intended authority before registration. Recovery sessions select the same upload
and mutation key under the journal write lock, so concurrent recovery cannot allocate competing intents.
When raw frames cannot be decoded safely for credential redaction, their bytes stay quarantined locally.
The known failure can still be reported centrally; sync explicitly reports the remaining local-only evidence,
including interrupted streams without an outcome receipt. Saved submission envelopes are retained privately
even when their journal callback failed before registration; this grants no continuation permission.
Terminal receipts include a hashed inventory of their capture files. Missing or changed captures block a
successful completion unless those exact bytes were already acknowledged centrally. Other returned research
is still retained, and restoring the expected bytes permits transfer without another provider call. Older
receipts without a capture inventory remain explicitly unverified rather than claiming a complete archive.
Structured output that repeats an exact private input, including a short input, is retained as private
evidence and reported as a failed execution with no public partial-output reference. It cannot become
a public snapshot or authorize another provider call.

Workspaces are created only for a revealed target and run. An omitted destination uses
`coldharvest-<problem-number>-<run-id-prefix>` in the invocation directory. Existing unrelated files,
links, moved manifests and another account's manifest stop with a specific diagnostic. `.ch/manifest.json`
contains identities and the recorded path, never credentials or private prompts. Independent executor
directories remain in private state, outside this shared public output tree.
Evidence and public files are flushed under a temporary name, then published atomically without
replacing existing files. Interrupted temporary writes remain preserved and retries can publish complete
bytes. A journaled claim made on an empty destination permits recovery of interrupted manifest creation.
Cancellation stops reconstruction between file publications, preserving each file already published.

`coldharvest sync [--path <directory>]` requires a local development receipt but does not check provider
keys, probe quota, construct a provider executor or start research. It sends retained receipts and reads
the owner's central evidence inventory. A missing recorded workspace can be reconstructed by this
explicit transfer command; edited/conflicting files are preserved. Public files appear under
`research/<task-id>/artifacts/` and `research/<task-id>/snapshots/`. Full private captures and generated
solve prompts stay in private storage. Literal and JSON-escaped prompt echoes in returned files are
retained privately and reported as failed output, without publishing the affected research. Durable
completion/failure requests and continuation acknowledgments replay even after the executor cache is
lost. A missing local execution receipt may require later reconciliation; sync never treats it as
permission to repeat a call. Bare latest-only resume replays recorded mutations and flushes retained
evidence before new provider work.
Both recovery commands refuse a visible unexpired worker lease before changing the shared account journal
or workspace. Wait for the active command to finish before retrying. Sync with no acknowledged work
remains an offline, neutral result. A returned answer too large for the completion envelope is retained
as partial evidence and reported as a failure, without repeatedly queuing an unsendable completion.
The same retained-failure path applies when valid returned file paths exceed the snapshot manifest
byte budget. Transfer-only sync has its own identity and cannot borrow a worker lease acquired later.
An unresolved execution does not prevent recovery of other archived results; sync reports these issues
and exits nonzero after recovering available evidence. Collected issues and local quarantine warnings
remain visible if a later inventory or workspace operation fails. Explicit paths select the manifest's invocation,
or a unique recorded path if its workspace is missing. Ambiguous missing histories require the intended
manifest to be restored. A supplied destination also identifies history interrupted before workspace
planning. Hidden or agent-control paths from central snapshots remain in private evidence
and are counted as withheld, while safe files are reconstructed. Verified cached bytes avoid repeated
downloads, after the server confirms their current owner/reference binding.

Source-only deterministic coupled tests require Docker and a clean disposable checkout of the exact
pinned server commit `0ba4d75d5ad6042e0e0ce9769729d32fb2a1a4c4`, tree
`3c3797dd22e494ef596f334d50408bbbb4055ba2` (server #24 accepted S06 head), with frozen
dependencies installed and `pnpm build` completed. The contract package remains the S01 export above.
The seed and profile fixtures use the server's synthetic go-v1.4 policy; client #15 C07–C09
completed that migration. Historical qualification results and the current candidate's separate
gates are linked from [client status](client-status.md). `contract-negotiation.test.mts` still checks
that a go-v1.3 profiled start is refused and an existing go-v1.3 invocation is never resumed.
A new setup's explicit seed answer is rejected under a legacy policy without changing server settings.

```sh
COLDHARVEST_TEST_SERVER_ROOT=/absolute/disposable/server-checkout pnpm test:coupled
```

### The go-v2 (launch) modules and their coupled suite

Server #50 B06 moves the client to go-v2.1 in steps. The first step adds the protocol foundation under
`src/launch/`, beside the go-v1 code (which the commands ran until the switch described under `commands.ts`):

- `service.ts`: the go-v2 codec and HTTP caller (`LaunchService`). It sends only registry-valid requests, maps a
  refusal to its code and request ID, and rejects a reply that does not answer the request.
- `journal.ts`: the go-v2 account journal, in `launch-journals/` beside the go-v1 `journals/`. It records each
  invocation's first request, workflow, executions with their physical requests, uploads and pending mutations,
  and refuses any update that rewrites an identity or moves a record backwards. Every save reads, checks and
  rewrites the whole account under its `.lock`, so parallel slots queue: a save waits up to 60 s, counted from when
  it was queued (saves queued in one process share it), for another live command's save, retrying every 10–50 ms
  (jittered), says once per command after 3 s that it is waiting, and only then reports `busy`. Once its command is
  interrupted it waits at most 5 s more, and a second interrupt gives it up at once; nothing of a save is written
  before it holds the lock. A dead writer's lock is recovered at once, as before, even during a forced exit; whether
  the holder is alive is asked at most twice a second (0.1.29; the wait was 2 s, too short for a 20 MB journal and
  five slots).
  Past 16 MiB a save compacts (0.1.30): each settled attempt that is neither the latest, the newest own attempt of
  its slot, nor the one being changed or appended moves its operations and uploads to
  `<account>.archive/<invocation>.<sha256>.json` (its exact serialized record: private, written and fsynced, then
  the archive folder and the journal folder synced, before the staged account that holds only its stub is renamed
  in), and keeps every other field with the archive's digest, length and counts. Settled means started-and-rejected
  or a finished, completed or closed workflow, with no pending operation, every dispatched execution delivered and
  every upload finalized. Compaction is best effort: when an archive cannot be written the save is written whole
  (within the limit) and a later save compacts. A save compacts only once this client's writer stamp (fsynced) is in
  place, so an older client refuses a compacted journal as `newer` (0.1.29 does, and writes nothing); development
  builds share one version, so an older one says `corrupt`. `load()` returns stubs; `restore()`, `entry()` and
  `latest()` read back one attempt's archive, checked against the stub (file mode, length, digest, schema, identity,
  counts and fields; the last few read back are reused only while their file is unchanged), and a failed check is
  `archive` naming that attempt and file: only work that needs that attempt stops (sync and publish of it, the
  results-folder refresh after a check, adoption of it, which offers it again later). Changing an archived attempt
  restores it first, and it stays whole until a later save compacts it again. Recovering a dead writer's compacting
  save reads each new archive from disk, refuses a compacted attempt that was not compactable, and writes a missing
  or damaged archive again from the whole attempt the account still holds (it must match the stub's digest). A save
  that leaves the file past 48 MiB says so once per command; past 64 MiB a save is refused as `full`. Archives no
  stub names are left in place.
- `session.ts`: exactly-once mutations. The whole request is journaled before it is sent; a lost reply is answered
  by replaying the same bytes, and a refusal that can never succeed settles the record.
- `transfer.ts`: resumable artifact upload under the lease or a dispatch, digest-checked download, snapshots.
  `uploadMany` (#49) delivers the many outputs of one dispatch with the journal written per batch, not per
  file: per 256 files, the local copies (several at a time), one journal write for the records, one
  journaled `registerArtifactBatch` request (more when long paths would pass the request size), the chunks (several at a time; a dispatch's authority names no
  workflow revision), then one finalization per file, recorded in the journal 64 files at a time. A
  finalization is not journaled as a pending request, because the service finalizes an artifact once
  whatever key asks. Labels and records are those of the single-file path, so either path continues what
  the other began, and a file is never registered twice. The solve capture uses it for command outputs and
  produced files. Measured on the development host (`test/coupled-launch/salvage.test.mts`): 5,000
  distinct small files in about 141 s (179 s with the whole launch suite running beside it), against a
  stated bound of 300 s; the single-file path cost 0.16 s
  per file rising to 0.5 s by 500 files (#49). What remains per file is the service's chunk and
  finalization transactions (about 16 ms for a finalization, ordered per workflow). The 60 s that #50 B00
  planned needs one finalization request for many files, which go-v2.1 does not have.
- `solve.ts` `captureSolve` never holds a capture whole (#49; a capture may be 2 GiB). The private record is
  read first (`readComputationRecord`). A first pass reads each file alone (`readRecordedFile`) and keeps only
  what decides the outcome: which files are present, and whether any withholds the log
  (`withholdsPublicComputation`); nothing is published before every present file was asked. A second pass
  reads the files again and uploads them in groups of at most 256 files or about 8 MiB, each group before
  the next is read. `planPublicComputation` gives the commands and each file's shown path from the record
  alone; an aliased file's name depends on the record only, never on which files are present, so a
  file that leaves the capture between two deliveries renames nothing already uploaded; `publicComputation` and `readComputationEvidence` are the same steps over a capture held in
  memory, so both forms decide alike. A file that is gone or changed between the passes is a gap like any other: every
  file that still verifies is delivered as evidence, and no command output, log or snapshot. `test/launch-capture.test.mts` compares the two forms; `pnpm test:scale`
  (`test/scale/capture-memory.test.mts`, not part of `pnpm test`: it writes 2 GiB) measures the
  delivery of a 16 MiB and a 2 GiB capture, each in a process of its own under a 64 MiB JavaScript heap:
  peak resident memory about 130 MiB and 155 MiB, against an allowed difference of 64 MiB. (Without the
  heap bound the difference varies between about 45 and 85 MiB with the collector's timing: each file is
  several megabytes of short-lived text for the host-path checks.) The private record itself, with its
  inline command outputs (192 MiB at most), is still read whole.
- `lease.ts`: renewal with heartbeat grace (server #57 R3d). A failed heartbeat is retried with backoff inside
  the window the server last confirmed. Server work is cancelled only on a reported loss, an expired session
  or a closed window, and the scope's signal is never the provider process's signal.
- `output.ts`: what a model returns for each role and how it is read (server #57 R1). A returned value is
  normalized, then validated in full. Three normalizations exist and each is recorded with the output: a JSON
  string where the schema wants an object or a list is parsed; a compact solve envelope with no `files` gets an
  empty list when nothing was produced; source URLs take their exact WHATWG serialization. A refusal is
  reported as schema paths and rule names only, never as returned text.
- `engine.ts`: the adapter request for a task (instructions, the budget text of R2e, output rules, task input),
  and the delivery observation and settlement derived from the adapter's receipt. Token counts come from the
  private per-response usage ledger and the harness aggregate, so the count observed, the count delivered and
  the ledger agree. The terminal does not show per-task token counts (#92); they stay in the delivered
  observation and the ledger.
- `task.ts`: one task from its instructions to an acknowledged delivery, resumable at every step. The exact
  prepared input is registered before dispatch and again as the physical request. The provider then runs
  without the service, so a lost lease or an expired session never stops it; its receipt is retained and a
  later run delivers it. Evidence sent to the service is shape-only: the raw harness stream stays in private
  local state, because it names host paths and the native account, and the service stores public records.

go-v2 tasks run on the existing native adapters (`src/providers/`). A go-v2 request carries a `launch` block: the
grammar the model receives, the corrections it may spend (`turns.repairs`) and what its output must bind to.
With it, the adapters behave as #57 requires on a subscription route:

- Corrections (R1c): Claude Code's own structured-output retry spends `repairs` (the harness is launched with
  `MAX_STRUCTURED_OUTPUT_RETRIES` set to `repairs + 1`, the number of invalid attempts that ends its session),
  and each retry is counted on the receipt.
- Classification (R1b): the harness's terminal status names the cause before any usage is consulted, so
  `error_max_structured_output_retries` is an output-contract failure and never a budget stop.
- Limits (R2): only the wall clock, one command's wall time and the scratch size stop work. Joint tokens, tool
  calls, searches, fetches, requests, commands and file counts are observed and reported as crossings, and an
  answer that arrived is delivered. No `--max-turns` is passed for a go-v2 task.

A local process the client stopped, or saw exit with no terminal frame, settles as a failure with its exit
evidence, including whether any provider output was captured (R4); the service decides the one automatic retry
from that. A settlement takes its times from the adapter's receipt, so a delivery that was interrupted is sent
again as the same bytes. A settled or closed task whose receipt this journal still holds is delivered under its
own dispatch, where the service keeps it as evidence.

An answer that arrived is delivered. A definite end (a terminal frame, or a confirmed local exit) with a
valid output and its retrieval evidence completes the task even when a hard limit stopped the process as the
answer arrived, or when the harness gave up correcting an output that normalization accepts; an uncertain
execution never completes this way. The automatic retry (attempt 2) adopts attempt 1's accepted preparation
unchanged, so a harness that changed version in between cannot alter the acknowledged input. The delivery
observation's `requests` is the number of request inputs ColdHarvest registered, which the service checks;
the harness's own model requests are in the usage ledger.

- `solve.ts`: what a solve leaves behind and what a critic is given of it. Every file a solve produced is
  uploaded as a research output and entered in an immutable snapshot (the capture id is the client execution
  id, so a resumed delivery ends in the same snapshot), with the computation log as evidence, whether or not
  the solve returned a valid answer. The published form tokenizes exact host-path spellings; a capture that
  still names the host in another encoding is not published and the task settles with that cause. A critic
  receives the text of the snapshot's files within a bound: 512 KiB per file, 256 files, and 4 MiB in all
  measured as the request carries it (JSON-encoded twice, paths and omission records included). K4: every
  critic is also bounded in tokens, counted at 1.3 bytes a token (dense numeric tables tokenize near 1.4; CH-153's
  1.99 MB critique turn was about 1.34M tokens): the files, the task input, the output references and any earlier
  research together take at most half of the provider's assumed context window (Anthropic 1,000,000 tokens,
  OpenAI 400,000, any other 200,000), less 32,000 tokens for the system prompt and tools; the rest is the critic's
  own work. A Codex critic also gets at most the room those parts leave in one Codex turn: the app-server refuses
  turn text over 1,048,576 characters. A turn the provider still refuses for its length (Claude Code's
  `prompt_too_long`, Codex's `input_too_large`) settles as `input_too_large`, a definite end with no local stop,
  so the service never runs the same input again as an R4 retry; a Codex repair that would not fit is refused
  when it is prepared and is not attempted. Files are offered most useful first: a Markdown report at the
  snapshot's root, then files a finding cites as evidence, then proofs, claims and programs, and last bulk data
  (`out/`, `tables/`, `data/`, `logs/`, `.log`/`.csv`/`.tsv`/`.dat`/`.out` files and any file over 64 KiB); smaller
  first within each, then path order. Every omission is counted, and the first 256 are named with their reason. A snapshot
  path that aliases an earlier one, or needs a directory where a file already is, stays in the log only.
  The snapshot also holds the computation log, at `.coldharvest/computation-log.json`; from it the critic is
  given each sandbox command with its output, in sequence after the files and inside the same bound, and the
  number of commands not given.

- `driver.ts`: one command's run of a workflow. It takes the lease when the workflow has none, renews it
  (`lease.ts`), and runs what the service allocates through `task.ts`: at most one task in flight per
  provider, providers side by side. When one provider's task ends, its next task (a retry, a critique) starts
  at once; it does not wait for the other provider. The end of the workflow, a decision and owed receipts are
  looked at only when nothing is in flight, and every task in flight is awaited before the driver returns or
  fails. From the moment a lane fails or blocks nothing new is started, and a lane's own failure is what is
  reported, ahead of a blocker and ahead of an error of the loop itself. It never decides for the participant. A target to confirm, an exhausted search, a
  failed resolver or an uncertain dispatch is returned to the command as a decision, and the matching call
  (`decisions.confirmTarget`, `reviseTarget`, `withdrawTarget`, `restartTarget`, `continueSearch`,
  `closeAttempt`) is journaled and exactly-once like every other mutation. A participant interrupt stops the
  providers and ends the loop, but not the lease scope: what a stopped provider left is delivered and the
  workflow is paused before the command returns. An expired session or a lost lease ends the run with the
  receipts retained; a later worker on the same journaled invocation takes the lease and continues.
  Before anything else, the driver delivers every receipt the journal holds that the service has not
  acknowledged, including one for a task the service holds as uncertain; that needs no lease. The service
  answers a request for the lease with a paused workflow when dispatched work must be reconciled first, and
  refuses it (`WORKFLOW_ACTIVE`) while another worker's lease is live. A started execution that left no
  receipt is returned as the reconcile-or-close decision. Decisions that need the lease ask for it again
  first, because the participant may take longer to decide than a lease lasts; Restart, Withdraw and Close
  are accepted from a workflow that holds none. Each decision's journal label names what is decided, so a
  lost reply is replayed and never becomes a second decision. A decision still pending in the journal is
  settled before any work is scheduled. A dispatch whose provider never started is run by the next worker
  under the same dispatch; the service grants no lease while a task is uncertain, so that one run has none,
  and a second command on the same invocation must not be started while it runs. Receipts owed for settled
  tasks are delivered before the lease is asked for, so another worker's live lease never holds them back.
  A receipt that can no longer be read is reported once per command (`undeliverable`) and holds nothing up.
  A saved decision the service refuses for good is returned as `decision_refused`: nothing is scheduled and
  the participant decides again. Once a start is journaled the adapter is always called, so every journaled
  start has a receipt; if the lease scope closed first, the adapter gets an aborted signal, starts nothing,
  and the task settles as `authority_lost_before_start`, which the service may retry once.
  Work that is active elsewhere (another worker's live lease, or the target held by another workflow) is
  returned as `busy`. A saved Restart is never replayed by a later worker, because it names the worker that
  takes the lease; a dispatch closed by a takeover is not started. A saved Continue is replayed as itself,
  and its refusal is the answer: the participant is asked again for the batch as it then stands. A saved
  decision refused only with `WORKFLOW_ACTIVE` is a `busy` stop too. A lost lease or an ended session is
  returned as a stop, wherever the service reported it. Every stop that hands the run back while the lease is
  held gives the lease back first.

- `accounts.ts`: the go-v2 local account (`launch-accounts.json` beside the go-v1 account file, which is
  never rewritten): the development receipt, the settings the service last acknowledged (never an older
  revision), provider keys, and the notice versions accepted in `setup`. A login is saved with its key and
  the client identity it was first sent with, before it is sent, so a lost reply is replayed with the same
  bytes even after an upgrade. A pending login of another contract revision is replaced by a new one, and so is one whose replay the
  service refuses for good (its session expired or was revoked meanwhile): `login` then sends a new one.
- `commands.ts`: the go-v2 controller for `login`, `logout`, `setup`, `go`, `run [--fresh]`, `target`, `seed`
  and `resume`, and what `src/app.ts` dispatches them to. Its terminal behaviour follows the go-v1
  controller's wherever go-v2 has the same step: the login and setup lines and their order of questions,
  `login` leading into `setup` on a terminal, the resolved results path shown exactly, the messages for a
  backend that is down, not in development mode or refusing the session, and one line (never a stack trace)
  for an unexpected fault. A new start the service answers with a refusal is recorded as refused, whatever the
  code; only a failure that does not say whether the request was applied leaves it open. The replay of a
  start on `resume` is never recorded as refused: the service has already applied that start, so an error
  there is reported and the next `resume` replays it again. `login` calls stored setup ready only when every
  enabled route is one a start accepts in this build. go-v1 journals, accounts and evidence stay on disk
  untouched; no installed command reads, uploads or redispatches them any more, and go-v1 research reaches
  the launch database through the server's importer, not through this client. Every command first
  reads the session (which renews it and refreshes the cached settings). A start journals its exact first
  request before sending it. Nothing is started on an API-key route (this build cannot run one, and a
  started attempt keeps its routes) or without an invocation directory. `resume` continues the account's
  latest invocation as the service names it (`latestWorkflow`), as a new worker; when that invocation is not
  in this machine's journal it says so and reports no older local attempt in its place. `resume` never
  starts an attempt: a start of this machine is replayed, with its own bytes, only when the service names
  that very invocation as the latest, which means its reply was lost. Even then `resume` drives as a new
  worker, never as the worker the start named (the command that sent it may still be alive); the lease the
  start granted lapses first, and until then the command reports the work as active elsewhere. A start the service does not
  know stays unsent and is reported, also beside an older attempt that is resumed; the participant runs the
  command again. "Nothing was started" is said only when that is established (the service knows no attempt,
  or its latest is an older one of this machine); when the latest attempt was started elsewhere, the report
  says that this machine cannot tell. The `session` read replaces the cached settings even with a lower revision (a recreated
  development database starts its revisions again); only a mutation's reply never moves them back. `setup` shows the go-v2
  contribution notice (`LAUNCH_CONTRIBUTION_NOTICE`, its own version; the wording is the owner's, 2026-12-06): under
  go-v2 everything the research produces is public by default (AGENTS.md also makes generated prompts, model inputs
  and typed target descriptions public), so the go-v1 notice and its acceptance do not apply. An account holding an
  older acceptance is asked again before `go`, `run`, `target`, `resume` or `check`; `close` and `sync` do not ask.
  The selected target is shown as soon as the service reveals it (for `go`, after the prior-resolution
  screen passed); that display asks nothing. Progress and the target display are written through one chain
  that never rejects: a failed or cancelled display cannot end the process while providers are stopped and
  their work is delivered. Ctrl+C during a request exits as a cancellation. After an interrupt the command claims only what is
  known: the driver's `interrupted` stop says whether its workflow is the service's own answer after the
  interrupt, and the command words the state from that answer (paused, waiting for a decision, already
  ended, or running under another run that this command did not stop). It counts separately the provider
  receipts the journal names and has not delivered, and the provider calls whose outcome is not known here.
  A receipt is called retained only when the journal names it: `task.ts` writes any execution state past
  `started` only after it read the adapter's receipt. What the receipt holds (an answer, a partial run, a
  stop) is not claimed. A journaled start, or a local record that cannot be read, establishes none. `setup` saves the accepted
  notices only together with the settings the service acknowledged, so a failed settings request never
  leaves setup looking complete. The close prompt for uncertain
  work says, per call, whether nothing is retained here or a result is retained but could not be delivered;
  closing gives that result up for good. For a call with nothing retained it also says that the call may
  still be running or billed, and that closing does not cancel it. A target description is echoed exactly as
  it is about to be sent (`submittedLines`, the go-v1 echo), for the first request and for every revision,
  and the revision editor opens on the description typed last: the newest journaled revision in any state,
  else the text the attempt was started with. The controller then calls the driver in a loop and acts on each stop: it prints results, or asks
  the participant. Every question offers "Decide later", preselected, and outside an interactive terminal
  every answer is "later": nothing that calls a provider, ends a target or closes an attempt happens without
  an explicit choice. Before a target is confirmed, every field of the proposal is shown (`proposal.ts`):
  the defining text exactly, untruncated, with invisible characters as visible tokens, and the resolver's
  retrieval record (each retrieved source with its finding and whether it matches the exact statement, the
  leads and their dispositions), because Yes binds the whole proposal by digest. Stopping an exhausted search closes the attempt (the contract has no other end
  for it, and a waiting attempt refuses every new start). A choice the service refuses for good is reported
  and the attempt is looked at again. A command that ends by an error or a cancel outside the driver (a
  decision takes the lease again before its request) gives a lease it holds back first (`giveBackLease`),
  so the next command is not refused until the lease lapses; a decision whose request never arrived is then
  refused at replay and asked again. Progress is one live step per phase with a lane and timer per provider, and
  the ranked candidates as a list screened row by row (#57 R5, #92 B2); without a terminal each phase prints its
  start, each lane's end and its result as plain lines. A running native lane also shows what the session is
  doing (client #41, `src/providers/live-progress.ts`): its searches, pages read, commands, files and output tokens,
  and under the lanes its latest action (a command's allow-listed program and script, `searching`, a fetched
  domain, a plain source-like file name being written or edited, or `submitting the answer`; never paths, arguments
  or values). On go-v2.16 research subscriptions, the model can call the separate CH `status` tool with
  one public `line` of up to 100 characters. Role instructions forbid paths, values, credentials, queries and
  private reasoning. The CLI sanitizes the declared line for the terminal. Status calls use ordinary model
  usage and internal harness accounting. They never submit output, fix retrieval evidence or start a repair.
  The observer
  reads the frames the adapter already parses, updates at most once a second, and is display only: a display that
  fails or stalls never stops or delays the run, and nothing new is stored. Without a terminal the counts are a
  plain line at most every five minutes. A refused output is shown by schema path and rule name
  only (R1d), and observed limit crossings as lines (R2). Work files are
  under `launch-work/<account>/<invocation>/` in the state directory. An attempt with a run ends by writing its
  results folder (`src/launch/results.ts`, server #67 H03) at `go <path>`, or as `coldharvest-<target-no>-<run>`
  in the directory its command ran in: `README.md`, `target.json`, `target.md` (the target's exact texts, status
  and sources), `screen/` (each screen's verdict and
  sources), `results/` (each solve's accepted output), `findings/<finding-id>.json` (each finding of the run,
  under the identity its critiques name), `critiques/`, `unaccepted/` (an output retained but not accepted, labelled
  as such), `files/solve-<n>/` (the files the snapshot of the solve's accepted execution, or of its latest
  one, names by path), `retained/solve-<n>/<artifact-id>` (files that execution kept that no snapshot names: left out
  of one, or survivors of a capture that lost part of itself) and, for any other execution of the solve,
  `unaccepted/files/` and `unaccepted/retained/` by execution; and `.ch/results.json` (what was written). Evidence
  of a solve that nothing accounts for (files finalized before a command stopped, or that a lost capture's record
  could not list) is under `unassigned/solve-<n>/<artifact-id>`, labelled as such; this machine's own request, input
  and execution records (known from its journal) are never among it. One writer at a time holds a folder (a lock in
  the client's state, keyed by the folder's physical path), and a write from an older state of the attempt than the
  folder holds changes nothing. It is made only from the service's public artifacts (the
  workflow's delivered records and each solve's snapshot), so no raw stream, usage ledger, prompt or other
  private local file can reach it. `sync [--path]` writes or rebuilds the latest attempt's folder the same
  way: a file already there with the same bytes is kept, one still holding what the folder last wrote is
  brought up to date, a changed one is kept and reported, and a missing one is written again. A folder holding
  anything that is not this attempt's is never written into, and `go <path>` refuses such a path (or a missing
  parent) before anything starts. The journal records the attempt's own folder once; a `sync --path` copy
  does not replace it. #106: `sync --path <directory> --relocate` is the explicit exception. It names the attempt
  it moves and adopts only a missing or empty directory or that attempt's own folder. It writes the folder as a
  copy would, then records it as the journal's `relocated` location (or as its workspace, when no folder was ever
  written) and the run index's results path; the created workspace stays recorded as where the folder was first
  written. The earlier folder, possibly on a Windows drive, is neither read nor changed, so its local edits are not
  carried. It holds the attempt's verification lock throughout, and `verify` stops after taking that lock if the
  attempt was relocated since it was selected. An attempt with any Lean verification saved on this machine is not
  relocated, because its evidence lives in the folder it ran in. An interrupted relocation, or one whose index row
  could not be saved, is finished by running it again. `run <problem> --fresh` asks for an attempt that is given none
  of the earlier work, prior hints or subfield lessons. The packaged-client coupled tests of go-v1 (`test/coupled/installed*.test.mts`)
  are removed with the switch, because the installed CLI no longer speaks go-v1. Their go-v2 successor is
  `test/coupled-launch/installed.test.mts`: the npm-installed CLI against the pinned go-v2.1 server and
  isolated Mongo, with setup answered in a real PTY, then `go`, `resume` and `run --fresh` from the installed
  command. Its synthetic executables read one fixed scenario with an answer per model-facing role
  (`packagedScenario`, `launchRoles` in the emulator), filled from each request's own output context, because
  a separate process cannot be handed a scenario per task. Being named `installed*.test.mts`, it makes the
  coupled runner pack the client once and retain the tested package for qualification.
  `test/coupled-launch/app.test.mts` drives the same entry point in process, and the PTY login and setup
  flows are also covered by `test/go-cli.test.mts`. An unexpected fault prints one line and its cause
  (`Cause: <message>`, sanitized, never a stack). A `seed` the service does not authorize says so, and a
  finished `seed` is reported as a collection with its cycle count, not as an attempt.

A solve is given its prepared prompt and the earlier findings and results in full; earlier attached files are
named as not supplied. The position of a solve's pre-attempt checkpoint in the stream is not observed yet, so
its delivery states the checkpoint as unobserved and no pre-attempt rating is recorded from it.

**A re-screen keeps the leads of the screen it continues.** The service refuses a re-screen's output that
drops or changes a material lead of the earlier screen (same id, role and source identity), and on delivery it
says only that the output is invalid. The client reads the same rule where the output is read (`readOutput`,
so in `submit` and in the adapter alike): the request of a re-screen carries the earlier leads
(`launch.priorLeads`, taken from the task input's `previousOutput`), and an otherwise valid output that does
not keep them is refused at `retrieval.materialLeads` under `rescreen_prior_leads_kept`, while the model can
still correct it. If a refused re-screen needs a missing reading to substantiate a material lead, the client
settles that refusal without spending a tool-free correction. A correction can use an already retrieved
copy of the same work. Found by the first live gate: two of six re-screens were accepted locally and refused on
delivery.

**The `submit` tool (#57 R6).** Every subscription execution is offered one CH-owned tool, `submit`, whose
input is the role's own output grammar. The model delivers its output by calling it; a refused submission
comes back as a tool result while the model still has its context, and is corrected in the same session without
spending `repairs`. Each issue is its schema path and rule name followed by the rule in plain words
(`src/launch/rejections.ts`, one entry per contract check and client rule). A check the contract makes of a whole
object, which reports only that object's path (a dogfood scout was told just `(root): scout_menu_notes`), is
followed by one indented line per offending element the client finds again in the submitted value: its structural
path and what is wrong with it. Only identifiers the task supplied (menu part IDs, given findings, the target
version) are quoted; submitted text never is, and `submissions.ndjson` still records paths and rules only. The first accepted submission is the output
(`outputSource: submit`); later calls are counted only; the final envelope is the fallback when the tool
accepted nothing or was never offered.

- `submit-server.ts` is the tool: a stdio MCP server that is a file of this package, started by the harness
  as `node <server> <execution directory>`. It reads the execution's prepared request (role, grammar, output
  context), answers with the explained reply text, and writes two private files there: `submissions.ndjson`
  (one line per call: accepted or not, size, digest, issues; never content) and `submitted.json` (the first
  accepted value, written once). It opens no connection and runs nothing. Its verdict is the client's
  own reading of a returned output, the very function the adapter later reads the accepted value with
  (`parseLaunchResearch`: R1a normalization, schema, bindings, transport validity), so it accepts exactly
  what delivery accepts; it also names what delivery would only skip (a scout candidate outside the selected
  fields). The files a compact solve names are bound later, at capture.
- Claude Code (as #50 S0 established): `--mcp-config` names this one server instead of the empty map, the
  `mcp__*` tool ban is dropped, `--allowedTools` gains `mcp__ch__submit`, and `--safe-mode` is omitted because
  it disables every MCP server. `--restricted`, `--strict-mcp-config`, the empty setting sources and the
  permission switches are unchanged; `docs/native-providers.md` lists what keeps customizations out without
  safe mode. A harness that does not list the tool is not a failure; an MCP server other than `ch` in its
  init inventory stops the task. A `submit` call is an internal call of the all-tool count, like the final
  envelope's tool.
- Codex: `mcp_servers.ch.command`, `.args` and `mcp_servers.ch.tools.submit.approval_mode="approve"`;
  `approval_policy` stays `never`. Config readback must show exactly this server enabled, with this command,
  and every other server and plugin disabled. A participant's own server named `ch` refuses the execution
  at preparation, before its input is registered or anything is dispatched; one added later is caught by the
  readback. `mcpToolCall` items for this server and tool are submissions; any other MCP item is
  still an unexpected item.
- The adapters do not trust the stream for the verdict: after the process ends they read the server's log.
  `submitted.json` is used only if it is the bytes the log names. The server writes the accepted value whole
  (a temporary file, then a rename) before the log line that names it, and both the server at a restart and
  the adapter reconcile the two files the same way (`reconcileSubmissions`): a log line cut short is dropped
  and the log rewritten to end on a complete line before anything is appended; an accepted value whose line
  never arrived gets its line restored from the value itself. So a server the harness starts again continues
  the count, never replaces an accepted output, and never appends to a fragment. On Codex a `submit` call
  made directly as a function call of the CH server, instead of through `exec`, is accepted and counted the
  same way. A failure read from the final message alone (a Codex final message that reads as a refusal)
  applies only when that message is the output: it never vetoes an accepted submission. An accepted
  submission is delivered as a completion whatever the session did after the tool took it (a provider error
  in a later request, a refused or missing final envelope, a lost connection, a process that simply exited),
  once the session has ended definitely or the process is known to be gone. Only a session that was not the
  one authorized (another model, an ungranted capability), the participant's own stop, or a local record
  that cannot be trusted still withholds it. If the accepted value itself can no longer be read back as the
  bytes its log line names, or either file exists and cannot be read at all, the execution fails
  (`storage`): the final envelope, which may be a different answer, is never put in its place. An accepted
  submission is the output only with the retrieval evidence the role requires behind it, judged at the moment
  the stream showed it accepted: a retrieval the session started afterwards and never finished does not take
  the output away, and one that only succeeded afterwards does not make it good. (When the stream did not
  show the acceptance, the evidence at the end of the session is judged.) An accepted output that fails this
  is not retained, the execution fails, and the final envelope does not take its place: a prior-resolution
  screen never passes on an answer that had no successful retrieval behind it.
- Saved bytes are never changed by parsing: `launch.submit` and the receipt's `submissions`/`submitted` exist
  only on executions that offer the tool and have no schema default, because a prepared request is compared
  with its own bytes and a receipt with its own digest.
- Codex readback also refuses a `ch` server record that carries anything this launch did not set (an
  environment, a working directory, a remote endpoint, a tool filter): that is a participant's own server
  of the same name merged with ours. The registered (uploaded) request records
  the server as `<node> <coldharvest>/submit-server <execution>`, with no local path.

**API-key routes on go-v2.21.** Every current API-key role uses the participant’s native Claude Code or
Codex CLI, including solve computation, formalization and publication. Setup stores the key locally and
records consent to bill the participant’s API account. A policy must offer the provider and mode.
The same model, sandbox, submit tool and observed execution limits apply in either billing mode.

The usage report labels API-key estimates in dollars at published API list rates. Claude Code’s own
cost figure is a list-price estimate. An actual charge is available only if the provider reports one.
Archived direct-API dispatches retain their original observations and receipts for recovery.

**The route check (#57 R7c, `route-check.ts`).** `ch check` runs one small task on each subscription route
of the newest plan this machine holds, with the route's real model and effort and the real output schema of a
role it serves. It calls the providers, so it only runs when the participant asks.

- After a matching Codex `turn/completed`, the client closes app-server stdin and drains the owned
  process group's pipes. A validated `submit` remains deliverable if local teardown subsequently times
  out or loses the connection. Recovery uses the terminal's execution, thread and turn bindings and
  preserves the original cleanup status in the receipt. Client #64 records the 0.172.0 and 0.173.0 cases.
- A route is a provider, model and effort. It is checked with the most telling role it serves: the
  prior-resolution screen or the quick screen (one retrieval), else the solve preparation, else the critique
  (a frontier route that serves only solves and critiques). A subscription route with none of these is named
  as not checked. API-key routes are never checked here.
- The task is local: its instructions are built from the vendored contract as the service builds a task's
  (grammar, budget text, `submit` tool), it runs through the same native adapter in its own directory
  (`<state>/coldharvest/local-development/route-checks/`), and nothing is dispatched, registered or delivered
  to the service. A route passes when the harness returns a valid output for the schema; a failure is shown
  by its kind and fixed detail, never by model output. The contract binds an output to its task by
  identifiers (target version, reviewed result, snapshot); the check makes its own and shows them to the model
  in the task input under `outputBindings`, because a model can only repeat what it was shown, and names
  there only fields the role's output schema has (a critique's output has no target version). The task is
  given the route's own limits and never more than a small task needs (12 requests, 8 tool calls, 4 searches,
  4 fetches, 10 minutes). A go-v2 subscription execution is stopped by its adapter only at the deadline, so
  the check itself stops a task whose model makes a ninth tool call, and that route has not passed. An interrupt during a check is the command's interrupt, not a failing route.
- Each route's line states its API-equivalent spend from the usage report the adapter wrote (its upper
  estimate) plus $0.01 per web call (the larger of the searches the adapter classified and the web tool calls
  the ledger saw), and the check ends with the total. A spend is measured only when the
  report covers every request (accounting complete, no unpriced response); otherwise the line says that it
  could not be measured and gives the part the ledger accounts for, and the total is "at least". One gap is
  bounded and so counts as measured: when the harness's own aggregate exceeds its identified responses and
  that is the report's only gap (Claude Code counts its web-search helper requests only in the aggregate;
  found by the first live gate), the tokens beyond the responses are added at the dearest dated
  rates among the models the aggregate itself reports usage for (the usage ledger keeps their names). The
  figure is an upper bound, read from a replay of the execution's capture. It is not given, and the spend
  stays unmeasured, when the aggregate names no model, names one without dated rates, does not state every
  model's count of web searches, or is below the identified responses in any component. The aggregate's
  count of searches is charged when it is the largest (a helper request can run several behind one tool
  call).
- `COLDHARVEST_CHECK_LIMIT_USD` requires a guaranteed API-equivalent upper bound for a whole execution, including native tool rounds. A capped check displays each route’s capability before dispatch. Codex CLI and Claude Code currently have no enforceable bound in these units. Both stop before provider work. An uncapped participant check can still run. Usage reports retain measured estimates, lower bounds and unknown usage separately from actual charges.

- A pass on every route is recorded privately beside the account (`route-check.json`): the model policy of
  the plan, the prompt policies of its subscription profiles, the research contract revision the output
  schemas came from, the harness version each provider ran on, and the routes. At the start of `go`, `run`
  and `target`, once the plan is known and before any model works, the client reads the installed harness
  versions (`--version` only) and says what has changed since: no check yet, a record that cannot be read,
  another model policy, a prompt policy the check did not cover, another contract revision, another harness
  version, a route the check did not cover. A pass that cannot be recorded is said, and the next start offers
  the check again. It then offers the check (never preselected). Declined,
  the attempt runs. Accepted, the lease is given back first (the check takes minutes), and a check that does
  not pass leaves the attempt started and paused with nothing run; `ch resume` continues it.
- `ch check` before any attempt says that the routes are not known yet: only a started attempt has a plan.

**The live gate (#57 R7b/R7e/R7f, `scripts/live-gate.mts`, `scripts/live-gate-lib.mts`).** Source-only
operator tooling for the live check sessions an issue names (server #50 B06L, B09). It calls the providers
through the installed Claude Code and Codex logins, on subscription routes only, and is never run by a test
suite or CI. Every invocation is `node scripts/live-gate.mts <absolute-gate-directory> --authorize-live-calls
<part>`; without the authorization word nothing is read or started.

- Isolation. `serve` starts a disposable Mongo container and database pair of its own (the coupled suite's
  helpers and labels), applies the launch migrations, inserts one participant and publishes the staged launch
  policies only there, and runs the pinned server checkout (`COLDHARVEST_TEST_SERVER_ROOT`) on the client's
  fixed origin, `127.0.0.1:3030`. Its database has real fields (mathematics, theoretical computer science,
  physics), because a resolver must assign its candidate a field it is shown. If something already listens there it refuses and touches nothing. On
  interrupt it removes its container and volume. Every part runs the client with `XDG_STATE_HOME` and
  `XDG_CONFIG_HOME` under the gate directory; `HOME` is kept, because the harness logins live there and are
  only read.
- The session ledger (`session-ledger.json`, cap $10 API-equivalent). A part is admitted only when every
  earlier part has ended, every earlier part's spend was measured, and the spend so far plus the part's
  reserve fits the cap; otherwise it is refused with the reason. The ledger is written under an exclusive
  lock file, so two commands cannot both admit a part. A part's spend is read back from the execution
  directories it made (each directory's usage report, and its receipt for the searches counted and for an
  execution refused before anything was sent). While a part runs, every execution is admitted in its turn:
  none is prepared once an earlier execution of the part could not be measured, or when the part's spend
  plus the next execution's reserve ($0.15 on a screen route) would pass what the session had left when the
  part was admitted (a running harness cannot be stopped at an amount, so an execution must fit before it
  starts). A part that cost more than its reserve counts as what it cost. `remeasure` reads the last part's spend again when it ended
  unmeasured. Before anything is read, every execution on record must still be on disk: the directories the
  part had made when it ended (kept in its record) and every execution the gate client's journal says was
  dispatched; one that is gone refuses the re-reading. The figure the part ended with stays in its record. Each accepted
  reading becomes the lower bound; a later reading below the latest accepted figure is refused too. `settle` ends a
  part whose process died, from the directories its own ledger record lists as existing before it (written,
  with the part's process id, in the step that admitted it); it refuses while that process is alive. A directory that was prepared and never dispatched counts as a measured
  zero.
- `serve` can be started again in the same gate directory, whose ledger and results outlive one server; a
  second start while one is running there refuses and changes nothing of the running one. Each
  start is a new, empty database: run `account` again before any other part.
- `serve --openai-model <model>` (client #42) stages the frontier policy with that OpenAI model (`gpt-6.3-astra`,
  the default since 2026-12-11, `gpt-6.2-astra` or `gpt-6-astra`), so a route check can be run on each before the
  owner selects one. Verification and publication gates keep `gpt-6-astra` until the gate's exact server pin moves
  past coldharvest 2a0591a (the pinned server chooses the OpenAI formalizer itself, from 6.2 and 6). It is
  refused with any other profile.
- `evaluate --route <provider> --only <id,id>` runs exactly the named targets again, for a rerun after a fix
  (the report reads a target's latest result on a route).
- `evaluate --set v2` (and `report --set v2`) reads `test/fixtures/evaluation/screen-set-v2.json` instead: chosen
  cases, each with its expectation (`expect.resolution`: the attempt's last screen reports a prior resolution, or no
  screen of it does). `--set` is given once, as `--set v1` or `--set v2`; any other form is refused before anything
  is admitted. The sets share the results file, and each set's report leaves the other's targets out. A set's
  `retired` cases (each with when and why) are not run, `--only` refuses them, and their results are left out of the
  report, which lists them. The report
  marks each target's latest result on a route pass, FAIL or no result, and lists every screen's verdict, marking a
  prior resolution that rests on a `known_result` lead alone (go-v2.64). Such a resolution counts only when the
  screen before it, its confirmation's first screen, reported one too; an attempt with a screen that never ran (a
  confirmation the ledger refused) has no result. The report then lists each evaluated target's spend against the
  reserve it was admitted with and the session's spend over its cap; where spend was not measured in full, the
  figures are lower bounds and what they do not prove is said to be unknown.
- `evaluate --owner-approved-unbounded-screens` evaluates on a route that guarantees no spend bound per execution
  (neither subscription route does), only with the owner's approval for that session. Each target is admitted only
  with twice the worst measured evaluated target of the session so far on the same route (its confirmation screen
  included, and a re-screen its attempt ran on the other route), at least $1.00, left under the cap (read in the same
  locked step that admits it), and each of its screen-route executions only with that worst target's whole spend,
  at least $0.50, left under what the target had. A running screen cannot be stopped at an amount, so the session
  can pass its cap by what the last admitted target spends beyond its reserve; the report says so. No other gate
  command takes the flag, and without it the route is refused as before.
- `evaluate --route <provider> --count <n>` runs the next targets of the screen evaluation set
  (`test/fixtures/evaluation/screen-set-v1.json`: public problems, each labelled resolved with the resolving
  paper and its date, or open with a dated public list) through the real `target` flow: the resolver, the
  confirmation and the prior-resolution screen with its one re-screen. A guard interrupts the command before
  any other role is prepared, and the attempt is closed, so no solve ever starts. Each target is its own
  part; inside it, once the ledger has admitted it, the account's default provider is set to the route (the
  client names no screen provider of its own), so a command the ledger refuses changes nothing. A result belongs to the attempt its own command started: when none was started (a refused start, an
  ended session), the target is recorded as not started, and only such a target runs again later (a target
  whose attempt started is done on that route whatever came of it; the report reads a target's latest
  result on a route). A start that was sent and not acknowledged is settled by asking the
  service for the account's latest workflow: an attempt it did start is closed, and only when the service
  cannot be asked does the command stop. A row is written for a target before anything is spent on it, and its result before its part
  ends, so a command that dies in between leaves a target that is known to have started and is not paid for
  twice. A target whose attempt started always gets its result, an interrupt
  included (what it left is read and its attempt closed under a short deadline of their own), and the
  result is recorded under the provider whose route ran its first screen; a screen that ran on another
  route than the one asked for stops the command. A result lists the screens
  that ran, each with the provider read from its executions and the verdict of its accepted output (a screen
  is a task with its automatic retry; a repaired output is read from the repair's own directory).
- `route-check --client <path>` checks the session ledger. Neither native subscription route currently guarantees a whole-execution spend ceiling, so the gate refuses before launching the supplied executable.
- `expiry` ends every session of the disposable database once the first task's harness has named a provider
  request (the task is then with the provider, past the adapter's checks and the harness's connection), and
  passes when the provider
  finished all the same and `login` then `resume` delivered that output with no second provider execution.
- `kill` sends SIGKILL to the harness process itself (not the adapter's supervisor above it) of a running
  task, twice, once the task's harness has named its session (the adapter's readiness probes, which run the
  same executable, are over by then, and no model output need have arrived, which R4's retry requires), and
  passes when the first kill was
  retried once (R4) and `resume` then offered restart or withdraw. Run `kill` last. When the killed execution has unknown usage, the ledger blocks the retry and every later admission. The older `--owner-approved-unmeasured-kill` flag cannot authorize an unmeasured retry in a capped session.
- `report` prints, per provider, every screen its route ran (a re-screen under the provider that ran it) as
  passed, prior-resolution-found, incomplete and no-accepted-output counts against the labels, names each
  resolved target whose attempt went on as novel, lists every target without a valid accepted screen output,
  and ends with the session ledger. It reads files only.
- `test/coupled-launch/live-gate.test.mts` rehearses the evaluation and both recovery checks on the synthetic
  executables against the pinned server; `test/live-gate.test.mts` covers the ledger, the spend scan, the set
  and the report.

**What the participant is shown of a target's record (`history.ts`).** Display only; nothing here decides
an attempt, and a record that cannot be read is said in one line while the attempt continues.

- `ch run <problem>` shows, once the attempt has started and before any model works on it, what is on
  record for the target (`getTargetHistory`, following its cursor: a page mixes attempts, findings and
  results): the number of attempts and the standing outcome, the difficulty ratings, the findings by kind
  and standing, the most recent findings (one line each) and attempts, and whether this attempt builds on
  the earlier work (`--fresh` withholds it, otherwise the models get the records that fit the
  attempt's input budget, which the attempt itself records). The attempt that has just started is not
  counted among the earlier ones, nor is its start their latest activity. An attempt the service already
  ended at its start (server #67 H02: a target version that is not solve-ready, or one its record rules out)
  is shown no preview: its report says why it ended.
- Server #67 H08: a target whose record holds a proof or refutation is refused as `catalog_prior_resolved` by
  `run`, `target` (with no model call when the text names it exactly, such as `CH-11`) and `go`, and the
  report says so. A resolver may choose a catalog entry that is not ready for a solve and complete it: the
  candidate repeats what the entry establishes, fills what it lacks, and cites and retrieves the entry's
  original source. `src/launch/output.ts` reports those checks while the model can still correct its
  submission; the server adds the completed version on confirmation.
- An attempt that ends without a research result says why, in plain words (`src/launch/ends.ts`), instead
  of "complete": not solve-ready, a prior resolution found (with the resolving source, read from this
  invocation's own delivered screen, or a pointer to the target's record), an incomplete prior-resolution
  check, a screen that failed definitely (with its settlement cause), a failed preparation, a closed step,
  and the other admission ends. An end this client does not know is said by its key.
- A resolver proposal shows a date at the precision recorded (`2016`, `2026-11-17`), its documented status
  without repeating a date the status text already states, and an instant stated as exactly midnight or noon
  UTC as that day with the recorded time named as a placeholder.
- When an attempt ends it shows one card (#92 B2): the outcome as its title (a result meets its standard only
  with a supporting exact or implying review), each distinct result with its review and `targetMatch` unless
  the title states all of it, the headline proof and this run's findings counted by standing after review
  (claimed, supported or objected to by the critic, formally checked), the difficulty change, the record when
  the target has more than one attempt, the results folder, the cost estimate and the command's time. Up to
  200 findings are read; when the target holds more than were read, the card says the count may be
  incomplete. The full findings are in the folder's `README.md`. The card is printed even when an interrupt
  stops it part way, and says what is missing.
- Delivered tasks show as lanes of their phase's step; a stopped task also prints its cause. Token counts are
  not shown on screen; the delivered observation and the usage ledger keep them.

**Recorded-stream fixtures (#57 R7d).** A live failure is kept as a test without keeping what was said.
`scripts/stream-fixture.mts` turns the private capture of one native session into a shape-only fixture:

```
node scripts/stream-fixture.mts <execution directory>/stdout.ndjson | gzip -9n > test/fixtures/streams/<name>.json.gz
```

- Structure is an allowlist. The harness's own containers are known (a message, its content blocks, a
  stream event and its delta, usage counters, a notification's parameters). In them a field name is kept,
  and so are numbers and flags (usage counts, durations) and a string that is a code under a field naming
  shape (`type`, `subtype`, `status`, `stop_reason`, a tool's `name`, an error code). Every other string
  becomes its size in UTF-8 bytes (`{"$text": n}`); identifiers become stable pseudonyms (so a tool result
  still names its call); the capture's own session, its model and its effort become tokens a replay binds to
  its own (a frame of another session keeps a different identity). A line that was not JSON is kept as its
  size.
- Everything else is opaque: a tool call's input, a tool's result, the structured output, a list of denied
  calls, a map keyed by names, whatever a later harness adds. Inside it nothing is shape: strings become
  sizes, numbers 0, flags false, and every field name a placeholder (`$key-n`).
- Of what the capturing machine had installed or connected, only what a go-v2 launch itself offers is
  kept: the harness's own tool names and the CH `submit` tool in the tool inventory, and the CH server in
  the MCP inventory (so a go-v2 capture replays past its init frame). Other MCP tools and servers,
  plugins, agents, skills and slash commands are opaque.
- `contentStrings(fixture)` lists everything a fixture holds that these rules do not allow; the tool refuses to
  write a fixture for which it is not empty, and the test asserts it for every fixture file. The tool
  writes only to standard output and is never shipped.
- The Claude Code emulator replays a fixture (`scenario.replayFile`, expanded with `replayLines` for the
  test's own session, model and effort; replaced text becomes filler of the recorded size). Every live
  failure adds a fixture and a replay test.
- `test/fixtures/streams/screen-2026-11-0{8-a,9-a,9-b}.json.gz` are the three novelty screens of November
  8–9 that go-v1 stopped at its output budget. Each recorded session ends with the harness giving up on its
  structured output (`error_max_structured_output_retries`). Replayed under go-v2, where the count is
  observed, none settles as `output_budget`: each is a definite output-contract failure. The capture also
  shows the system subtype `thinking_tokens`, the harness's running thinking estimate, which the adapter has
  known since server #67 H01.
- `test/fixtures/streams/solve-refusal-2026-11-17-{a,b}.json.gz` (server #67 H01) are Opus 5.5 / max solves
  stopped by Anthropic's safeguards (`stop_reason: refusal`, category `reasoning_extraction`). `-a` is
  execution 036d0dc2 of the B12 dogfood, which the client ended 85 ms after the refusal, as Claude Code began
  its one continuation (an `informational` notice, then a synthetic user frame naming `refused_message_id`).
  `-b` is the same solve replayed to its end: refused, continued, refused again with the harness's own
  `model_refusal_no_fallback`, and a result of `subtype: success`, `is_error: true`, `stop_reason: refusal`.
  Codex captures can be shaped by the same tool. The Codex emulator replays a recorded app-server turn
  (`replayTurnFile`, client #42) after its own live `turn/started`. The two `gpt-6.2-astra` fixtures
  (`builtin-web-62-…`, `reserved-web-run-62-…`) are replayed that way. A web search action's `type` is kept as
  shape.

**Provider refusals (server #67 H01).** On a go-v2 Claude Code execution a refusal frame is not the end of the
session. The adapter records it (`launch.refusals`: the provider's category and explanation and whether the
harness continued, on the receipt and in the shape-only evidence) and lets the harness's one continuation run.
The execution settles `refusal` (`provider_refusal`) only when the session ends with a refusal standing and no
answer: no continuation follows, or the continuation is refused too and the harness says it will not go on
(`model_refusal_no_fallback`). The harness is left to end the session itself (it then writes the refused
response, a synthetic error frame and its terminal frame, `subtype: success`, `is_error: true`,
`stop_reason: refusal`); the terminal frame is the evidence of that end. A session that exits without one stays
uncertain, like any other, and is reconciled. The wall clock still bounds the wait. The H01 spike (2026-11-17) found the trigger is `max` effort on solve work: every
`max` solve was refused, whatever the instructions, input, schema, tools or problem, and the continuation was
refused as well; at `xhigh` and `high` none was.

#193 (2026-12-21): Opus 5.6 refuses some research, most often in number theory, complexity theory, cryptography and
quantum algorithms, as `cryptanalysis`, on the first request and before any output. The adapter keeps the provider's
request ID of each refused request (Claude Code's `request_id` on the `model_refusal_no_fallback` notice and the
refused response's frames, and the response a continuation names) in `launch.refusalRequestIds` on the private
receipt only; the shape-only evidence never carries it. A solve a model's safety check refused says so when it stops
(`Opus 5.6's safety check refused it`), and the end card names the target: for Opus 5.6 and `cryptanalysis`, "Opus
5.6's safety check refused CH-N: it currently declines some research in number theory, complexity theory,
cryptography and quantum algorithms."; any other refusal names the model alone. With no result, that line
is the card's title in place of an end that names no reason. A run the plan refused Opus 5.6 (`model_not_found` before
any output) records it as unavailable, as a refused Mythos run does, without the `model_unavailable` close.

**Opus 5.6 first (go-v2.82).** `solveModel` selects the primary Claude preparation, solve and critique route.
The server pins the scout and `refusalFallback` to the ordinary model. A declined step has a new task ID with
`retryOfTaskId` and no accepted input. Prepare it from the same instructions with the new model and a fresh
session. Setup can pause this before dispatch. Do not start another run, apply a local refusal skip or announce
the end of a lane. The following separate continuation rules apply only to older plans.

**Opus 5.6 for the solve (go-v2.69, #193 batch 2a).** A `go` or `run` whose only route is a Claude subscription (a
Claude-only account, or `--provider anthropic`), on a plan this machine's probe found includes Opus 5.6, sends its route
with `solveModel: claude-opus-5-6` (`solveOnlyRoutes`, `src/launch/solve-only.ts`): only the solve runs on Opus 5.6,
every other role on the ordinary route (Mythos 5.2, or Fable 5.2). The session must have been negotiated at go-v2.69 or
later. Nothing is said up front. A service whose policy names no such model refuses the start (or a run's preview) as
`POLICY_UNAVAILABLE` before anything is recorded: the command says "Opus 5.6 isn't offered for research right now, so
this runs on Fable 5.2." and starts once more without it (a new invocation; the refused one is `startRejected`), once,
as the same account; every later start of the command, a GO restarted after a known result included, goes without it.

A refused execution on a go-v2.69 plan (`launch.reportRefusal` on its prepared request) states the refusal on its
failure record: `refusal: {category, beforeOutput}`, the category of the refusal that stood (null when the harness
continued past it, or the provider named none) and whether no response completed before it, with nothing submitted and
no earlier session (the adapter's `launch.refusedBeforeOutput`: every response before the refused one was refused too;
thinking on the refused response is not output). The record's observation then names no request ID, at the top or in
its control terminal; the provider's request IDs (all sessions', up to 8) and its explanation go only in the failure
body, which the service keeps privately. The public evidence keeps each refusal's category and whether the harness
continued, without the explanation. A Codex terminal must name its request, so a Codex refusal is not reported this way.

The service closes a run whose solve Opus 5.6 refused as `provider_refusal` (no failed attempt). This machine keeps the
refusal with the account (`solveRefusals`: the exact model ID, target version, catalog number and when the provider refused it), never the public
record: a later `go` or `run` of the same target version within 30 days runs on the ordinary route and says so in one
line ("Opus 5.6 declined CH-N on Dec 21 · running on Mythos 5.2"). Only the GO's first candidate put next is checked:
one it moves on to after a screen is tried on Opus 5.6 again (#179). A `run` reads the target's card for its version only
when the account has an unexpired refusal; a target that cannot be read is tried on Opus 5.6. A GO whose next candidate
is such a target hands it to a run on the ordinary route when Start is taken: it says the line, closes the GO with the reason
`solve_model_declined` (like a participant's switch, which `resume` also honors) and starts `run CH-N` without the
solve-only model. A new Opus model ID, a new version of the problem, or 30 days later tries Opus 5.6 again.

With the fallback on (the default; `setup` asks "If Opus 5.6 declines a problem, continue on Mythos 5.2 (or Fable
5.2)?", with "Applies when Claude is your only provider. Mythos and Fable use about twice as much usage per token.",
only when the probe found Opus 5.6; `--yes` and a caller that cannot ask keep it on, and `check` shows the answer), a
`go` or `run` that finished on such a close continues at once: its card's title is "Opus 5.6 declined CH-N
(cryptography-related math). Continuing on Mythos 5.2…", and the command starts a run of the same target with
`continueFrom: {workflowId, fallback: true}`, `fresh: false`, no hint, the same providers and the declined run's slot.
A `run --fresh` or a hinted run (by option or typed when asked) is not continued on its own (a continuation inherits the
declined run's work and has no hint), nor one given a results path, by `go` or handed on from it (the declined run's
folder holds it), nor one whose results folder could not be written (`sync` would find the new run): the card names the
run to type, with its options. The service admits it at
`preparing` with no scout or screen; a solve refused part way keeps its evidence, and the new run inherits that work. It
asks nothing (not the route check either) and warns of nothing again; Usage and Time cover the whole command. An interrupt, another account or a sign-out starts none and names `ch run CH-N`.
A refused continuation (`CONTENT_CONFLICT`: the target or its earlier work changed; `INVALID_TRANSITION`: past its
24-hour window, or continued already) and one the service accepted but could not admit (`reservation_lost`, server
#147: the continuation is spent) end with one line naming `ch run CH-N` on the ordinary route. `go --json` reports the
continuing run, with the declined run's own report as `declined`. With the fallback off, or under `resume`, the card keeps
batch 1's refusal title and adds "Run ch run CH-N to run it on Mythos 5.2, which uses about twice as much usage per
token." No run ever switches models inside itself.

**Opus 5.6 beside Codex (go-v2.71, #193 batch 2b).** A `go` or `run` with a Claude subscription and Codex (either access
mode), on a plan this machine's probe found includes Opus 5.6 and a session negotiated at go-v2.71 or later, sends the
Claude route with `solveModel` beside the Codex route as it is. Opus 5.6 runs only the Claude lane's solve; every other
Claude role (preparation, critique) runs the ordinary route, so a Codex result is critiqued on Mythos or Fable. A refusal
in the Opus lane is reported as on a single route and ends only that lane: the command says "Opus 5.6 declined CH-N
(cryptography-related math) · Astra 6.3 continues" (the other lane's model as it ran; without "· … continues" once that
lane has ended), the run goes on with Codex and ends as Codex ends it, and nothing continues it (the service refuses
`continueFrom` on it). Only a lane this command saw beside it counts: an accepted plan that kept no other provider's
lane is a single route's refusal. A card with a result keeps the run's own title, with the refusal beside it; with no
result the refusal is its title. `--json` names the declined lane in `laneRefusals` (`{provider, model, category}`),
however the command ends; a resumed command does not recover one declined before it (#179). The refusal is kept here as on a single route: within 30 days a start
of the same target version runs the Claude lane on its ordinary route beside Codex, with the same one line. The fallback
setting applies only when Claude is the only provider.

**Tolerant adapters (#57 R3).** On a go-v2 execution the two subscription adapters stop for what a launch
depends on and observe the rest:

- R3a: a frame type, system subtype or content block (Claude Code), or a notification or item type
  (Codex: any method outside the 0.167.0 notification schema and the two raw-event methods), that the adapter does not know is in the private capture, counted (`launch.unknownFrames` on the
  receipt and in the shape-only evidence, only when at least one was seen) and skipped. A Codex app-server
  request that asks the host to act is still refused and stops the execution.
- R3b: Claude Code's init inventory may list tools the launch did not grant. A granted tool that is missing
  (WebSearch or WebFetch for a retrieval role, Bash for a computing solve) stops the execution, and so does
  an ungranted tool actually called, on either CLI (for Codex also an item that is such a tool in use:
  another MCP server's call, a command without computation, a file change). The MCP server inventory must
  still show the CH server alone.
- R3c: the harness's own transport retry notices (`api_retry`; a Codex error with `willRetry`) are counted
  (`launch.transportRetries`) and shown as activity, whatever their number or cause. A go-v2 Claude Code
  session is started without `CLAUDE_CODE_MAX_RETRIES=0`, so the harness does retry. The wall clock bounds
  them, and a failure that ends the session arrives as one.
- R3d: see the lease heartbeat above.
- R3e: Claude Code's offline flag inventory requires only the documented flags this launch passes, with
  those of the checks that precede it: the account check (`--safe-mode`, `--restricted`) and, for a
  computing solve, the sandbox startup check. A non-computing launch that offers `submit` does not need
  `--disallowedTools`. Codex's config controls were already those of the role.

go-v1 executions keep the earlier strict behaviour until that runtime is removed.

**The pre-attempt rating (#50 ratings).** A solve states its rating before it starts work and repeats it
in its answer; the service records it only when the client saw it stated first. `checkpoint.ts`:

- The adapters pass assistant text to the profile budget in stream order with the tool starts (Claude
  Code: `text` blocks; Codex: completed `agentMessage` items). The client reads the first valid checkpoint
  in that text, including in prose or a code fence. It accepts the contract envelope
  (`{"kind":"pre_attempt","rating":…}`) and the two CH-40 spellings (`{"pre_attempt":…}` and
  `{"checkpoint":"pre_attempt","rating":…}`). Each uses the same rating schema and is normalized to the
  contract envelope for upload. It was stated first only if it is in the session's first assistant message with any
  text and no tool call of any kind had started by then (the answer call and `submit` included: a rating
  given after an argument, a computation or the answer is not one from before the attempt). Both facts
  are fixed at that moment. Only solves are watched, and never a repair session.
- The receipt states what was seen (`launch.preAttempt`: the rating and `first`, or null when none was
  found). At delivery (from the first session's receipt) the answer's rating is kept only if the checkpoint came first and the
  answer repeats it exactly; the checkpoint is then uploaded (`checkpoint:<id>`) and named in the
  completion's `preAttemptObservation`. Otherwise only that rating is omitted, with `missing`, `late` or
  `contradictory`, and the participant is told; a reason the model itself gave stands. The research is
  delivered either way, and no correction is spent on rating metadata.
- A receipt written before the checkpoint was looked for has no `launch.preAttempt` and is delivered as it
  was then: the answer untouched and the checkpoint stated as unobserved.

**Restored journal copies (#59).** The service registers a request input only once its artifact is
finalized, and answers a repeat of a registered request with the input it holds. A first request input
that this journal holds but never asked to finalize, and that is finalized already, was therefore
finalized by another copy of the journal, which may have registered and started the request. Its
finalization is recorded (the transfer is complete and public), and the request is not started again:
that copy's receipt in the execution's own directory is its outcome and is delivered; without one the
task is held (no receipt is reported, the participant is asked). Resume sends such an input on its own,
through the path that notices this, and its drain goes on past it. A copy restored from before the
reservation was recorded reserves its own input: the service's request index refuses it if the
original's request is registered, and otherwise the original's reservation stays unfinished. A
reservation every copy shares would remove that refusal and let two copies start the same request, so
that case waits on the service (a follow-up).

**The CH repair turn (#57 R1c).** `turns.repairs` is one allowance per execution. A harness's own
structured-output retry spends it inside the session (Claude Code); when a session ends with an output the
contract still refuses and corrections are left, `task.ts` spends the next one on a repair turn (`repair.ts`):

- It is a second request under the same dispatch: its input is uploaded and registered with `kind: repair`
  and the contract's named `failedCheck` before the provider sees it, and the journal records it as
  `requests[n]`. The contract's `nextRequestLimits` decides whether one is due (the shared allowance and the
  wall clock). The execution's deadline is a point on the wall clock, counted from the first session's
  start as the adapter recorded it before launching the provider (`dispatch.json`), so the time between sessions counts too. The repair session is granted what is left less a
  30-second reserve for preparing and registering its request, needs at least 30 seconds, and is not
  started if by the time it is registered its grant would end after that point (the request then stays
  registered and counted, and the refusal is delivered).
- It is a new session with no tools: the same role, grammar, bindings and `submit` tool, the task input as
  before, then the failed schema paths and rule names and the refused output itself (kept privately as
  `refused.json` beside the first receipt; shown up to 256 KiB, and on Codex less when the repeated task
  would otherwise take the turn past its limit; a Codex repair that could show less than 16 KiB of a longer
  refused output is not attempted). Retrieval is not offered, so a repair turn
  follows only a first session whose required retrieval evidence was complete (`launch.evidenced` on its
  receipt), and its corrected output rests on that evidence.
- Its execution directory has an id derived from the client execution id and the request index, so a
  restarted client finds the same prepared request and receipt with nothing new in the journal.
- One observation is delivered for the execution (`combineObservations`): every session's counts and usage
  summed (a counter unknown in any session is unknown in the sum), `requests` and `repairTurns` as the
  service registered them, the last session's output and identity. The accounting labels are derived
  from the summed counters as for one session, so a counter one session could not report leaves the others
  standing. The enforced token count is never less than the sum of the sessions' own: when the sessions
  share no counter that says as much, that sum is stated as a lower-bound aggregate. The usage ledger and the control record are the last session's. The shape-only evidence names
  each earlier session's end state and issues, and a failure settlement states that provider output was
  captured if any session captured some.
- A repair start cut off by a closed lease scope is marked as such beside its receipt, like a first request,
  and settles as `authority_lost_before_start`, never as the participant's interrupt. For a task the service
  has already settled, nothing is delivered while a repair of its execution has started and left no receipt
  yet: delivering the refusal it follows would mark the execution delivered and lose a late answer.
- A repair is only ever started by the call that started every session before it, the first one
  included, under a lease it holds. A call that finds the execution already run (a later command, a
  second process) or that holds no lease (the driver's reconciliation of an uncertain task, which may run
  a dispatch that never started) starts none: the
  dispatch may have been closed by a takeover since, the deadline was set then, and the delivery may have
  begun. It only reads what is there: a started repair's receipt, or, for a repair left unstarted while
  its input was being registered, the registration, which is settled from the journaled request (a
  replay the service answers or refuses for good). A registration the service refuses for good leaves
  nothing to wait for, and the execution is delivered as it stands with the counts the service holds.
  A request this journal registered and decided not to start (too late, interrupted, its scope closed)
  is marked `declined` and delivered as it stands. One the service holds with no such decision is
  ambiguous (#59): a copy of this journal, restored on another machine from before the start was
  journaled, could have started that repair. Its receipt in the repair's own execution directory, for
  exactly the registered bytes, is its outcome and is delivered; without one, delivery is held, no
  receipt is reported, and the participant is asked about the task. The id learned only by replay is
  not journaled, and an id an earlier client journaled without a decision is treated the same way.
  A registration the service refuses for good
  in the starting call ends the same way, and so does a repair that cannot be prepared (its input would
  pass the adapter's bound): nothing is started and the refusal is delivered. The cost is accepted: a
  command that stops between a refused first session and its repair loses that repair.
- An interrupt that arrives while the repair request is being registered starts no session either: the
  request stays registered and counted, and the refusal is delivered with its paths and rules, not a
  cancelled correction. The participant is told a correction was requested only once its session starts.
- An execution with one session and nothing registered beyond it is delivered exactly as that session was
  observed (`combineObservations` returns it unchanged), so a record journaled earlier is replayed with
  the same bytes.
- Not corrected this way: a computing solve (its correction would need the files of its sandbox), an output refused
  for anything but the contract, a session that did not end definitely, and anything once the participant
  interrupted or the lease scope closed. When the allowance is spent the task settles as `output_contract`
  with the last refusal's paths and rules.

Their coupled tests are `test/coupled-launch/`, against the launch server pinned below. The historical go-v2.2 export is `f9e5fa5` from #67 H05. Its predecessor was the go-v2.1 export
`c1710fc` plus the resolver amendments of the first live gate, the server's B05 importer and its B07
settings and B08 wait tests, B09 observation reporting, explicit policy publication and the operator handoff,
then B10 importer privacy/history, ranked-peer isolation and late-observation corrections, the B11 cutover
fixes (field slugs, launch migration 0007, operator roles), B12a's unresolved-lead definition and Claude Code
screens at medium, B12b's launch migration 0008 source access registry, and #67 H08's proof-on-record refusal
and target completion. These changes kept the contracts package frozen. The root `package.json` gained
operator scripts, and its frozen-input guard checks the toolchain versions. The two suites use separate
server checkouts.

```sh
COLDHARVEST_TEST_SERVER_ROOT=/absolute/built/server-at-9baa5e2 pnpm test:coupled --suite launch
```

This opt-in suite starts one owned disposable Mongo replica set per run. Each case applies the real
migrations to a fresh research/secrets database pair and gets its own Fastify server, accounts,
archive, workspace and process-local clock. Only synthetic policies/accounts and deterministic provider
responses are used. Database pairs are dropped after each case, then the runner removes its container
and volume after all workers settle. Failure, timeout and cancellation cleanup are qualified separately
by `pnpm test:coupled:harness`. It fails if the checkout
is missing or wrong; it does not silently skip or contact a normal database. Current evidence covers
private continuation ordering, restart/lost acknowledgments, sequence/hash conflicts, chunk recovery and
public reconstruction after deleting the isolated workspace/cache. The installed cases exercise actual
CLI login, interactive setup, go, bare resume and sync from outside the checkout, with isolated homes
and prefixes. Both native and API provider boundaries use deterministic fixtures. Their receipts include
both commit/tree identities, the contract and packed-client digests, input-before-call ordering and
retained database/public-file outcomes. A dirty development run is labelled as such; final qualification
must run on the exact clean commit in a disposable checkout. No normal database is selected.

Install the companion dependencies with its pinned package manager and frozen lockfile, then build it.
The required server commit is `LAUNCH_SERVER_COMMIT` in `test/helpers/coupled-server.mts`. It can be newer than
the vendored artifact's source in `src/service/contracts.ts`; the shipped client consumes only the vendored artifact,
never this test checkout. The suite fails rather than skips when Docker, the
accepted server source or real PTY setup is unavailable. Its worker count is bounded at six; cases
inside each worker remain serial. Run suites separately from other packing or build commands in the
same client checkout. The parent builds/packs once before workers start; installed cases consume that
verified immutable tarball. [Test performance](test-performance.md) records timings and profiling commands. Remote CI runs unit/format and installed HTTP-fixture
checks; access to the private companion and this real coupled gate are verified on the authorized host.

## Selection and fresh novelty

The selection driver follows the server's current scout or novelty task, using the pinned
default provider. The server persists candidates, checks duplicates and eligibility, and owns the
three-cycle allowance. An existing target still requires fresh full novelty. The client adds no
discipline filter and does not turn a transport error or absent response into a novelty verdict.

Routine search output contains only the role, provider, cycle and actual retrieval activity. It never
copies raw tool arguments, provider text or candidate titles. A passed server target card is shown as a short
card (#92 B2) for an open-problem target: its title, lay explanation, documented status and locator, with the
exact statement, criteria and sources in the results folder's `target.md` (or printed at the end when no
folder is written); a typed refutation or standing-record target shows its full exact display. Workspace
creation and the required preparation handoff follow immediately. There is no target confirmation. An older revealed card retained
during a required novelty recheck cannot bypass that recheck.

Negative novelty, duplicates and no-candidate results automatically use the remaining authorized cycles.
At the limit, the Clack prompt defaults to Stop; only explicit Continue requests three more cycles.
Non-interactive output stops without prompting. Re-entering selection at the limit preserves the
server's budget and makes no provider call. Capacity and retrieval failures retain their receipt and
halt the current cycle. A command-owned heartbeat maintains the current lease; loss cancels work.
Heartbeat requests share the input-upload queue and retain only the latest workflow projection.
They grant no dispatch; an uncertain renewal cancels work without replaying it. Destination parents
get a read-only ownership and writability check before starting research, including the invocation
directory when no path is given. Explicit destinations also get a conflict check. Creation checks
the destination again after novelty.
Latest-only reconciliation preserves the account’s invocation identity and uses a new worker lease.
Unknown provider execution remains blocked.

The selection engine and terminal adapter have real Clack terminal tests and deterministic tests against
Fastify/isolated Mongo for both branches, every novelty verdict, rejected duplicates, explicit continuation,
resume at the limit and failure stops. `go` connects preparation, independent solves and critiques
to the command controller; it authorizes actual configured-provider usage.

## Initial solves and critiques

The default provider prepares the exact private solve prompt. Each enabled provider receives it in
a fresh execution directory without the other solver’s result. Full input acknowledgment precedes
every provider call. Every returned outcome is retained before presentation or upload; a failed or
unknown call cannot become a no-candidate result. All independent solves finish before any critique.
Apparent successes receive a fresh opposite-provider critique (or a fresh same-provider critique when
solo) of the exact hashed snapshot files. Missing reviews remain pending and objections remain visible.

The handoff reports result/review kinds, model identity status, archive status and local path. Agreement
is not proof certification or a priority claim. Capacity, rollback and interruption stop new work;
retained output can still be synchronized without repeating the solve. Ctrl+C uses bounded pause and
retention cleanup. Optional second solves, Lean and repository creation remain deferred.

## Credential-store recovery during development

A busy store means a writer holds `accounts.json.lock`, including a writer interrupted before it
could release the lock. The CLI prints the exact credential and lock locations. An active write
can briefly leave `accounts.json.<UUID>.tmp`; readers report busy, not corruption. Wait for the
other command and retry. An optimistic settings conflict instead asks you to login and run setup
again; it does not imply damaged files.

For a persistent busy error, first stop your ColdHarvest commands normally. Inspect only the lock's
PID metadata and verify that process is no longer running on this machine. If that PID is still
running or ownership is uncertain, leave the lock in place. Never remove a live writer's lock.
After a reboot, a reused PID is also reason to stop and reconcile ownership, not to delete blindly.

With no writer, privately back up the entire credential directory, retaining its permissions.
If there are **no** `accounts.json.*.tmp` files and the lock owner is confirmed gone, remove only
`accounts.json.lock`, then retry login. The previous complete account file remains intact; a lost
login reply keeps its original idempotency key. Do not print or share the account file: it contains keys.

If staged `.tmp` files exist, keep them and the account/lock files unchanged. Their transaction may
contain a receipt or intended settings not present in the old file. Do not discard them or choose
one by timestamp. Automatic credential transaction selection is intentionally unavailable; this case
requires explicit reconciliation before writes can resume. Corrupt or permissive files likewise
remain intact for repair. These conservative stops do not authorize repeating research requests.

## Journal recovery during development

Users are sent to [this machine's ColdHarvest records](local-records.md); this section is the full procedure behind it.
Since 0.1.25 the client stamps each account journal's last writer (its client version and contract revision) in
`<account>.writer.json` beside it, before it stages a write. The journal format itself stays version 2, so an older
client still reads what it can, and never opens the stamp. When a client cannot parse a journal (or a dead writer's
staged one), and the stamp or an entry's recorded start client is newer than it, it stops with `newer` and asks for an
update instead of calling the records damaged. A confirmed dead writer's interrupted save is finished or set aside
with one line (below). Clients up to 0.1.24 report a newer journal as `corrupt`.

The CLI prints the affected account journal, its `.lock` path and the pattern for staged `.tmp`
files. A busy journal can mean another command is writing, or that a process died before removing
its lock. Storage errors can also mean an interrupted rename, disk-full condition or failed flush.
Launch (`go-v2`) journals use `launch-journals`, with retained work in `launch-work`; legacy
journals and evidence remain separate. Use `resume` for launch recovery. The legacy `sync`
command is unavailable on the installed launch path.

For launch attempts, `ch close` asks before discarding the latest open attempt, including one
started on another machine. Interrupt an active worker or wait for its lease to expire first.
A provider call can continue after closure. Late receipts remain evidence only.

Launch journal writes that hold the lock finish before Ctrl+C exits; a save still waiting for another command's
lock is given up (it has written nothing). On the next read or write, a confirmed dead
writer's single complete staged transaction is validated and installed. Truncated bytes are kept
privately with a `.partial` suffix and the previous committed journal is used. If the writer or
transaction cannot be identified safely, use the manual procedure below. Locks from older clients
carry no boot or process namespace identity and require that procedure. Older go-v1 journals
also use that procedure.

1. Stop ColdHarvest commands normally and restore storage access/free space if needed. Read only
   the lock's PID metadata to establish ownership. A missing or reused PID alone does not prove a
   live writer is gone; if ownership is uncertain, leave the files in place.
2. With no writer, privately back up the local-development state directory containing `journals`
   and `evidence`, preserving permissions. Include the committed journal, lock and every matching
   staged file. These contain private inputs and execution receipts; do not post their contents.
3. If there are **no staged files**, the committed journal is intact and the lock owner is confirmed
   gone, remove only that account's `.json.lock`. For a launch invocation, retry `resume` against
   the preserved journal; it reconciles retained receipts before continuing authorized work. For
   legacy recovery, retry `sync` to inspect and transfer retained work without a provider call. A
   remaining storage/corruption error requires repair of the preserved files or filesystem, not deletion of the journal or a new research invocation.
4. If staged files exist, leave both them and the committed journal unchanged. Have a maintainer
   reconcile the transaction against the committed account, private execution receipts and owned
   server evidence before selecting a replacement. Preserve all invocation/execution IDs, input
   start flags, mutation keys and unique retained output. Do not pick by timestamp, roll back a
   dispatch flag, or delete a staged file merely to clear the error. The CLI does not automatically
   choose between interrupted transactions; keep the backup until reconciliation and transfer finish.

Only after that reconciliation may stale staging/lock files be cleared. Never remove a live writer's
lock or interpret an interrupted write as permission to repeat an uncertain provider call.

## Latest recovery and admin collection

`resume` first resolves the service’s latest invocation for the active account. It never selects an older
invocation because the latest has finished. It replays an uncertain start with its original request only
when the service has already confirmed that exact invocation. If a newer local start has no confirmed
workflow, resume stops and preserves its request rather than allocating it or choosing older work.
This also applies to a rejection whose reply was lost: the client cannot infer rejection from silence.
An explicit new `go` (or authorized maintainer start) is required to create new work; `sync --path` can
transfer earlier workspace evidence without starting providers. A new worker identity prevents concurrent commands from
sharing a live lease. Server restart and lease expiry do not turn unknown provider calls into safe retries.

Completed local receipts are transferred before any new model call. A definitive pre-execution rejection
can receive a new execution ID in the same logical task/solve slot after server authorization, using the
exact already-accepted input. Supported in-process Anthropic tool continuations remain within the original
execution. A crashed provider call without a recoverable terminal receipt remains unknown; preserve the
private execution cache. No universal provider-side continuation is claimed. Capacity restoration does not
reset settings, model policy, search budget or solve allowances.

Deleted workspaces can be rebuilt at their recorded path from acknowledged public artifacts. Moved
workspaces must be restored to their original path. Retired pre-solve runs keep their old workspace and
journal history. When a supplied path belongs to a retired run, the replacement uses a sibling named
`coldharvest-<problem number>-<run prefix>` and reports both paths. Public reconstruction is scoped to
that workspace's run; the private inventory retains all runs. When several runs exist, scouting
records with no server-provided run or version association remain in that private inventory;
they are not assigned speculatively to a public workspace. Superseded, undispatched preparations
whose inputs can no longer be uploaded remain in local private storage and are reported as unconfirmed
in the central archive. Preserve that cache. Resume
never silently chooses the current directory. Another client’s active invocation requires its journal
and private execution cache; a completed remote latest is reported without reviving local older work.

The maintainer command `seed N` is hidden from normal help and requires service authorization on every
start/dispatch. Cached capability flags grant nothing. It performs exactly N sequential combined scouting
and provisional-screen cycles on the pinned default provider, counting duplicates and rejected/deferred
outcomes, and never creates solve slots or workspaces. Resume preserves its consumed-cycle counter.
Only isolated synthetic admin fixtures run in automated checks; normal-database collection is an explicit
operator action.


## Updating execution limits and recovering older work

The 2026-10-27 client change permits 100 retrieval calls and a 90-minute task deadline for new
provider work. Existing terminal receipts, including older ambiguous `output_limit` failures,
remain readable. The new defaults do not grant permission to repeat an unknown dispatch or reset
workflow cycles. A cached, undispatched input whose native/API controls differ still fails compatibility
checks before any provider call; preserve it and reconcile deliberately rather than rewriting it.

`sync` supports transfer of retained evidence and known receipts. Latest-only `resume` reconciles
that same account's invocation; it cannot continue a nonpersistent Claude session or reconstruct a
missing completed result from raw tool responses. An unresolved dispatch remains blocked. Source
leads can be summarized privately for the owner, but there is no CLI for importing that note as a
completed candidate or appending it to the old provider session. Fresh `go` creates a new invocation
under normal server authority; it does not resume the old task. Never erase receipts, edit unknown
state, or fabricate a completion to unblock it.

To reproduce an updated installable artifact, check out the exact qualified commit, use Node 24.12+
and the pinned pnpm, then run `pnpm install --frozen-lockfile` and `pnpm pack:local`. Keep the printed
SHA-256 beside the tarball. `pnpm install:local` packs and installs with collision checks; pass
`--prefix /absolute/disposable/prefix` for a rehearsal. Its verification compares every installed
file against the packed artifact. Use the final delivery's exact-commit/package receipt and instructions
for an existing installation. Packaging/installing does not run `go` or contact a provider.

## Prior-resolution rollout

Use the [reviewed client operator procedure](prior-resolution-client-operator.md) for exact retained-package installation, OpenAI-only setup, metadata readiness, bounded smoke and the first full local workflow. [Replay coverage](prior-resolution-replay.md) distinguishes scripted qualification from live accuracy/cost evidence.

### Canary policy staging

The isolated gate defaults to the frontier policy for evaluation and route checks.
For the pipeline canary, start it with
`node scripts/live-gate.mts /absolute/gate-directory --authorize-live-calls serve --cheap`.
This stages Luna/Haiku at low effort in every role, on subscription routes only,
in the gate's disposable database. The server record names `policy: "cheap"`; an
unknown serve option is refused. It changes no owner policy or installed client.
Do not use the cheap profile as evidence about frontier reasoning or frontier route checks.
Stop the gate normally before starting another profile; its session ledger persists,
so changing profile does not reset the $10 check-session cap.

With the cheap gate and its separate account configured, run
`node scripts/live-gate.mts /absolute/gate-directory --authorize-live-calls pipeline --target lonely-runner`.
The target id must be labelled open in the public evaluation fixture. The pipeline runs
`go`, resolves/screens that evaluation target, closes the screen-only attempt, and runs
the resolved catalog target with ordinary continuation. Both research attempts must
finish with archive complete. A closed, paused, missing or partly archived research
attempt fails the check. A unique private `pipeline-*.json` report records every completed
check; the session ledger admits the part and each execution and prints API-equivalent
spend. A failed attempt remains available for explicit diagnosis/recovery; the canary
does not hide it by automatically retrying the whole pipeline.

The pipeline reserves $1 API-equivalent for each active execution before preparation
(or resuming a preparation), with a $2 part-admission estimate. Reservations are
serialized across provider lanes and released only after dispatch settles. Finished
unmeasured work still blocks further admission. These are admission estimates, not
a provider-side spending limit; final measured spend governs the session ledger.
Failure reports preserve command diagnostics and unknown start reconciliation; when
a start remains unknown, stop/restart the disposable server before another attempt.

The final report also requires measured total spend within the session's remaining
room. Final unmeasured usage or a final overrun fails the check even if both workflows
archived successfully. A successful final re-screen is accepted after an incomplete
first screen. Task completion returns any reservation whose preparation was abandoned
before dispatch, without releasing a running sibling lane.

The scripted long-haul policy ingredients and strict evidence validator live in
`scripts/long-haul-plan.mts`. Start its isolated policy with
`node scripts/live-gate.mts /absolute/gate-directory --authorize-live-calls serve --long-haul`.
`serve --cheap` selects the pipeline policy. The long-haul policy adds
45 separate one-minute sandbox commands, 34 requested retrieval searches and 540 small files
on cheap subscription routes. Its 90-minute execution deadline leaves budget-status
finalization headroom; the acceptance window remains strictly 45–60 minutes.
Acceptance also requires at least 45 minutes of actual wall time, 32 searches,
45 commands and 512 produced AND captured files, with completed delivery/archive.
Missing counters fail. Quick synthetic tests do not supply live duration evidence.
Compaction depends on the harness/context volume; record whether it occurred rather
than inferring it from duration. No owner policy is changed by these helpers.

The source-only orchestration/readback helper in `scripts/long-haul-canary.mts`
resolves/screens a public evaluation target and runs it fresh, then reads the actual
`execution_observations`, bound solve task and largest captured snapshot from the
isolated store. It records all solve deliveries; an extra failed/retried solve does
not silently qualify. A quick coupled emulator demonstrates archive completion and
real stored readback while deliberately failing the 45-minute duration criterion.
After starting the long-haul server, use the same directory for these commands:

```sh
node scripts/live-gate.mts /absolute/gate-directory --authorize-live-calls account --default anthropic
node scripts/live-gate.mts /absolute/gate-directory --authorize-live-calls long-haul --target lonely-runner --route anthropic
```

The part selects only the requested subscription provider, validates the disposable
database target and migration ledger before any model call, and reserves $4
API-equivalent for the part ($3 for each active execution plus preparation/finalization headroom). It shares the same $10
session ledger with pipeline/evaluation checks; changing server profiles never
resets that ledger. A unique mode-0600 `long-haul-*.json` report includes stored
observations, produced-file capture counts (excluding the client log), actual wall
time, failure stage and final measured spend. Unmeasured or over-room final spend
cannot pass. A short synthetic rehearsal exits 1 with the duration/count checks
false; it is not a substitute for the live 45–60-minute check.


## Launch handoff and final validation (#50 B09/B10)

The current launch coupled pin is `cb709155efb563f55c4a71b743e800b1330ccea7`, tree
`ca8b60c76a60534d7abbecdbecb7dc40f9d3e8b0`. It serves go-v2.83, exported from
`5a3e3147c126d179482eabd7ee250e06d0750fc1` (`vendor/contracts-source.json`): replies name the newest released version in
`x-coldharvest-release`, the start of a novelty check, a Lean check or a resume carries the client's name and version, a
run's page shows the version that started it, and the preview of a `run` says when the problem is claimed.
Before it was `f53a54d986b5a4c422fa855ae03ee8ca47d48612`, tree
`872767496ecfd4dbfe8bef83954225e51177a9a3`, which serves go-v2.82 (`vendor/contracts-source-go-v2.82.json`).
The previous launch coupled pin was `9d318603f1d92ffac81cb1b471aba8a09ad14221`, tree
`8b49b463872d12b8d515c4a9679ba2623dc22679`. It serves go-v2.81, exported from
`7effe8322f81d32419b28f45a46cc4b2bed774cc`
(`vendor/contracts-source-go-v2.81.json`): a novelty check may read a paper a person supplies (`novelty --update`, HB39, go-v2.80,
which no release vendored), and a statement review is asked whether what the run's claim implies about the problem
follows, its negation for a disproof (go-v2.81). The server is deployed before a client that vendors it is released. Before it was
`4d4ba7509bf34f90816d1b7dedd39ed368bd81d8`, tree
`debad62dcebaa81f66a6530564b614c4c246157a`, which serves go-v2.79 (`vendor/contracts-source-go-v2.79.json`): a signed-in
request names the client's own revision and is served under it, so an updated client keeps its sign-in. Before it was
`f6c89db6d56c53f3a01f827600855e00d5277e03`, tree `526db640cccedc5f18a7ef4e0c0b58a3df0f9cd9`, which serves go-v2.78
(`vendor/contracts-source-go-v2.78.json`): a `go` in an owner-only numbered slot (`go --slot`), and a re-review
approved by its counting label. Before it was `553ead55850e1f1fd5fbbeec08a222a79715c107`, tree
`39070f1163f4652c5c36e4f1b59cef90fd208c90`, which serves go-v2.77 (`vendor/contracts-source-go-v2.77.json`): a verify
step whose call ended at the provider's output cap may be done once more one effort lower, and the receipt that did
the step says so (`limitedBy`, HB33). A check served below go-v2.77 cannot record such a call, so nothing is done
again in one.
Before it was `ca1ad33db58d8fece4b16aad9c4d93ef91dccd43`, tree
`8f7e59d242c94d98a6a86de27d96de3f8bcd4cbc`, which serves go-v2.76 (`vendor/contracts-source-go-v2.76.json`): a novelty check's start may freeze the public record of each paper it read
(`lookupInput.papers`, HB32), and a run page's earlier proof refuses publication (`page_prior_found`). Before it was
`3c9fefc5638369f9ba84843194f86809495bbf71`, tree `af91fe06d6abeaaa296a8038ebd956bf15dda509`, which serves go-v2.75
(`vendor/contracts-source-go-v2.75.json`): a participant may run a novelty check of another participant's public result, found
by run number or result ID (`findNoveltyTarget`) or listed by problem (`listNoveltyTargets`), credited to the checker
(HB31). Before it was `f2cc6e63bb861ca86a619ecc28e8f5d6f9d01f57`, tree `91963492442692a828cd42d4a39cadd7ef27c68d`:
`26dbe5b1b2422a9154c6f0f281fbbc3199c6a75a`, which serves go-v2.74 (`vendor/contracts-source-go-v2.74.json`), plus a
change to the run page. There a verify lane may name the model its declined step goes on with (`refusalFallback`), and the check's receipts, checkpoint
and finish say which call was declined (`refusedBy`, and privately `refusalDetails`). The server is deployed, and its
policy published, before a client that vendors it is released. Before it was
`3a3f69fe32de89b304bb72811661c6595bd6741d`, tree
`3a6a7611348fa51fbe168d142d32a83ba78e209c`, which serves go-v2.73 (`vendor/contracts-source-go-v2.73.json`): an upload chunk
may travel compressed (`x-coldharvest-encoding: gzip`), its digest staying that of the chunk itself. The hosted gateway
answers 403 to a body whose text looks like an attack, which a solve's own command log can (CH-226489), so the client
compresses every chunk, unless its compressed body would pass the 4 MiB a request may carry. A server before go-v2.73 refuses such a chunk (its digest does not match), so the
server is deployed before a client that sends them is released, and is not rolled back past it. Before it was
`61c78875f6a7a52297ac96b8854424b0b15a0ca7`, tree
`e9d526bf7c72a8bb35677ce119f6aad23a9e20f8`, which serves go-v2.72 (`vendor/contracts-source-go-v2.72.json`): go-v2.71's
solve-only route as one lane of a two-lane `go` or `run` beside another provider (Opus 5.6 beside Codex), whose refusal
ends only that lane; and go-v2.72's `stronger` label for a full statement both model checks call stronger, whose catalog
claim follows and whose only checklist issue is the hypotheses it leaves out (the client takes the label from the
contract's rule). The service records that label only from a session signed in since go-v2.72, so `verify` and
`publish` under an older sign-in ask for `login` first, before anything is spent. Before it was `2231546aaab528ab8f447def1b7ae3bc83e9da0a`, tree `af94bb4ebb5a94486c55b68f90107695f92851b6`,
serving go-v2.70 (its receipt is `vendor/contracts-source-go-v2.70.json`): go-v2.69's solve-only route (Opus 5.6 for
the solve of a start whose only route is a Claude subscription), the refusal on a failure record with the provider's
request IDs and explanation only in its body, and the fallback `startRun` that continues a refused run on the ordinary
route; and go-v2.70's judge rule, which compares in the claim's direction. Before that was the hosted server, `0d047a63e49f39981b89e6c35a66b8e3aa91ef75`, tree
`f6cb319e2a990e6c9ac706e101de2861dd4b0116` (go-v2.68: the seed's list of recorded known results and a standing admin
correction; its contracts are unchanged). Before that was the hosted server then, `fa7109982241bfbdd84b54d1b68d0043a50d0551`,
tree `66f3e531690eab45b4b2404fe6a847fa2732b7b9` (policy v34 and website changes; contracts unchanged). The immutable
go-v2.68 artifact came from the pin before those, the deploy target
`ee24186da413fd23287b1eddd3d5bbc81fe66f98`, tree `2611ffe92c8664d09ddced03145aeeaf3335001f` (go-v2.68: the server
marks the inherited findings and results of runs that had human input `assisted: true`, and the client's header above
inherited research says it is leads, not facts, and what the mark means; an older plan keeps the earlier header; it
still accepts go-v2.65 sessions; its receipt is `vendor/contracts-source-go-v2.68.json`). The pin before that was the deploy target
`fdf6b519425cae5f8785fa06880ac21e49603f5b`, tree `08fad6c00832608fdfe939124d72d0e8e8bb89cb` (go-v2.67: the verify
hint, the blind check's stop cause and the helper A/B test's lesson report), with the go-v2.67 artifact from
`d33845f32b8e5484b8d0baca2844fef3ced79b25`. Before that the pin was `106b64872eed1b0e7502727f35f7bcc3e735a156`, tree
`72831daecdbdd0298607a3710463b75ea1661bc6` (go-v2.65, owner-only numbered run slots), with the go-v2.65 artifact from
`62d64795d2222d13cb71b5cfa5d160365b1adf11`. Release 0.1.23 used the interim server `2e9d94c86d218ba4076c5025c5660df2020fe8a4`,
tree `33447c713d8edf74221ce4068a566e44e4d5b0d0`, with the same go-v2.64 artifact as its predecessor. The previous pins were
`c9b9b1e73f81f3a46c664ce25f712c95855678be` (go-v2.64: a screen or a solve preparation may report a known result that
settles the target, run 50), `113fc248ffbfdfecd61c15e0d53a35e980847d3b` (go-v2.63: a command
may use only some of the saved providers, #192), `6eb33a1533a56be69660f39751d11804203b8f5e` (go-v2.62: `logout` ends its own session on the server,
#192), `e2d035331245d3e192e85687d5b011b03cd47fb0` (go-v2.61: new attempts and guests say whether they were started
from a terminal, and an operator switch can refuse the others, #192),
`56ee708adcd53f3dec9426b8f68aed10ac49f460` (go-v2.60: a solve authorized to compute reports that it ran without
computation where the sandbox cannot start, #192), `36645eb303a337fbd442e8faca8455c1ff993d10`
(go-v2.59: shared run history, prior human suggestions), `0ca0e92a62cb2bb3f6f8dc4459dda47ca34e5678` (go-v2.58: `go --subfield`, #189),
`b1c9e3e0238fd6c929e35b845291c32ed5561994` (go-v2.57; the post-solve novelty check stages GPT-6.1 Terra, so
`live-gate serve --novelty` checks Terra), `41378bb88805daaf6e199db8954901ad0ad2842c` (go-v2.57:
Lean is the gate; fidelity labels), `abb8fabcc52acb3435e77024bc0c82ec8cb8c728` (go-v2.56: whether Lean can state a novelty attempt's problem), `dd46a415f87655a477ab132de62e8dc07d963ba4` (go-v2.55: maintenance windows and preferred-model access), `b6026524077f9238a2f4ddf1ff016cac3bfe6572` (go-v2.53: stage time estimates), `c10fe00a4bfa1bb335152f496eb4f86c5a403431` (go-v2.52: a stronger Lean statement passes when the catalog problem's
claim follows), `ff70e5f4633dc7267e5a33ea367bf87a2626ca82` (the MVP gate's server: go-v2.51; its
migration 0049 registers the catalog's thirty disciplines, which the coupled fixtures reuse),
`024705c0803f484b1b37e1d0534974ac87a2aa21` (go-v2.50 `run` on any numbered catalog problem), `339c908e6c9a84883abd01344553be39ca2b7c6c` (go-v2.48 subfield helpers), `ddb4c4075375e04281097cdd9fb776fca806f710` (go-v2.44: usage as a share of a plan week), `ec41c422e82c2ee0b5aa0307fbb213be5cc70c73` (go-v2.43: fidelity reviews and back-translation), `02c85ca3c0e2f4c05667b779652308525d6eb9dd` (go-v2.40: Lean by others), `8c960c5893e297d5756af0cfe69928f976c9df1b` (go-v2.39: open `run` and the run preview), `81daee9e11f2571d6ff3986cfebed5e7b54a0cc9` (go-v2.37: target warnings, admin-only run/target, usage and interrupt
pauses, time-limit extensions, carried solve files, publication eligibility, admin re-critique, recommended-client
header), `b94f074584ec4170eb717e84b83d378ff4d52437` (go-v2.35), `e505de5860a3c41785c3c6bf93d92e0fb457a6c5` (go-v2.29: novelty headline, solve headline),
`b966230db789efb5deba3ac600fd937dce1f555a` (go-v2.28: ranked scout, scout effort, verification spend minimum), `bc871cd8873a7e13df702e707887fddb473fefce` (go-v2.25: request budgets, guest Terms acceptance, scout
latency), `a66ae7b27d31ecedba2bed24d62e1a26cbff955f` (client #157: inventory-only GO, discipline registry;
client-go J: a standalone development login claims the install's guest) and `577a28be001a50bb425477e3d0e9f9935d925d16`. The launch fixture
holds a synthetic Mathematics seed inventory (`inventory` option of `withLaunchCoupled`, four parts by default).
Earlier pins: `f2f633108b179a40a6ae1d1586513548e5d024d6` (#79 B4; migration 0012 widens solve scratch to 8 GiB) supports forecast-free verification, dedicated publication routes and migration
0011 alongside verification evidence. `test/helpers/coupled-server.mts` enforces exact clean HEAD and tree. The retained go-v1 suite
requires server `2629800b3cddc08ad2a69d2b59092429c2113296`, tree
`e91d587de651c89840192104ffd83e61f1cee608`.

Use the [server launch operator handoff](https://github.com/cozuya/coldharvest/blob/f2f633108b179a40a6ae1d1586513548e5d024d6/docs/launch-operator-handoff.md) for current database names, fresh migrations, R7c event-driven checks and the exact owner B11/B12 commands. New launch research is public by default; local evidence/configuration permissions and credentials remain private. Legacy databases are read-only archives. Unfinished imported invocations close as abandoned; the special invocation-10 rule is retired. Historical snapshot-to-continuation-file mapping and the other agreed deferrals live in [server #60](https://github.com/cozuya/coldharvest/issues/60).

B10 uses full maintained suites with six unit/coupled workers and serial packed integration, plus `pnpm test:scale` once. Run the two coupled suites separately with their respective `COLDHARVEST_TEST_SERVER_ROOT` values (`pnpm test:coupled --suite launch --workers 6` / `--suite go-v1 --workers 6`). `pnpm test:coupled:harness` uses the go-v1 pin. Full database-backed suites and build/pack suites run sequentially; each coupled suite may use six workers. The real installed client, Fastify and isolated Mongo remain the paired gate. These are validation commands; exact-revision formal qualification is owner-run, and its receipt must name the actual final client/server commits and trees. B10 PR receipts separately record accumulated review, qualification and merge-target identities. A draft or focused test pass is not a qualification receipt.

Keep raw live artifacts outside the checkout. The [B09 issue receipts](https://github.com/cozuya/coldharvest/issues/50) identify each part's frozen client/server revisions, package digest, harness versions, outcome and measured spend. Do not infer long-haul success from a short synthetic rehearsal. Both canaries and remaining evaluations share one B09 $10 ledger across profile restarts. Owner database cutover requires explicit post-merge B11 authority; B12 API-key/live acceptance remains owner-run.


The source gate checks its durable session ledger and refuses to invoke an external packaged checker while both native routes lack an enforceable bound. This also protects a session when the supplied executable predates #47. Other live parts require a bounded execution before preparing, adopting or dispatching work. Recovery can still read a returned receipt.

### Publication and Lean model routing (#75)

On a newly staged policy, the publication lane uses GPT-6.1 Terra or Claude Sonnet 5.5
at medium effort. With both subscriptions enabled, verify, novelty and publish offer a provider for this command.
The participant’s default is preselected. Pass `--formalizer anthropic` or `--formalizer openai` to select a subscription directly.
A saved verification keeps its original routes. A measured operational failure in statement drafting or review can retry once.
A provider safety stop retains the check and its receipt. A stop that comes after `submit` accepted the step's answer
takes nothing from it, on either provider: Codex's next request, which only ends the turn, can be flagged although the
answer was not. The answer stands under the usual identity, route and schema checks (a proof's files still have to pass
Lean), so nothing falls back, nothing is retried and the record states no stop; the reason stays in the 0600 receipt
(`stoppedAfterAnswer`). A statement draft that only repeats the one its display repair refused is not an answer yet. The
flagged request reports no usage, so the step's spend is a minimum, which never pauses a check on subscriptions. With an
API key on another route, a gap pauses the check before its next proof attempt, unless the saved usage ledger shows that
this last request is the only one without usage (Codex only: Claude Code's ledger cannot show it). After a failed proof phase, interactive verification offers to reuse the approved statement or draft a new one.
#193 (go-v2.74): a lane may name the model its step falls back to (`refusalFallback`: Opus 5.6's is Fable 5.2). When the
lane's own model declines a step, only that step is done again, from the same input, on the same lane with that model;
the finished steps are kept, and a line says so ("Opus 5.6 declined the statement review (cryptography-related math) ·
continuing on Fable 5.2"). A declined proof round goes on as the next round. A refusal is not a failed step: it uses up no
retry, and a continued check keeps the fallback it already made (`<phase>-fallback/` beside the declined call). Both
models declining ends the step as any safety stop does. The declined call's receipt goes on the receipt of the call that
did its step (`refusedBy`) and into the check's total and cap; usage it never reported counts as 0 and makes the total a
minimum, without a pause. On an API key such a step does not go on until the amount is
known. The provider's request IDs and explanation stay in the 0600 receipt and go to the service with the finish alone
(`refusalDetails`: this check's own calls only, not those of an approval it reuses), never into the public record. The
declined call's phase file is published with the check's when this machine has it; a missing one is no error. A re-review
that keeps an earlier proof keeps its receipts as recorded and carries their declined calls' files too. A policy whose
lanes name no fallback behaves as before. `src/launch/verification-fallback.ts` holds all of it that touches the wire.

HB33 (go-v2.77): a step whose call ended at the provider's own output cap (Claude Code's `max_output_tokens` after its
resumes, Codex's incomplete response for the same reason) with no accepted answer is done once more, from the same input,
on the same provider and model at the next lower effort. A line says so ("Opus 5.6 hit its output limit on the statement
review at max effort · trying once more at xhigh"). It is one move per step, beside the step's one refusal fallback and its
one retry, in either order; a second cap ends the step as an output limit always has. Nothing else that is called
`output_limit` is done again: a full context, a session or client limit, or an answer `submit` accepted before the cap,
which stands. The next step starts at its lane's effort again. The retry runs in
`<phase>-lower-effort/` beside the capped call, whose receipt goes on the receipt of the call that did the step
(`limitedBy`) and into the total and the cap, and whose phase file is published with the check's. The retry starts only once the capped
session's process is confirmed stopped, and only when the cap has room for the larger of the capped call and what the
step's own admission kept free (the check's largest call so far, at least the usual reserve), or, when every route is a
subscription, while the known spend is below what was agreed to at the start; without room a line says that and the step ends. An API key's step also waits for a known amount. A retry that was never sent is no call of the
check: the capped one stays the step's own, at the effort it really ran at.
A capped proof round's files go to Lean first; only when they are missing, unusable or do not pass is the round done again,
as the next round, one effort lower and from the same starting files. The policy's own efforts never change.

With `--yes`, verification reuses a matching approval and spends its cap on the new proof. The drafting cap is $15 API-equivalent. Existing cap-only policies keep
the original frontier drafting lane until the owner activates a new revision.
An already paid draft keeps the model and evidence it was bound to. The recorded
outreach remains available offline with `ch publish draft <attempt-id>`. A compact attempt prefix must uniquely match the local index, durable publication receipts and recovery journal identities; an ambiguous or incomplete inventory requires the full ID. Publication verifies the saved approval's immutable scope and its predecessor-keyed renewal history against the selected check's recorded context and lanes. A reused approval is bound to the original review and approved source inventory; later proof work retains its own published context, including later findings, and only its own new spend. When a passing check's saved approval, start record, scope, renewal receipts, earlier published receipts or prior approvals are missing, its lineage cannot be established. Publication keeps all saved evidence and directs you to `ch verify <attempt>`, which offers an explicit recheck of that exact result. A symlinked ancestor of the state directory is resolved once, as verification does. For open problems, `ch publish` uses the selected target version’s recorded poser attribution.
If none is recorded, the participant can type a public name or skip and use the existing source byline.
The README and citation credit the poser separately from the collection editors.
For numbered collections the README can include a short mathematical subject after the entry number.
It appears only when the full README passes scope review. A production build links the selected result
to its ColdHarvest run when the service confirms the attempt, result and owner. The checked statement
and exact type remain available even when the introduction is withheld.
Use `ch publish --all` to select an earlier publication again. Deleting the GitHub repository leaves
its receipt intact. To include new literature, run `ch novelty` first, then publish from the same attempt.
The outreach draft uses credited poser names without inferring their addresses from bylines.
For an unverified address the local handoff points to the paper or entry. The Kourovka editor
contact note is separate from the email. An approved draft may quote the opening answer and,
for related partial work, the comparison from the README. Scope review checks each quote
on its own. A rejected or unavailable review leaves those quotes out. The selected result's
confirmed run link can appear in the email either way.

The prior-art review leads with the comparison and explains what the original search headline
covers. The README and prior-art review share one reference list. The package manifest covers
`evidence/novelty.txt`, which preserves the recorded headline, verbatim coverage notes,
selected comparison, lookup limits and alternate links. Publication checks the original manuscript before rendering
the client-owned search record.

The prompt rejects control characters and bidirectional formatting marks. A typed name is saved in the local publication record, tied to that target version.
If no recipient can be identified, the private push and receipt still complete. The client reports that it did
not write an email, including when the participant opens the saved publication offline.
In a terminal (#92 B6), the attempt list counts earlier repositories, and one card before any question
lists what publishing does (short bullets), the earlier repository URLs, any original paper whose byline
could not be read, and the allowance. The question names the provider and model. Preparing, writing and
checking are timed steps. A known authoring failure ends on a stop card: what happened, what was spent,
what was kept (no repository is created before the documents are written and checked) and what to do.

After you consent to drafting, and before the proof is prepared (#143), publish runs the same small
task as `ch check --publish` on the selected author route: provider, model, effort and access mode.
A README review of a saved draft gets the same check after you consent to it. Both consent questions
say that the check's spend is shown and is not part of the publication allowance. A passing check whose
native session did not confirm it stopped admits no further paid work. The check runs only after
any earlier unconfirmed native session has been acknowledged. Publish keeps its own pass per route for
an hour. It records the pass only when the check's session confirmed it stopped. When the check fails, publish ends on
its stop card with the provider's reason and the check's spend. Nothing is drafted or reviewed. The
check's own captures are kept under the account's `publication/author-route-checks/`. A check session
there that has no receipt needs the same stop acknowledgement as an author session.

When the provider refuses an author, README-review or route-check session for credit, credentials,
model access or a rate limit, publish reports the refusal and the provider's own text. That text is
sanitized and at most 300 characters, read from the verified Claude Code or Codex capture. It never
reports such a refusal as a usage-measurement failure. Spend counts as zero only when a verified Claude Code
stream proves it. The stream must end with the session's own well-formed final `result` frame. That
frame must report zero cost and explicit zero token counters. The stream must show no model response,
retry or per-model cost. The ledger must hold no unaccounted attempt and a zero aggregate. Otherwise,
including every Codex refusal, the spend stays unmeasured. A refused review with proven zero spend does
not block a later review, including one an earlier client saved as unmeasured. A Claude Code session
whose verified capture ends with its own final `result` frame has ended. It needs no "did not confirm it
stopped" acknowledgement, even when the local process group was not confirmed stopped.

On the paired go-v2.8 package, each subscription canary returned structured
publication documents in a single session at medium effort. The Terra check
measured $0.004787 API-equivalent and the Sonnet check measured $0.010766.
These were short schema checks; a full CH-40 drafting run under either model
has yet to be measured.

Verification retains its existing frontier drafting, proof and independent review
lanes. The CH-40 frontier pass took 2h 51m 45s and $37.12 against a $150 cap,
with one repair before the warning-free build, declaration audit and kernel replay.
Both native adapters ran statement drafting and proof at high effort on the same supplied
small proof, with a $50 cap and a fresh reviewer from the other provider. The provider
replies and usage were emulated. The pinned compiler, declaration audit and kernel replay
ran locally. Sol took 49 seconds and Opus 48 seconds from command start through saved
evidence. Both passed in one proof round. Live time to proof, repair counts and settled
usage for Sol and Opus on CH-40 are still unmeasured.

### Publication draft recovery and replay

Before accepting a publication draft, the native submit tool checks the README format, copyright,
first citation author and Markdown for signs of lost LaTeX backslashes. A rejection tells the author
which rule failed and lets it resubmit inside the same session and allowance. The client keeps the
first accepted submission intact and repeats those checks after the session. The small publication
route check uses synthetic placeholders and checks only the output shape.

The first Linux publication of a Mac-verified proof still runs the full Lean check. When its export
matches the validated Mac receipt, the client retains a small private certificate under
`linux-certifications/` in the account's publication directory. A retry checks the original
receipt and the installed Linux pins, rebuilds the exact sources on Linux and compares the complete
certificate byte for byte. Reuse requires the same attempt, verification, approved statement, client
version, audit driver, installed runtime and dependency inventory, and compiled tree, plus a fresh
matching proof export. A miss runs the full check. The final package still gets its own clean build.
This certificate grants no approval for a draft, review, account or repository.

After a local document or replay failure, rerunning `ch publish` can offer a saved draft from this machine.
The client always validates the checked-record fallback and scans the companion documents. It quotes the exact native scope-review input and route reserve before offering a saved draft or asking for a new review. Only an eligible review needs the review-only rendering and original README privacy checks. They run before any review consent prompt. Private material always stops publication. For a fresh draft, a README that cannot be rendered or whose links do not resolve only withholds the optional review and uses the checked-record fallback; nothing is sent. A saved draft that fails them stops. The saved-draft picker reports unsettled or over-allowance earlier review receipts separately from manuscript preparation failures. The review compares the rendered prose against the approved verification after resolving internal links. The complete Lean source stays in the local package. The review uses the selected native route and the remaining known publication allowance. A review that passes can admit surrounding mathematical prose. The public title identifies the target, and the status links to the exact reviewed conclusion and its premises; a model proposal is not an independent attestation. If a settled review rejects the draft, the README uses the target identity and client-owned text from the checked record. Fresh drafting without enough remaining allowance uses the same checked-record fallback. A review requires a successful native session end and a verdict accepted through submit. Publication stops before creating a repository if the session end or verdict cannot be confirmed, the capture is missing, or review usage is unsettled. The one-line verification label always links to the full approved conclusion. Historical checks without approved prose display the exact approved type. The client quotes the restatement signature Lean recorded in the passing verification evidence when its printed name and type match the checked declaration. Signature printing runs in a separate bounded process after the mandatory declaration audit and kernel replay; failure, timeout or resource exhaustion leaves the passing proof intact. The printer reads pinned parser token data without loading project parser extensions. Names matching scoped tokens, including core tokens such as `end_local_scope`, are quoted. Older checks and signatures Lean cannot reproduce quote the complete checked Verification.lean file. The trust and reproduction sections appear above the quotation. The selected verification supplies the formal hypotheses and exclusions, and the selected novelty verdict supplies the discovery summary. The archived independent review can supply separate theorem and proposition links from the exact reviewed informal proof: its archived bytes and solve-snapshot membership must match, including when the approval came from an earlier execution. Unlinked or unavailable locators are omitted. These references are not additional Lean premises or independently verified source theorems. Provenance retains the recorded source locator as a link even when the README uses a human-readable label. Collision checks discard model sections that use reserved headings, including headings with footnote references. The scope decision is recorded in provenance. The client validates the manuscript before offering it for reuse. The assembled README resolves links to its headings, Unicode footnotes and the client’s verification anchor; companion documents resolve normalized README paths against that same final file. A missing destination leaves the visible label as inert text, including URL-like labels. Adjacent text never forms or retargets an automatic link; a label edge that would join one is emphasized, and otherwise the document is refused. A plain-view (`?plain=1`) line fragment refers to the author's draft, not the assembled README, and is treated as missing. Explicitly linked lettered or Roman locators that end their label (Theorem A, Smith, Proposition IV) and `.markdown` witnesses are recognized. The README lists each linked locator once; provenance keeps the per-file list. GitHub About is a separately bounded, single-line field: a complete checked conclusion carries all separately recorded conditions with their roles, otherwise it identifies the target and refers readers to the checked statement. The author receives the checked excerpt, a bound Lean signature whose name and type were checked, or the approved type. A short unambiguous source declaration can survive a large simple file context; the author-only excerpt explicitly identifies the omitted preceding context and starts at the declaration's first token, even after a comment closer on the same line. The complete Verification.lean file is included in the package. All rendered links are checked in the assembled package. A README paragraph can introduce prose with “On statement correspondence:”. The trust field labels are reserved for the client. For recorded arXiv HTML papers, document anchors can point to a section, theorem or bibliography entry within the same paper and version. The paper URL and query must still match. For other resources, use the recorded URL or a supported line, numbered section or page anchor.
The private execution directory binds the attempt, both selected check IDs and the authenticated GitHub account ID, login,
display name and commit email. The client checks the terminal adapter receipt against the current system and
user prompts, checked-file inventory, route, grammar and request limits. Generated request IDs and the transport
date can differ. Copyright year and every date in the supplied evidence are part of the drafting input.

The adapter envelope must also reproduce with the current encoder, original execution metadata and original admitted token limit within the current route policy. Only fresh dispatch consults current prices.
The settlement also binds a digest of the private exclusions used for this draft. If those exclusions change, reuse requires a private receipt that the same package inventory and rendered title passed the original scan. The name prompt can show the model’s suggestion only if that name and its destination passed the original and current scans. Otherwise the participant can enter a new name. Every reuse runs the current privacy checks. A draft that stopped before clearing the original scan can be retried with the same exclusions.
When fresh access is unavailable, the client checks a local preparation, returned documents, attribution, route, settlement and privacy eligibility for the selected checks and account before it retrieves papers or stages the proof. This local check compares the current client instructions, grammar and launch policy against the evidence-free request template bound at dispatch. For fresh subscription work, the native adapter checks the local CLI, subscription login and required controls before these steps. This preparation starts no model session.
Recovery reads the private settlement written after dispatch. It binds the measured price and the originally admitted ceiling to the execution ID, provider
input digest, terminal outcome and native submit-tool definition. The first accepted native author submission fixes the documents. The client waits for terminal usage within the session deadline. A subsequent timeout or typed native turn, output or context limit can leave usable validated documents. The client checks the receipt binding, validates the documents and compares measured spend with both the original admission and the current publication cap. If the native session ended before it reported final usage, an accepted submission can be delivered with unknown spend. That run admits no further paid authoring. Starting a README scope review with unmeasured drafting requires separate consent. Its allowance deducts all observed drafting estimates. A recorded overrun still stops publication. Toolchain setup follows the choice of a saved draft or consent to fresh authoring, before dispatch.
Recovery requires the preparation, terminal output and matching settlement to survive. A legacy receipt without an
account/check binding, an unreadable draft or spend above the cap cannot authorize reuse. Unknown spend requires a validated native submission. The historical execution files stay in private storage. A fresh paid dispatch requires fresh consent.
Choosing a saved draft retains its original cost or unknown-spend status and repeats the document, inventory, privacy, replay
and pre-create selection checks. The client offers compatible drafts newest first. A saved draft carries a passing review only for the same draft and approved record. Any new review of a saved draft requires confirmation and uses the remaining allowance after earlier charges. The client uses the same native capture and usage receipt for drafting and scope review. The draft retains the intent to dispatch each review after native preparation and before the provider is called. Reuse verifies all recorded native capture files against the terminal receipt. Older privacy scans that predate the reviewed README cannot clear a changed package. Recovery may reconstruct the exact older record-owned author input when a long checked type was omitted and the source excerpt was unavailable; no new dispatch uses the historical representation. The checked inventory and all other approved evidence remain exact. A passing historical review is eligible only for the same exact rendered candidate and approval. If a legacy record lacks an export digest, the exact historical request may be reconstructed provisionally, but proof certification must establish that digest before the verdict is reused. Every later paid session requires acknowledgement if a prior author or nested review session has no confirmed teardown. Decline one draft to try another after a replay failure. Declining all saved drafts reaches the fresh authoring choice.

The client writes both reader entry points, `verify.sh` and `scripts/audit.py`. Both forward to the same checked local replay. When a full local check is needed, the client rebuilds the staged package inside its existing sandbox and compares the compiled library digest.

The installed publication test accepts a dedicated private 2 GiB fixture mount via `COLDHARVEST_TEST_PUBLICATION_BUILD_TMPFS` when its systemd user service cannot mount one. The reader validates its ownership, mode, filesystem type and size.

The publication declaration audit (declaration types and transitive axioms, and the roots the proof export starts from) has a 30-minute limit: CH-55532's eight-module Mathlib proof took about 8–8.5 minutes on an idle PC and was stopped at the earlier 10-minute limit under other load. Verify's declaration audit keeps 10 minutes.

The packaged and independent builds use one Lean worker per process and have 30 minutes; the systemd service that holds the independent build's temporary mount allows 30 seconds more. Both replay paths run under a 1024-task ceiling (Lean starts about one thread per kernel check pending in a module: CH-55352's proof attempt 4 lost two modules to `failed to create thread` at the earlier 64), a memory limit of half the host
memory up to 12 GiB, and zero swap. Project Lake outputs have a separate 2 GiB filesystem quota. The publisher reserves 8 MiB of it for reader overhead. It audits and exports the compiled library retained from that same build. The private build uses Python 3 and a systemd user service for the temporary mount, or an existing dedicated private 2 GiB tmpfs supplied through `PUBLICATION_BUILD_TMPFS`. Dependency overlays and process temporary files use memory outside that filesystem and count toward the phase memory limit. The public verification receipt carries the frozen representation and
rendering markers when present. A replay failure stops before GitHub creation. Bounded compiler and script
output from a failed check is saved beside the private execution history. Only the short failure reason and
local log location appear in the terminal.

During `ch verify`, transient API failures retry the same request with exponential backoff for up to two minutes. Continuing a saved verification reuses completed local checks and retries pending evidence delivery. If a provider storage failure left a bound proof capture and unknown spend, continue the saved verification to check the captured Lean project locally. The check result stays with the paid round while its usage is reconciled. Further dispatch requires known spend.

### Reading the post-solve CLI output

A value printed to be copied (the login's terminal code, a CH number or attempt ID, a path, a URL, or a command to
run) never has punctuation touching its end, so a double-click or a drag to the line's end copies only the value.
The value ends its line with no period, or the sentence is reordered so the value is not its last word. The login
prints its code alone on the line `Terminal code: <code>`, with the instruction on the next line. Files the client
writes (results cards, `verify.md`, novelty reports) keep ordinary sentence punctuation.

The novelty summary leads with the stored verdict, highlights relevant paper evidence and exact or stronger Lean candidates, and names important access limits. Direct and provider-reported Lean matches refer to the original target, including when the selected solve covers only part of it. Paper citation relations refer to the result under investigation. A lead still needs an independent check of its statement, proof and relevance to the selected solve. For an inconclusive search, the summary highlights up to two distinct material gaps, prioritizing specific sources, and points to any others in the report. A provider can also explain an inconclusive result in its summary. The full report path printed by the command contains both provider narratives, every source, direct lookup, coverage gap and measured or unknown usage. The run index also retains the complete check and can be rebuilt with `ch sync`.

Gap counts treat a floating arXiv link (no version) as the work and an explicitly pinned revision as its own edition, whatever the target names: one reviewer's full read of the floating link does not clear another's paywalled v2, nor the reverse (#123). Matching target sources uses recorded identifiers only, so a publisher page or OpenAlex work that an exact lookup reports for an original DOI stays earlier-work evidence with its own access. Lookup selection reads recognized arXiv mirrors and routes (`export.arxiv.org`, ar5iv, PostScript, e-print) as the arXiv work, and access counts read arXiv's DOI on a publisher's `/doi/` page with its edition. Checks recorded before #105 keep their original source-matching keys. When excluding target sources makes a report exceed the 64 KiB contract limit, the client omits whole prose fields with a marker first. It drops background coverage rows, then Lean leads, then later material limits only when prose cannot make room. The first material limit, any Lean proof or partial proof lead that does not have an unclear match, every source and every finding binding always stay (#122). The public summary carries the client's verdict-change note and the omission notice when they fit together, otherwise whichever fits alone. The local adjustment record keeps any note left out and lists the omitted searches, limits and leads (up to about 4,000 characters), and the provider's capture keeps the complete report. Recovery keeps a note an earlier client already wrote for the same delivery.

Verification shows the selected attempt, its cap and the current stage. Timed stages show elapsed time on interactive terminals. The verification terminal and verify.md quote the source declaration and link its recorded type when available. If the full print exceeds the limit, the checker may put placeholders at instance arguments it re-synthesized exactly. Other arguments remain explicit. It re-elaborates the displayed text, retains the original expression table, and records the checked positions, printed placeholders and ordered pinned imports in the frozen approval. Proof replay reuses that import order for display even when the proof adds dependencies. Publication READMEs open with a reviewed mathematical title or the target identity, and link the verification status to the checked conclusion. The author uses the checked paper references for the introduction and writes the mathematical explanation and proof outline. The client quotes the complete checked Verification.lean file, links the approved type and its SHA-256, and supplies the trust facts, reproduction instructions, pins and license. The GitHub description uses the target identity and the recorded verification status and disclosures. After delivery, open the checked project directory for the Lean source and compiler logs. Its local `verification-result.json` contains the formal statement, review, trust and usage receipt. The private verification directory containing the printed statement checkpoint also retains `scope.json`. Its `context.claim.scope` records the selected claim’s coverage, description and assumptions. An interrupted run points to its saved verification instead. A new proof attempt can use the files from an earlier compiler warning. Unknown provider spend still requires reconciliation before more work.

Publication asks for drafting consent and the private repository name. Confirming the name authorizes creation after replay. The client disables Actions on the new repository before pushing and reports any failure to confirm the setting. The finishing screen includes the repository link and saved email draft. Review the files and grant the authors access before sending the email.

A confirmed guest attachment retains the original private journal and evidence directory
under its guest participant ID. The destination account records the confirmed local history
association. The run index rebinds only those confirmed rows and preserves local result paths;
`sync`, verification result refresh and publication can read the original retained files using
the recipient's ordinary account session. A closed guest workflow is never redispatched.
An earlier device approval without the attachment notice does not authorize a new claim.
If attachment fails permanently, an explicit interactive choice can sign in without attaching;
the guest credential and any replay key remain private and retained.
On confirmation the server has revoked every guest session, so the guest receipt is deleted
from the local store. Each guest provider key moves into the account's own key slot when that
slot is empty. When the account already has a key for that provider, the account's key is kept,
the guest's key is deleted, and login says which was kept. A deleted provider key stays valid at
its provider until revoked there. No guest receipt or key is retained anywhere afterward.
