# ColdHarvest client specification

Issue #4 — unattended local go, latest-only resume, and admin seed
is authoritative for the current local research slice. Its C01–C11 events cover offline login checks,
development receipts/settings, provider execution, automatic selection and a fresh prior-resolution screen, independent
initial solves and critiques, complete retention, capacity stops and argumentless latest-only recovery.
Issue #5 authorizes its sequential implementation
batches; a specification or accepted server contract is not evidence that the client works yet.

Issue #4 supersedes conflicting portions of the broader client issue #1:
no quota/balance preflight, random scouting provider, per-target/stage consent or `resume --path`.
`go` authorizes the bounded initial workflow. Fresh novelty passes before target reveal; solving starts
immediately. Additional search batches still require explicit Continue. Setup owns one-time disclosures.
Issue #1 still governs unchanged installation, packaging, Clack quality, privacy, independent contexts
and later features. Optional round 2, repository creation and Lean/verify are deferred. `run <problem>`
([server #41](https://github.com/cozuya/coldharvest/issues/41)) adds one attempt on a named catalog problem; `target` resolves the participant's own description into one exact
statement first and starts that attempt only after an explicit Yes on the proposal shown.

## Scope ownership

- Client #4: current behavior; client #5: implementation and acceptance.
- [Server #7](https://github.com/cozuya/coldharvest/issues/7): service state/API behavior; [server #16](https://github.com/cozuya/coldharvest/issues/16): companion implementation.
- [Accepted server contract handoff](https://github.com/cozuya/coldharvest/issues/24#issuecomment-6506030876): immutable `go-v1.4` package, fixtures, source commit and digest (server #24 S01; the earlier [go-v1.3 handoff](https://github.com/cozuya/coldharvest/issues/20#issuecomment-6475664198) remains historical). Consume this artifact rather than copying transport DTOs or importing a sibling checkout at runtime.
- Client #2: delivered installation/login-placeholder/pong foundation, retained until explicitly replaced by later batches.
- [Main project #2](https://github.com/cozuya/coldharvest/issues/2): broader product, website and publication; [main #3](https://github.com/cozuya/coldharvest/issues/3): future funded gateway; [server #6](https://github.com/cozuya/coldharvest/issues/6): future production website authentication.

The unpublished `LOCAL DEVELOPMENT` build remains fixed to `http://127.0.0.1:3030`. Issues #4/#5
extend the older handshake exception to an explicitly labelled development receipt and local research.
This is not public OAuth or an endpoint selector; production artifacts must exclude the development path.

Keep this file as the specification entry point, not a second API or behavior specification. Tests and receipts must
distinguish deterministic provider fixtures, actual packed-client/server/Mongo integration, and live
provider checks. `AGENTS.md` says when an agent may run live checks. No ordinary tests/CI may spend
subscriptions or API funds.

The owner's 2026-10-27 execution-limit change raises the default per-task retrieval ceiling to 100
and task deadline to 90 minutes (5,400,000 ms), including derived provider controls. It does not
change candidate-cycle allowances, provider dispatch permissions, unknown-state recovery, probe
or HTTP deadlines, heartbeat/lease intervals, cancellation cleanup or the pinned service contract.

The owner's 2026-10-28 first-publication task authorizes a separate `npm-preview/` package:
an offline `inspect <directory>` utility for extracted exports, released as `coldharvest@next`.
It shares no development-client runtime, service contracts, profiles or research workflows.
The root package remains private; its installation and execution behavior is unchanged.

Client #11 owns the client implementation
of role profiles and Codex 0.164.0 compatibility, paired with server #20. Its C00/C01 interface work
was implemented against the immutable go-v1.3 B01 contract; existing go-v1.2 inputs, archives and
public-preview separation remain intact. Contract parsing alone does not enable execution: the
native executors enforce role profiles and observed budgets; API executors enforce provider caps
and cumulative continuation budgets. Client #15 C02 replaced the advertised revision with go-v1.4 (below). Operator
activation, installed-client replacement and live research require separate authorization.

Client #15 delivered the go-v1.4 client
([server #23](https://github.com/cozuya/coldharvest/issues/23)) in batches C00–C10:
native harness versions are recorded rather than gated, with behaviour checks naming any missing
capability and observed version (C01). The immutable go-v1.4 contract is pinned and new starts and
takeovers advertise go-v1.4 (C02). Negotiation is exact: this client never starts or resumes work
under a go-v1.3 profiled plan, while those invocations stay readable and their evidence transferable.
The Codex and Claude Code adapters run a computation-enabled solve inside each CLI's own sandbox, in a
fresh scratch directory separate from private evidence, after non-inference sandbox readiness checks
(C03, C04). Their commands, outputs and produced files are captured, bounded by the pinned limits and
uploaded as the go-v1.4 computation log; critiques receive that evidence in contract order (C05).
#192: before a solve whose profile authorizes computation is prepared, the client runs that solve's own readiness
(harness, sign-in, configuration and the sandbox under the real permission profile) in a disposable directory, once
per provider and command. When the sandbox cannot start at all, as recognized by name (`codex sandbox` exits at startup with
bubblewrap reporting that the host refuses its user or network namespace, its uid map, for example under Ubuntu
24.04's AppArmor restriction, or its /proc mount; or Claude Code names its sandbox prerequisites missing), the solve
runs without computation: its request profile authorizes
none, it is an inline solve with no computation instructions, and its preparation records
`computationOff: sandbox_unavailable`, so a resume or retry keeps the choice. The pinned profile and the digest the
service binds are unchanged, and the delivered observation carries no computation record; on a go-v2.60 plan or later
it carries `computationOff: sandbox_unavailable`, which the service records for the run page. Any other startup failure (a
configuration error, a missing binary, an unnamed error) and a sandbox that starts but does not confine (network or
filesystem) still fail closed, and the sandbox is never bypassed. The command says so
when the solve starts, and the end card shows `Computation: none … (sandbox unavailable on this machine)`.

#192 W8: `go --yes` and `go --json` never prompt, in a terminal or not, since whoever answers there may not be the
person. What only the person decides stops the command (`needs_terms`, `needs_provider`, with `action: ask_human` in the
`--json` summary); `--yes` fills the rest of setup with stated defaults, and only `--accept-terms` accepts the terms.
#179: a started attempt's stop (an ended sign-in, a lost lease, work active elsewhere, saved receipts, a pause, a
refused reconnection) is `open` (or ended) in that summary, with its stages, its target and its lanes, never
`needs_setup`; where the service cannot be read (it is unreachable, or the sign-in ended) the target is the card this
machine holds and no lanes are listed. A failed scout or unreadable inventory names the `go` to type again with the
options it was given. A standalone archive's guest notice
names its own `login`, not npx or npm.
`login --no-wait` creates the sign-in, prints its link and code (with `--json`, one line `{action: 'ask_human', url,
userCode, expiresAt}`), keeps it pending and exits. Only a page the service names for typing the code, other than the
link (`verificationUri`), is also printed (`codeUrl`); a research sign-in names none; a plain `login` polls that same
code at once and then until its original expiry, as issued (a retained guest, or a pending guest enrollment it would
otherwise recover first, does not discard it; a poll whose request budget is refused is not sent again past that expiry),
and a handed-off code that expired is reported without starting another. A `login` that hands a sign-in off (`--no-wait`, `--json`) or
finishes one asks nothing either: its contribution consent and setup are left for `go`. `logout` first ends the session
on the server when the service supports it (go-v2.62 `sessionRevoke`), best effort: when it cannot, the local sign-out
still completes and says the server session could not be ended.

**Automatic checks after a solve.** Setup saves two choices on this computer for signed-in users. Novelty defaults to
yes (usually a few minutes and light usage). Lean defaults to no (an hour or more, high memory use and much more
usage). Setup shows the saved choices next time. Before spending, interactive `go` and `run` ask signed-in users once
for each missing choice. An unanswered choice stays off without a terminal, with `--yes` or with `go --json`. For one run, `--novelty` or `--no-novelty` and
`--verify` or `--no-verify` replace the corresponding question and setting. Opposite flags conflict. The local journal
keeps the effective choices and named providers for resume. Another GO after a known result keeps them too.

A completed run qualifies when the signed-in owner gets “Solved as stated” or “Refuted as stated” with support from
the critique. An unreadable target card starts no checks. Deliver the result, print its card and free its slot first.
Skip any check already on that result. Run novelty before Lean. An earlier answer skips Lean
unless the user gave `--verify`. Related work or an incomplete search lets Lean proceed. Use the ordinary check commands
for that exact attempt without start prompts, with the usual API key stop. An automatic Lean check waits for this
computer's other Lean check. Finish the other paused runs before waiting. A stopped check prints its manual command
and leaves the solve and its exit code alone.

0.1.34: nothing updates by itself. `ch update` says what it will do, then updates an npm install with npm, or replaces a
downloaded archive after checking its SHA-256 and starting it once; the old archive stays, and an npm version that does not
start is replaced by the old one again. It changes nothing while another command is working on this computer, and no command
starts while it runs. When an earlier reply named a newer release, the next command in an
interactive terminal asks "Update now?" once a local day; never with `--yes` or `--json`, without a terminal, or while
other work is open here. No outside site is asked for the newest version when a run starts.

0.1.34: `go` and `run` ask once themselves whether the Claude plan has a preferred model when this machine has no answer
saved, as `setup` does, and keep it. A Codex step on a subscription whose included usage is spent never goes on into paid
credits without a yes: the step is held, or stopped if it had started, as a usage-limit pause. In a terminal the command
then asks once; a yes holds for that command, account and run only. The step is also held when Codex cannot say what is
left of the plan. With `--yes`, or no terminal, it pauses. The pause says that the held
step's unfinished work is lost and that `ch resume` continues. `ch run` of a problem the catalog says is claimed warns, with
the evidence link when there is one, and asks as its other warnings do; it is never refused. A solved run's end card shows its answer first,
never a failed approach.

go-v2.63 (#192): `--provider` (on `go`, `run` and `verify`) naming only some of the providers this machine is set up to
use runs that command with just those: its routes, readiness (an API-key route of a provider not named needs no key
here), helper refresh and verification lanes (a check whose default provider is not named names its formalizer among
them). It says so on a line and in `go --json`'s summary (`providerSubset: {used, savedNotUsed}`), and never changes the
saved choice; `go`'s run of another candidate keeps them, and `resume` keeps the routes the invocation started with. A
provider named that is not set up stops with `needs_provider`, whose providers say which have a harness installed here
(`installedHere`, a local version check). The service takes a start's subset by the client's revision, and a check's by
the revision it serves the check under: a `verify` served below go-v2.63 stops and asks for a new sign-in. Setup finished
inline for such a command checks harnesses, asks for keys and checks model access only for the providers named; a named
one this machine cannot run stops it before anything is saved. Every command printed to be typed again keeps the
`--provider` options, and `resume` of an attempt that ran on some of the providers names them in its next `run`. A new
`verify` (not one reusing or re-reviewing an approved statement) stops before anything starts or is spent when a
provider it would use has no harness installed here, and names the providers installed. #192 W8c: a saved check that needs a route this
command does not use (one `--provider` left out, or one not set up here) is never offered to continue: before anything
is asked it says which providers the saved check uses and why it cannot go on (only a provider not set up here is sent
to setup), and offers to set it aside and start a new check with the providers this command uses, a saved check of the
same supplied proof included. With `--yes` or without a terminal it stops with how to continue it or set it aside. Each
route it needs is named by its own cause (left out by `--provider`, set up but not usable here, or not set up). #179:
without a terminal and without `--yes`, the one attempt a selector names is taken without the attempt picker: a saved
check of it says what it needs as with `--yes`, and nothing new starts (the command to type again names the attempt).
The `Preparing the check…` step audits the installed Lean toolchain only for a check its harnesses let go on.

A client updated on a machine that is already signed in needs no new sign-in (go-v2.79): it names its own contract
revision on every signed-in request, a service that serves that revision to clients serves the request under it, and
the client goes by the revision each reply names. The sign-in itself is not changed, and an older client beside it
keeps working as before. With a service from before go-v2.79, or one that does not serve this client's revision, the
sign-in's own stays in force, and what this document says an older sign-in cannot do holds.

go-v2.64 (run 50): a screen may report a known result, a result a full-text source proves that settles the target
although it states it differently, as one `known_result` material lead with its reformulation (the known statement,
where in the source, whether it is equivalent or implies the target, one to six checkable translation steps and up to
three bridging facts). A solve preparation may report one too, as `knownResult`, and may then return a null prompt,
which is never uploaded; a preparation whose run goes on (`knownResultCheck.endsRun` not true, or no check) is told it
still owes its prompt (`requirePreparedPrompt`). The service confirms a screen's known result with an independent
screen on the plan's pinned `knownResultConfirmation` profile, dispatched like any screen, and a route check covers
that profile's route too. When a GO's preparation reports one, the run closes without a solve (`known_result`) and its
end card says `CH-N is already settled: <source title, else its address>, <locator>. Nothing was solved; run `ch go`
again for another pick.`, naming the GO with its own options (or its one-off selection) as any other end line does.
0.1.25: the same `go` command then starts a new GO on its own, with the same options and a new scout (the settled target
is no longer offered), at most twice per command. Such a card ends `Nothing was solved.` and is followed by one line,
`CH-N is already settled (known result). Looking for another problem…`; only a GO the command does not follow (its third,
one interrupted, one whose results folder could not be written, or one given a results path, which the settled run's folder now holds) names the `go` to type. A GO it starts on its own is never started as another account: if one signed in on this machine meanwhile, the command stops and says so.
`--choose` shows the picker for each GO. A `go`'s Usage and Time rows cover the whole command: every GO it started and
the run it handed off to. `go --json` reports the last GO, with `restarts` and `skipped` (`{number, reason}` for each
earlier GO, `reason` being `known_result`).

From go-v2.82 a Claude subscription with confirmed Opus 5.6 access uses it for preparation, solve and critique.
The scout uses Fable. A refused step continues on Fable in the same run with its instructions and brief intact.
With fallback disabled in setup the run waits before calling Fable. A later start tries Opus again.

Under the earlier #193 rules a `go` or `run` whose only route is a Claude subscription and whose
solve Opus 5.6 declined continues the same target on the ordinary route in a new run (`ch setup` can turn that off);
`--json` reports that run, with the declined one's report as `declined`. With Codex beside it (go-v2.71), Opus 5.6 is
only the Claude lane's solver: its refusal ends that lane alone, nothing continues it, the run ends as the other lane
ends it, and `--json` names the declined lane in `laneRefusals`. Screen refusals are not restarts: they move on inside the GO, and the
question after its search cycles is never answered for the participant. An
explicit `run` is told on one line, with the same citation, and goes on without a question; its end card has a Known
result row saying what its preparation reported (the service may keep it only as evidence, as when the target already
records a resolution). A screen's known result is cited on the Prior resolution row only where the service confirmed
it: the newest screen of the selection's version, its one re-screen spent on the known-result confirmation
(`retryCause`), which agreed; the copy the screen read is cited. Only completion records the service acknowledged are
read for either row. A run its incomplete check stopped (`check_incomplete`, #147) names what that check left open, from
the newest screen it delivered for the selection: each `unresolved` material lead with its address and whether it could
be opened, then the notes that name another address, or every note when no such lead is listed; at most six, the rest
counted. It then says that a person can read them, and which `run` asks for a new check. A screen that passed, on a run
the service still closed this way (a refutation or a standing record), names its `blocked_everywhere` leads instead.
With no such screen, no such lead, or a record that cannot be read, only the general reason is given. An older plan's screens and preparations are read under their own grammar, and a known-result
field from one is refused while the model can still correct it; a known result's bridging sources are normalized and
checked for a repair as the lead's own source is.

#192 W8b (go-v2.61 `supportsSuppliedProof`): `verify <CH-number or attempt ID> --proof MAIN.lean --proof
Verification.lean` checks a formalization the person supplies, for one named result. Its main declaration is the main
file's last top-level theorem (a hidden `--declaration NAME` names another), and is said before anything is spent. The
files are read as given and pass the privacy check first, then the final check's lexical source audit on both files as given (#179: each refusal names its file and line, and a refused attribute is named as written, with the supported `@[simp]` and `@[expose]` and, for `@[ext]`, a direct equality lemma to prove instead); a legacy header with no `module` then gets a converted copy
beside them, owner-only where the filesystem keeps permissions (a Windows drive does not), in `module-form/`, to review and supply instead (nothing is converted silently). A
session signed in before go-v2.61 starts nothing, and a saved supplied check continues only under a newer one. Before anything is started,
recorded or spent, they are checked locally with the pinned Lean and Mathlib: the main file alone is frozen under the
final check's source audit (its own instances allowed), then both files are checked as the final check does
(restatement, a witness when the theorem has hypotheses, axioms, kernel replay); its type must also show verbatim in
a terminal, as it is shown for review. A live `Preparing the check…` step covers the provider harness and installed-toolchain
checks between the introduction and the first Lean step (nothing in it asks), so no stretch of the command is silent. A failure stops there and says what to
fix (Lean's first message at a source position, a `--wfail` warning included, with the lines that continue it, then its other error lines); a check Lean did not finish says to run it again. Only then does the check start: its statement origin is `{kind: 'supplied', sourceSha256, declaration}`, it names no
formalizer and runs no estimate, drafting, reuse or proof rounds; the statement review and blind back-translation (and
their spend) are the only model work, after which Lean checks both files again in a project of their own, and the check
is delivered with the exact supplied source (an early stop delivers both files too). A pass needs its known review
spend within the cap: above it, a subscription's cap takes what was spent, and an API key's stop is raised only when
the person agrees (otherwise the check stays incomplete). The supplied files never become the results' Lean project sources (their
check's evidence is copied beside them, as every check's is). The supplied files are saved
with the check before its start, and its start record marks it supplied, so a resumed check is always that proof; a
saved unfinished check of anything else is set aside in its place only when the person says so (never with `--yes`,
where the stop says how to continue it or set it aside), and only once the supplied proof passes its local check. As
a supplied check runs only its review, a provider without its harness on this machine is left out of it (said, and no
setting changed) where the session has go-v2.63 provider subsets and another provider is installed. #192 W8f: a supplied pass is published as a drafted one
is (same flow, layout and next steps): the package holds its main file and Verification.lean exactly as checked (the
main file's digest is the origin's `sourceSha256`; a module-form copy is what was checked when one was supplied). The
README's byline says the formalization was supplied, not written by a ColdHarvest model, and its review line names the
model that reviewed the statement and its verdict on the original question; the author is told the same and credits no
model for it. A supplied pass keeps its Lean round in the saved check (under its scope's draft id), so publish reuses
its compiled tree or proof export as for a proof round; a supplied pass checked before 0.1.21 has none and is replayed
in full, which needs Linux.

`verify … --proof … --citations FILE.json` lets a premise of the supplied main theorem be a published theorem that has
no Lean proof. The file holds `checked` (what is proved, given the cited theorems) and `premises`, one entry per cited
theorem: `premise` (the premise's name in the theorem's statement, its position counted from 1, or a list of them when
one theorem supplies several), `paper`, `theorem`, `edition`, `url` and `statement`, with the contract's own limits. It
passes the privacy check and is read before anything runs: a link must name one edition the review can fetch (for arXiv
one version), and the whole must fit a review answer, which repeats it (32 KiB). Once the local check has frozen the
type, each name is bound to its position there, through `let`s and definitions without arguments (a premise behind any
other definition is cited by position). Cited premises that give the claim at once stop the command: each part of the
claim is a premise, a part of one, or one use of it under the theorem's own hypotheses. So does a premise that mentions
a parameter its entry does not name, since the witness takes each entry's premises on their own: it is stated for every
value, as its source does, or the entry lists that parameter too; a parameter belongs to one entry only. The bound citations become the statement's
`scope`, exactly as a drafted statement's cited hypotheses: the witness assumes them, one implication per entry in
order (`conditional_witness`), the review reads each cited edition and assesses it, and the result rests on them. A
premise without a citation still needs a Lean proof that it can hold. The file itself is not published: the statement
carries its content, from which the `--again` block for a supplied pass writes it back. The citations are saved with the
check, so a resumed check keeps them, and other citations are another proof. Where a drafted statement would only be
labelled weaker, a supplied one whose cited premise the review finds to be the claim itself, impossible, or more than its
source says is refused: the check ends incomplete after the review, with no back-translation and no proof checked. A
premise the review could not match to its source, or whose source it could not read, goes on, labelled weaker. For every
check, supplied or drafted, a `matches` label under cited hypotheses is shown as "weaker than asked: it rests on …",
never as matching the problem as stated; the recorded label is unchanged.

#179 W8g: a machine's run index holds the attempts made on it, and others only after `sync` (or a backfill) reads the
service's attempt list. So when a `CH-N`, attempt ID or prefix given to `verify`, `novelty` or `publish` names none of
the indexed attempts (a number that moved, or one that cannot be trusted yet, names something and says so), the
command reads that list into the index once, as `sync` does but never replacing a damaged index, before it says
anything; `verify` and `novelty` do the same for their own result found by a run number, and for an all-digit prefix before
they read the prefix as a run number. That read keeps a row whose target is no longer public so, and leaves a number this index
has not confirmed (a new row's, or a target's changed number) for the catalog to confirm, as for a row not yet
numbered. For a `CH-N` given to `verify` or `novelty` (not with a supplied proof or `--again`), the problem's public
results the command lists anyway come first: the account's own results there that the index lacks are read by their
IDs and appended to the index under its lock, numbered by that listing, so one made on another machine costs the reads
of that attempt rather than of the whole account. Otherwise the command goes on exactly as before (the full read when
the number names no indexed attempt): the listing cannot be read or shows only some results (`more`); a listed attempt
this index holds under another number, no longer listed or with another result to check (read before it changed); the
index cannot take rows that way (none of the account's rows, rows an older client wrote, a claimed guest's, an attempt
the service now puts on another number, another target's row on that number, an unreadable publication receipt); the
lookup fails; or the number then names none of the account's attempts. A listing that cannot be read says so where it
would have been shown. Only imported history can hold two attempts on one run, and the listing names only the newer. A
full read takes four attempts at a time in the service's order; a failed read stops the others and writes nothing. An
account's index reads in one process send at most 540 requests in any minute, a tenth below the service's per-account
budget; a refused request is sent again after the wait the service asks for. An attempt made on another machine is
then selected as if made here (one with no results folder here is verified from its published result). A selector
still naming nothing says why: none of your attempts is on that CH number, matches that prefix or has that ID, on this
machine or on the service (`verify` adds that another participant's result is named by its run number, or, under a
go-v2.66 session, whether the problem has a public result that can be checked now). HB31: `novelty` takes another
participant's public result by its run number or result ID too, by the same rules, and `novelty CH-N` lists the
problem's public results with the newest novelty check on each. A `verify` selector that names attempts with nothing
to check says which: none has a result review supported against the problem as stated, or every one is already
Lean-checked.

#179: `verify <CH-number or attempt ID> --again` runs a full new check of one of the account's own attempts whose
latest check passed. It is the only way to redo a pass whose evidence is complete, and it is never offered: the line
that says an attempt is already Lean-checked names the option, with the other options typed but never `--yes`. For a
pass of a supplied proof that line instead gives one block to paste in a new empty folder: its two files' links on the
public run (and its citations written back to a file, when it rests on any) and the whole `verify <CH-number or attempt ID>
--again --proof … --proof Verification.lean --declaration …` command, since `--again` alone would have a model write a new proof; if the run or its files cannot be read, the
general command stands. It needs a selector naming exactly one attempt, on the service as well as here: the attempt
list is read again before a number or prefix is taken to name one (two on the same CH number stop, listing each
command). It is refused for another participant's result. The new check is never a re-review and inherits nothing, so
it also redoes a pass that is itself a re-review; the judge-direction re-review, and any of a pass never published,
stay a person's choice, never started by `--yes` (which only takes up one that stopped without a verdict, or that was
declined before go-v2.78 only because the reviewer and the judge had to agree). The earlier
check is not touched, and the public pages keep showing a pass whatever a later check finds; publishing reads the
latest check, so a redo that does not pass holds it back until one does. With `--again` and a last check that did not
pass, verify goes on as without it, a re-review that gave no verdict included.

An unfinished redo is saved like any check, marked as a redo on this machine only, and its card continues it with
`--again`. Without the option, a pass that needs nothing is still only named as checked, and that line says the redo is
waiting; where the pass can be re-reviewed, `--yes` starts nothing and names both ways on, and a person is asked,
having been told what the saved check is. A saved re-review is set aside for a redo only when the person says so, never
with `--yes`.

#157 (launch decision): the solver seed is always on and setup no longer asks. Historically `ch setup`
asked whether solves should use the solver seed (preselected yes), stored an explicit on/off intent and
synced it at the next start (C06); never-answered stayed off. `go` does not prompt. The
plan summary uses the invocation-pinned answer, including on resume after a setting change.
go-v1.4 runs use parallel provider lanes (C07): one task at a time per provider, with
both initial solves able to run together. A returned candidate can be reviewed as soon as
its designated provider is free. Service mutations and heartbeat renewals share a queue;
provider calls do not. Cancellation drains both lanes before reconciliation, and restart
reconciles each retained execution without repeating uncertain work. Solo and legacy invocations
keep their sequential driver. During parallel work, public workspace reconstruction happens at
round end or recovery; each task's private and central evidence is retained as it settles.
Dual failure recovery (C08) lets task-local provider and evidence failures settle independently;
healthy in-flight work finishes and its surviving candidates receive opposite-provider reviews.
Only a proven pre-submission capacity rejection can retry on explicit bare `resume`.
A quota response received after submission stays unknown. Unknown work is never retried:
`resume` first reconciles retained evidence, then offers a default-no confirmation to abandon
each exact unknown solve or critique. The prompt explains that work may still be running or billed
without a visible result. Noninteractive resume cannot confirm abandonment. A saved confirmation
replays only for its original execution; late evidence remains transferable after abandonment
without reopening that slot. A lost lease or participant cancellation stops both lanes and
drains their captures before recovery. Closure names contributing, failed and abandoned providers.
A non-laned step reported `interrupted` (#54) has nothing to reconcile: `resume` explains why the invocation is stuck
and offers a default-no choice to close that attempt (no provider call). A journaled closure replays only for its
original execution, even without a terminal; see [selected attempts](selected-attempts.md).

The C09 qualification matrix uses installed native/API emulators against the exact accepted
Fastify server and isolated Mongo; no live provider calls occur in tests. See
[test execution](test-performance.md) for maintained coverage and the historical C09 receipt
for its recorded commit/artifact, review, CI and pass/skip identities. The
[C10 operator handoff](next-version-client-operator.md) prepares exact-package installation,
every-role metadata readiness and the separately authorized parallel dogfood. It performs no
owner installation, activation or inference, and never resumes invocation 10.

Client #22 hardens that implementation
and its development tooling. The [current status and dated receipt ledger](client-status.md)
separate the historical C09 package from the current candidate. Its full qualification,
installation, every-role readiness and live research remain separate owner gates; the old
C09 receipt does not qualify changed code.

Client #25 governed the bounded reliability
update across isolated client/server branches. Its [contract and implementation status](reliability-update.md)
supersedes the historical pin above: new starts use go-v1.5 and the updated 256-file native solve profile.
Resume preserves the retained go-v1.4 or go-v1.5 plan and its pinned limits. [Client #28](compact-recovery.md)
supersedes the advertised revision: new starts now use go-v1.6 (compact solves, 400-minute solve deadline,
execution controls), and go-v1.4/v1.5 plans still resume under their own revisions. Server #41 supersedes it
again: new starts use go-v1.7 (selected attempts: `run`, `target`), and go-v1.4–v1.6 plans resume under their own revisions.
Server #46 supersedes it again: new starts use go-v1.8 (target recovery, joint-cap API-key screens, the native
computation file budget), and go-v1.4–v1.7 plans resume under their own revisions. Server #48 supersedes it again:
new starts use go-v1.9 (the 400-command native allowance, task-budget-v3 status, computation-log-v4 and
provider-request accounting on native receipts), and go-v1.4–v1.8 plans resume under their own revisions. Server #54
supersedes it again: new starts use go-v1.10 (settled definite failures, native joint screen budgets, model-facing
output rules), and go-v1.4–v1.9 plans resume under their own revisions.
New snapshots prefer retained research capture bytes and label model-only or transformed copies.
Final capture never certifies which bytes executed; conflicting model copies remain in the full
answer archive. Snapshot requests and byte identities survive acknowledgment loss and reconstruction.
The updated server policy requires owner activation; existing pinned limits and pending evidence remain unchanged.

V3 profiles explicitly request material novelty leads; inaccessible material evidence cannot support
a clean pass. Selection and handoff separate service receipt timing from unverified model dates and
do not claim that every citation was freshly fetched. Old pinned grammars and retained receipts
remain readable; a changed acknowledged preparation is never silently rewritten or redispatched.

Authorized post-run novelty reassessments append a new exact-version assessment. Fresh service
reads can change current standing without changing workflow completion or its revision. The client
preserves historical receipts, serializes refreshes and blocks undispatched preparation and solves on an adverse standing;
in-flight evidence and required critiques remain recoverable. Readable exports append sanitized,
ordered standing observations separately from immutable research bytes. A retired target's cached
standing is explicitly historical; it is not presented as a fresh lookup.

HB32 (go-v2.76): a novelty check may read the open PDFs of papers an earlier check could not read, and of material
screening leads (at most six tried, three given), in a network-free sandbox: Poppler's `pdftotext` under Bubblewrap on
Linux and WSL2, PDFKit on Apple silicon macOS. A machine without a working reader is told once what to install, and
the check goes on without the texts. A check under a sign-in made before go-v2.76 says that the papers won't be read,
and to sign in again, before any provider starts, and also goes on without them. Another author's text is never
published: it stays in the checker's private state and the provider lanes' requests, and the start freezes only each
paper's public record (addresses, digests, extractor, page and character counts, a cut mark or the reason it was not
read, and a license). Before delivery the client cuts copied passages longer than 80 words after the first 40.
Passages of eight words or more share a limit for each paper: 80 words across a check, split evenly between its reports,
so two reports may each copy 40 words of one paper. The checker is told its number, and a cut names the PDF page it
starts on. For Chinese, Japanese and Thai, the client counts characters with their combining marks.

From 0.1.35 the lookups of a check also read where an answer may already stand, as rows of the service `Source links`
whose query names the place: the question's own tracker (Physics Commons by problem number, Left to Solve by arXiv
paper or Erdős problem), public Kourovka archives by the problem number in their file names, GitHub repositories and
Hexagon by paper and topic, and the published result lists of openai/math and solved-conjectures. All are unverified
leads for the reviewers. The start of a run makes none of these requests. A scholarly service that answers nothing is
asked once more; if it still answers nothing its rows become one row `Not searched`, and the report says so. Reviewers are told that
an unreadable source which only states the question (role `original`) is not by itself a material gap. No lookup asks
worldresearchstate.com, as an address given or one redirected to. Trackers' leads give way first when the input is
full, and leave 16 KiB for the public records of papers.

A person may use their own OpenAlex key: from `OPENALEX_API_KEY`, or typed hidden in `setup` and kept in
`launch-openalex.json` (mode 0600) beside the account file. It goes only to `api.openalex.org`, as a bearer header over
HTTPS, never to a redirect elsewhere, a prompt, a log or an upload, and publication checks look for it. The variable is
taken out of the environment before `ch` starts any other program. If OpenAlex refuses the key, the check says so once
and searches without it.

`novelty --update` (go-v2.80) checks a result again with the person's own PDF of a paper an earlier check of it named
and could not read in full. The person picks the paper, gives the file (a typed, quoted, escaped or `~` path, or a
Windows path under WSL), and confirms, before anything is spent, the title or opening words found in the file and the
exact pages to be read. Only whole pages are given, at most 120,000 characters of one paper: a longer one is given by
its opening pages and those closest to the result, or by the pages the person names. The title page goes with named
pages when it fits, which is said, because each reviewer first says whether the text is the paper named. A page
without text (blank or scanned) is left out and named, and its paper never counts as given whole. A file with a page
longer than that alone (unless other pages were asked for), a scan without text, a file that is no PDF and a paper no
check named each stop with the reason, and nothing starts. Before anything else is done with a file's text,
`[removed]` takes the place of every email address it recognizes (one with spaces around its `@` looks as a product of
matrices does, and one broken before its `@` as a line of code may, unless its host ends as few names in code do:
these stay); of the person's own full name, in either order, as the system account or git's `user.name` has it (one of
two words at least; it is only looked for here, and never sent, stored or logged); of each text given with `--hide`
(repeatable; whole words, in any case, broken over lines or not); and of an IP address on a line that also has an
email address, a time of day or the word "IP", a numbered part such as `Lemma 3.2.1.4` excepted. A line that stands on
most pages, three at least, alike but for a page number that counts up at the top or bottom of the page, is deleted;
the title that the file or the checks give the paper, or a part of it alone on a line, never is, and where the first
pages do not print such a title by itself, the first page that holds the line keeps it, since it may be the title.
Nothing is removed for how it is worded, since a stamp and a sentence of the paper can use the same words. The command
says how many places were masked and how many lines were deleted, and which `--hide` text is on none of the pages.
Before the question, with `--yes` too, it says that names printed on the pages may go to the AI providers, what it
removes, the name it looks for included (`Dr Jo Example`, which a stamp may print otherwise), and that `--hide` is for
any other name; and, where this computer has no full name of the person's or only one with more beside it (`Jo Example
(ACME)`) and no `--hide` text was found, that their own name may stay. A page of more than 500,000 characters is not
searched, and never given. The contract's own rules tell each reviewer never to quote or mention a stamp
(`suppliedPaperRules`). The PDF is read on this machine in the network-free sandbox, in at most 60 seconds. The text
of the confirmed pages goes to the provider lanes' requests and this checker's private state, from which a later check
of the same result here is given it again. The service gets the paper's address, the page ranges and counts and the
text's digest, never the text, the file, its digest, its path or its name. Before the question that starts the check
the command says what the approved Privacy text says of a supplied paper: who gets the text, what the public page
shows, and that the public report may quote a sentence or two. It also says that the text is kept on this computer and
used again by later checks of the result here. No command removes it. A later check names, before its own question,
each kept copy it will read again, and each it has no room for: one check reads at most three papers, a paper to look
for with `--doi` included, and a copy left out is the first the next check reads. A kept copy is masked again first,
so `--hide` (which needs no `--update`) covers it too, and it is kept as it was given. A check reads only the copies
named before its question: one that another terminal keeps meanwhile waits for the next check. Two files with the same
text but different numbers of pages do not go into one check. When a check that was pending at the question has
finished meanwhile, nothing starts with `--update`, or where copies are kept: the command says to run it again. For
another participant's result whose solver has a usable check, the command first says that what this one finds counts
on that page with the person's name, and that finding nothing leaves the status and the unread papers as they are.

Each reviewer judges every supplied paper (`suppliedPapers`: the paper named, another paper, or unclear, with a note);
a report that judges other addresses than the check was given is no report. The end shows each judgment and note, and
`novelty.md` keeps them. A copy that one reviewer takes for another paper, and none for the paper named, is not used
again. The service decides what a copy settles; the client reads the stored checks by the same rule to say, before
anything is spent, when a check cannot settle the paper. A paper that a check missed a part of stays unread until a
later check is given text that adds to all those checks had: a page none of them gave of a file as long, or the whole
file once. So pages not read yet go first, a choice that adds nothing says so and names the pages not read, and other
pages (or another file) become the first answer. A paper of which a provider did not accept a copy stays unread, under
each of its addresses, until that provider accepts one supplied for it, and the command says to include it. More of a file that was supplied under
several addresses goes under all of them again. None of this is said when the check cannot settle anything: another
participant's result whose solver has a usable check.

New native v3 solve inputs include acknowledged client-probed Python availability. Retries retain
the original input and timestamp; this adds no computation permission or server certification.
Readable exports preserve all logical references in immutable alias indexes, group verified
runtime-root captures separately, and label truncated commands and unknown durations. Bounded
snapshot selections retain full omitted-entry references and all archived file bytes.
