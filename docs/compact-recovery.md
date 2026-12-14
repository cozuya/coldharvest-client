# Compact output and recovery update — client #28

> Historical go-v1 update and qualification receipt. For the current two-server owner qualification
> command, required pins, retained package and exact-source receipt, use
> [test execution and qualification](test-performance.md#commands). The one-server commands below
> describe that earlier update and must not be used for the launch candidate.

Issue #28 coordinates the paired
client/server update. Delivery stops at reviewed draft PRs; owner qualification, merge,
installation, migrations, policy activation and live follow-up research remain pending.

## B01 immutable interface

The client consumes server-owned `go-v1.6` from source commit
`8218e9965e59181252a419d44a5c05c93256ea57`, tree `0168ec654e21a87821c637c4e11c7c895f0f72ed`.
Artifact `vendor/coldharvest-contracts-go-v1.6.tgz` has 278051 bytes and SHA-256
`7509d18baa24c53b6ea9308fbc8f143724a13c705f83d0b6df5b33ac2c15d0bc`. The complete export receipt is `vendor/contracts-source.json`;
its source input digest is `2d6a8560410975b24de24ba3d492067a54f6c64ee6f1a6aac5b030222c3297c3`. Repeated exports from that reviewed
commit produced identical bytes. `researchCompactFixtures()` supplies synthetic examples.

The interface adds an explicit selected-file compact solve manifest, bound native terminal
observations, bounded time/file diagnostics, and execution-profile-v4 with a 24,000,000 ms
solve deadline. Other role limits and historical profiles retain their original values.
The provisional new solve allowance remains 256 files, subject to B04 workload measurements.
Final file presence never certifies executed bytes or a mathematical result. The application
must resolve selected bytes and derive identities; the model does not invent artifact IDs.

This checkpoint decodes the interface but still advertises go-v1.5 and refuses go-v1.6
execution. Terminal controls, budget feedback and recovery behavior remain staged dependencies before
that capability can be advertised. No new policy is activated.
Server migration 0009 is additive; migrations 0001–0008 and historical records stay intact.

The original go-v1.5 artifact and receipt remain unchanged under
`vendor/coldharvest-contracts-go-v1.5.tgz` and `vendor/contracts-source-go-v1.5.json`, alongside
the earlier go-v1.2/v1.3/v1.4 artifacts. Current packaging includes only the selected contract.
Old pending requests and plan limits remain readable without granting another execution.

Focused interface, isolated migration, deterministic export and packed import checks are
implementation evidence, not full qualification or live provider evidence. Existing experiments,
invocation 10 and historical problems 19/20 are untouched and must not be redispatched.

## B02 compact delivery

Computed native solves with execution-profile-v4 use the server-owned
`captured-solve-v1` grammar: a bounded result plus explicit research-relative file paths.
The server includes delivery guidance in the exact acknowledged capability component;
private harness, seed and scientific prompt bytes remain unchanged. Older profiles,
non-computed solves and other roles retain their inline grammar.

Both native adapters retain final sandbox files before parsing the result. Selected files
resolve only from that retained capture, with application-derived hashes and byte lengths;
the client never rereads live scratch to fill a result. Binary data and line endings survive.
Only selected regular research files enter the snapshot. Missing, unsafe, oversized or
ambiguous selections fail; runtime/control paths and private aliases cannot become selections.
Public host-path redaction remains explicitly marked as derived bytes, with exact originals
in the private archive. Final capture remains unverified execution evidence.

Invalid or truncated final JSON does not discard the complete captured reports. Native
fixture checks exercise large reports, binary files, malformed selections and replay without
another call. This is staged implementation evidence: go-v1.6 execution is still unadvertised,
and terminal settlement and paired lifecycle qualification remain later batch work.

The native executor now honors each issued profile's deadline, including the new 400-minute
solve value. Clock-controlled native fixtures verify expiry and preserve the old unprofiled
90-minute and profiled screen timers. Policy issuance, API solve supervision and advisory
budget feedback remain subsequent work.

## B03 native terminal evidence

New native receipts distinguish the provider failure cause, submission, bound native terminal
event, local process settlement and central receipt acknowledgment. The exact error-field
message `Incomplete response returned, reason: max_output_tokens` is an output-limit failure;
research and tool text cannot trigger that classification. No numeric upstream ceiling is inferred.

For profile-v4, a Codex `turn/completed` must match the known thread and turn. A Claude `result`
must match the initialized session and an admitted terminal subtype. A settled failed terminal,
or invalid final JSON after a successful terminal, can yield an interrupted attempt with all
available evidence retained. A generic error, EOF, local limit or cancellation without a bound
terminal remains unknown. During the existing bounded teardown, matching terminal frames after
an error notification remain observable; tool work and ordinary protocol processing stay stopped.
A contradictory Claude `success` result with `is_error: true` is deliberately unadmitted: its raw
frame is retained, but no failed subtype or successful completion is invented.
Neither classification grants a retry or another solve opportunity.

Original raw captures and saved receipts remain immutable. Reconciliation reuses the same
execution and request identities; cache replay makes no provider call. Historical v1–v3 receipts
keep their original certainty and abandonment rules. There are no previously advertised v4 plans
with pre-control receipts; all new v4 native settlement requires the server-owned proof. Native identifiers withheld for private-input protection
cannot support a public settled claim. Terminal messages separate provider output limits, local
capture/return-byte limits, uncertain execution and pending central acknowledgment.

The client still does not advertise go-v1.6 execution. Paired lifecycle activation and qualification
remain subsequent work; these fixtures do not certify live provider behavior.

## B04 runtime overhead and bounded computational output

Offline measurements on 2026-11-03 (Node 24.12.0, npm 11.6.2, Codex 0.166.0, Claude Code
2.1.316) used fresh synthetic homes and counted trees, with no account, thread, turn, model or
network request. Counts are non-directory entries left after the process exited:

| Launch (TMPDIR inside the counted tree) | Default | `NODE_DISABLE_COMPILE_CACHE=1` |
| --- | --- | --- |
| `npm --version` or `npx --version` | 72 | 0 |
| `corepack --version` | 1 | 0 |
| A tool calling `module.enableCompileCache()` and importing 40 modules | 40 | 0 |
| Real Codex Linux sandbox running `npm --version` | 73 | 1 |
| Codex app-server `initialize` + `config/read` | 0 | 0 |
| Claude Code empty-input print startup | 0 (one empty directory) | 0 |

The 72 files are Node's module compile cache. The remaining Codex entry is the sandbox's own
lock file. Claude Code has no offline command runner, so its per-command runtime files cannot
be measured without inference; the client still counts them.

Every native launch now sets the documented, process-scoped `NODE_DISABLE_COMPILE_CACHE=1`.
Claude Code commands inherit the launch environment. Codex commands inherit only `core`
variables, so a computation launch also sets exactly this variable through
`shell_environment_policy.set`. Config readback must echo it, and any other assignment from a
participant's configuration is still refused. Neither change alters a limit or global configuration.

Hard limits still cover every command-writable tree. A cache-looking name or runtime location is
not exempt. The server-owned acknowledged capability text names `computation.limits.maxFiles`
and asks chunked work to append records to a small fixed set of files, such as one JSON Lines log
per worker, each with its chunk ID, parameters, covered range and restart point. It also asks the
model never to delete completed evidence to stay under the limit.

The maintained fixture reproduces the observed 48 completed and 240 later chunks, 24 active
workers and the measured overhead, for both native shapes. With one file per chunk the inventory
reaches 394 entries, or 322 with the cache suppressed, and still stops on files: suppression alone is
not the fix. The consolidated layout uses 106 entries, or 34 with the cache suppressed. It keeps
all 288 chunk records and leaves each worker's cut-off record detectable, with its restart point.
Its file count does not grow with the number of chunks. Runaway tiny files, including 257
compile-cache-named entries, still stop.

The new-plan allowance therefore stays at **256**. That is both the frozen go-v1.6 ceiling
(`computationLimitBounds.maxFiles`) and the `task-budget-v1` file-limit bound. Raising it toward
512 would need a new contract artifact, and the measured bounded layout leaves 150 entries of
headroom without it (222 with the cache suppressed). Retention capacity is unchanged: up to 256 retained files and their log
references, research files ahead of runtime files. Older pinned 128/256 plans are unchanged.

Each modern private computation record may now carry bounded file diagnostics. These cover the
live peak, the first live observation over a limit and the final capture. Each gives totals by root
and type, the 16 largest immediate parent directories and up to 16 sample paths, taking the newest
entry of each of those directories in turn. Unrepresentable names are counted but never listed. On read, each must
match the accounting it describes, and records without diagnostics stay valid. The diagnostics are
private evidence only. Sending selected observations in the acknowledged budget status, with
public path protection and the 64 KiB control bound, is B05 work.

## B05 400-minute solves and budget status

Only a go-v1.6 `execution-profile-v4` solve runs to 24,000,000 ms, whether native or API. The API
check (`requireApiProfile`) and the BYOK executor admit that value only for a v4 solve. Each task's
timer is the smaller of an explicit operator cap and its own pinned deadline, so unprofiled or older
tasks keep 90 minutes and every other role keeps its pinned limit. Clock-controlled fixtures check
the 400-minute timer, an operator cap and the unchanged 90-minute default without waiting. No probe,
HTTP, lease, command, memory, retrieval or teardown bound changed.

A go-v1.6 computed native solve gets an application-owned status file named by
`COLDHARVEST_BUDGET_STATUS`, in the format `coldharvest-budget-status-v1`. The server-owned
acknowledged guidance describes it. The file sits in a fresh 128-bit random directory under
`<real /tmp>/coldharvest-<uid>-status`. That parent is mode 0300, so a lane can reach its own
directory but cannot list the others. It is outside every command-writable tree and every denied
sandbox parent. Claude Code commands inherit the variable from the launch environment. Codex
commands receive it through the launch-resolved `shell_environment_policy.set`, which config
readback must echo exactly. Any `include_only` allowlist must keep both client variables.

The file reports elapsed and remaining time, the pinned file limit, the observed non-directory
entries (including runtime overhead), the available files when the inventory is complete, and
`continue`/`checkpoint`/`stop` advice. Advice turns to checkpoint at 10% of the deadline (at least
30 minutes) or when 10% of the files remain (at least 16). It turns to stop at 10 minutes or 8
files. The client rewrites the file atomically after each live inventory, about every five seconds.

A delivered write may become a `task-budget-v1` observation with `delivery: "status_file"`. Up to
16 are kept in the execution control: the first, each advice change, and the latest. Diagnostics
stay private (`diagnostics: null`), so no path reaches the receipt. A recorded observation says the
file was written, not that the model read it. Older plans, other roles, API solves and
non-computed solves get no status file.

The surface is advisory. The hard deadline and file limits still stop the attempt, with no grace
period, extra turn, nudge or limit change. When an explicit operator cap is shorter than the pinned
deadline, the visible time and the advice follow the cap; recorded observations keep the pinned
deadline that their contract binds. If the status directory cannot be created or first written, the
solve runs without the variable or any samples. A failed later write is not recorded, and the next
write retries. No inventory drained after execution has finished is recorded. The lane's directory
is removed after teardown. A crash can leave a small, unlistable directory behind, which a later run
does not read.

An offline check against the real Codex 0.166.0 sandbox, using the client's generated profile,
confirmed that commands see the variable and can read the file, but cannot overwrite it, create
files beside it or list the parent. Claude Code has no offline command runner, so its read access
is unverified until owner qualification or a live run. If its sandbox hides the file, the guidance
already tells the model the file may be absent.

Go-v1.6 screen roles keep the material-lead grammar, and the readiness script maps the staged
`coldharvest.local-models.v5` policy to v4. The client still advertises go-v1.5. Advertising go-v1.6
waits until the paired lifecycle coverage in B07 passes.

## B06 readable recovery and export

`coldharvest sync` rebuilds the public workspace from the service inventory without any provider
call, including while a workflow is paused or holds unknown work. It now writes a readable copy of
every public computation capture under its original path, in a folder that says what it is:

- `research/<task>/snapshots/<snapshot>/...`: finalized snapshots, unchanged. A snapshot is the
  accepted result only when its execution's returned result was accepted. A refused completion can
  also leave a finalized snapshot here, and that execution's captures are then listed under
  `recovered/`.
- `research|runtime/<task>/captured/<execution>/...`: captured by an execution whose returned result
  the service accepted (it records `full_output` evidence only on acceptance, for every task kind),
  but not selected for its snapshot. These files are not part of that result. Selection is matched by
  bytes, so a snapshot that reuses an earlier upload is still recognized.
- `research|runtime/<task>/recovered/<execution>/...`: recovered, unaccepted file evidence from an
  execution with no accepted returned result. This covers an interrupted or unknown lane, a lane whose
  final JSON was invalid or truncated, and a finalized snapshot whose completion was refused. These
  files are not a provider result, proof, verified claim or sign that the provider finished.

Each `research` folder, and each `runtime` folder that has copies, has a sibling status file named
`<execution>-<content hash prefix>.status.txt`. It names the task, execution and public computation
log, and states the classification. It reports the final-capture count and completeness, the live
peak and whether it is a lower bound, and the omitted-file counts. It lists every readable file with
its byte length, SHA-256 and root, and the private original's hash when the public bytes are
host-path-redacted derivatives. Status files are content-addressed and contain nothing that a later
inventory can extend, so re-syncing never conflicts. When an execution is accepted later, a new
status appears under `captured/`, and the earlier one keeps its own wording. The export index gives
each copy a `recovered_capture` or `retained_capture` alias with its capture path and provenance and
lists all output records. Copies are never coalesced away, and the artifact-ID files remain.

Nothing is inferred from a file name. Final capture never certifies which bytes executed, and
computational coverage may be incomplete. Controlled names, including Unicode case variants that
a case-insensitive filesystem would open as a control file, stay withheld. Legacy logs without
provenance keep only their artifact paths. A public host-path alias can make one capture's name a
directory of another; such a file keeps only its artifact-ID path, so a valid inventory always
publishes. Private originals, raw provider captures and receiptless recovery uploads remain private
in the account archive and are never copied into the workspace. Rebuilding from a fresh store, or
re-publishing into the same workspace, reproduces the same bytes and status text.

Native `output_limit` messages now say "provider output or context limit", because that cause also
covers context-window and session errors. A local return-size limit no longer replaces an earlier
local stop such as the deadline.

## B07 go-v1.6 enablement and paired lifecycle coverage

With every staged control in place, the client now advertises **go-v1.6** for new logins, starts
and takeovers. It still resumes pinned go-v1.4 and go-v1.5 plans under their own revisions, and it
never runs go-v1.3 profiled plans. Negotiation is exact, so rollout is coupled. A go-v1.6 client can
start new work only once the server's `coldharvest.local-models.v5` policy is active, and activating
v5 refuses new starts from go-v1.5 clients. The owner switches both together after qualification.
The abandonment, resume, round and execution gates accept go-v1.6 plans.

Codex readiness now also checks the budget status variable for go-v1.6 computed solves. An
`include_only` allowlist that would strip it fails at preparation, before any input is
acknowledged. Older computed plans are unaffected. Accepted selections in exports now match the
snapshot's capture binding (log and path) and fall back to byte identity only for entries without
capture provenance.

`test/coupled/compact-lifecycle.test.mts` runs the paired lifecycle through real client/server
boundaries: Fastify, isolated Mongo, the staged v5 policy at the paired server checkpoint, and
synthetic native harnesses. It makes no provider, model or network call.

- Two compact partial results are accepted. Their snapshots hold only the selected files plus the
  application result record, and unselected captures stay readable under `captured/`. Neither
  partial result is critiqued, and exactly one solve runs per provider.
- One returned result plus one failure settled by a bound native terminal (`max_output_tokens`).
  The failure is acknowledged as interrupted, the lane is stopped without a retry, and its report is
  readable under `recovered/`.
- Genuinely unknown work, where no terminal arrives. It stays unknown through sync. Declining
  abandonment keeps it protected, and explicit confirmation abandons only that execution, with no
  new solve.
- An over-limit lane whose live peak exceeds 256 while its final capture is smaller. Its failure
  ACK is lost once, and the replay after a server restart is idempotent with no redispatch.

Unit and fixture suites still cover compact grammar, terminal variants (split, coalesced, malformed,
truncated, contradictory), budget status, runtime overhead and diagnostics. These are synthetic,
maintained regressions, not live provider qualification.

### Owner qualification matrix (not run by the agent)

Use clean isolated checkouts of the exact final client and server commits, Node 24.12+, pinned pnpm
with `pnpm install --frozen-lockfile`, Linux with the native sandbox tools, Docker/Mongo, and owned
scratch storage. Keep provider credentials out of the environment.

Server checkout:

```sh
pnpm format:check && pnpm typecheck && pnpm test && pnpm test:integration && pnpm format:test
git diff --check && git status --short
```

Client checkout, with `CH_QUAL_SERVER` set to the clean, built, exact server checkout and
`CH_QUAL_ARTIFACTS` set to a new absolute directory under an owned private parent:

```sh
COLDHARVEST_TEST_SERVER_ROOT="$CH_QUAL_SERVER" \
COLDHARVEST_TEST_ARTIFACTS="$CH_QUAL_ARTIFACTS" pnpm test:qualify
git diff --check && git status --short
sha256sum "$CH_QUAL_ARTIFACTS/packed.json"
```

The coupled suites refuse a server checkout other than the pinned `COUPLED_SERVER_COMMIT` and tree.
Record logs, exit statuses, skips and retained package identities against the exact commits. Merge,
installation, migration 0009, v5 activation and live research remain owner operations.

## B08 operator handoff

This section is operator documentation. Each operation below is labelled **[reads only]**,
**[mutates owner state]** or **[starts inference]**. The agent performed none of the mutating or
inference operations.

### Identities

- **Client:** draft PR #29, task branch
  `task/issue28-compact-recovery`, original base `1e0c26b51ee4d88db3f93ef02468d8ac5228cf81`.
- **Server:** draft PR [cozuya/coldharvest#39](https://github.com/cozuya/coldharvest/pull/39), same
  branch name, original base `170364a548907c3761ff2ef7c427bc30aeecc07d`.
- **Final heads:** the final commit and tree for each repository are recorded in the B09 issue receipt
  and the PR bodies. Qualify exactly those revisions.
- **Contract:** go-v1.6 artifact SHA-256
  `7509d18baa24c53b6ea9308fbc8f143724a13c705f83d0b6df5b33ac2c15d0bc` (278,051 bytes), from server
  commit `8218e996…`. Earlier contract artifacts are unchanged.
- **Server migration:** `0009-compact-recovery`, checksum `8715293fb83062091e18071068020020157886a85d0493b337ede3d6b87279fe`.
  It is additive and does no backfill. Migrations 0001–0008 are unchanged.
- **Policy:** `coldharvest.local-models.v5` is a new model-policy identity. It is staged in code and
  is not published or activated by this update.

### Owner sequence

1. Review both draft PRs. **[reads only]**
2. Qualify the **exact final PR heads** before merging, using the matrix in the B07 section and clean
   isolated checkouts. **[reads only]** It uses disposable services only. The client's coupled suites
   accept only the server commit pinned as `COUPLED_SERVER_COMMIT` in
   `test/helpers/coupled-server.mts`, which is the final server PR head.
3. Merge both PRs. **[mutates owner state]** This is the owner's decision. Afterwards, confirm that
   each merged main tree equals its qualified head's tree (`git rev-parse <commit>^{tree}`). A merge
   or squash commit is a new commit that the pin does not accept. If the trees differ, for example
   because main moved, the merged pair needs a reviewed pin update and re-qualification.
4. On the server, follow its own handoff in
   [`docs/compact-recovery.md` at the pinned server commit](https://github.com/cozuya/coldharvest/blob/0897ff65d88d7be113c13c4112124f0e6c221bec/docs/compact-recovery.md#operator-handoff).
   It covers saving the active `models` policy; freezing writers and backing up, including the
   artifact root; the dry-run that checks every pending migration (0007–0009 on a database still at
   0006) and its checksums; staging each policy kind with explicit `--check` and `--stage` commands;
   and the separate activation and rollback steps. These are server-repository documents, not this
   client's `next-version-client-operator.md`. **[mutates owner state]**
5. Install the go-v1.6 client while v5 is still staged. The owner then activates v5 as a separate
   approval. Activation refuses new starts from older clients, and pinned older plans keep resuming
   under their own revisions. **[mutates owner state]**
6. Hand the identities to the original planning session, which prepares the follow-up attempts
   described below. **[reads only]**
7. The owner starts the next research attempts. **[starts inference]**

### Safe recovery and export

- `coldharvest sync` transfers retained receipts and evidence and rebuilds the workspace,
  including the `recovered/` and `captured/` folders and their status files. It never calls a
  provider. **[reads only for providers; writes the local workspace and archive]**
- `coldharvest resume` is **not** provider-free. It reconciles the account's latest invocation and
  never blindly redispatches unknown work. But when that invocation still has runnable tasks, or a
  proven pre-submission capacity rejection, it continues them and makes provider calls. Run it only
  when new research is authorized. **[mutates owner state; can start inference]** For evidence-only
  recovery, use `coldharvest sync`. Abandoning unknown work requires an explicit per-execution
  confirmation and grants no new solve.
- The three November 3 experiments remain paused (`dispatch_unknown`) under their own pinned plans
  and services. This update does not edit, settle or relaunch them. Invocation 10 and historical
  problems 19/20 stay readable and are never redispatched.
- Test hosts may retain an empty, mode-0300 `/tmp/coldharvest-<uid>-status` directory. It is
  harmless and is never read by a later run.

## go-v1.8 native computation file budget (#46 Amendment 1)

go-v1.8 plans pin `execution-profile-v5`. Its native computation solves (subscription routes only) use the limits
the v7 model policy chose, within the contract ceilings. Older pinned plans (128/256 files) and their receipts keep
their exact limits, record formats, status formats and traversal bounds.

- **Live limit:** `maxFiles` monitored live files (2,048 by default) across every command-writable tree, counted as
  above. The 2,049th file stops the attempt (`computation_budget`), on Codex and Claude Code alike.
- **Traversal:** the walk may visit 8,192 entries, directories included, so a directory-heavy tree under the live limit
  is measured rather than abandoned. Copying and removing a Claude Code runtime tree after the run uses the same bound
  (with up to 600 s). Earlier profiles keep 4,096. Each live inventory is still bounded by its 5 s timeout and by the
  existing depth and name bounds.
- **Salvage capture:** after the stop, up to `salvageFiles` files (4,096) within `retainedBytes` (2 GiB) are retained,
  research before runtime. More files are `fileLimit` omissions, and a file that would exceed the aggregate is a
  `sizeLimit` omission. Per-file 4 MiB is unchanged. Salvage records evidence of what existed at the stop; it never
  permits running past the live limit, and an over-limit execution never becomes a result.
- **Formats:** the private record is `coldharvest-computation-record-v3`, published as `computation-log-v3` (up to
  4,096 entries, 64 MiB). Within one log, identical captured bytes share one uploaded artifact, and each entry keeps
  its own path. The private archive stores identical bytes once, since its record names every file and hash.
  Receiptless recovery uses the same salvage bounds (`salvageFiles`, and `retainedBytes` independently of the live
  scratch allowance). A failed directory sync after capture is a recorded gap, never a discarded capture.
- **Status:** status samples are `task-budget-v2` with the reserves of the live limit (checkpoint at ⌊¾·limit⌋, stop
  from limit − 256: 1,536 and 1,792 at 2,048). The advice is at least what the reserves require, even for an
  incomplete inventory. The model-visible status file is `coldharvest-budget-status-v2` and states the same reserves.
  These are advice, never enforcement or extra allowance.
- **Guidance:** the server-owned evidence guidance is part of the acknowledged solve input (its `capability`
  component). Before any provider call the client verifies that a v5 computation solve's input carries it with exactly
  the reserves of the pinned limit, and refuses the solve otherwise (`INVALID_RESPONSE`). At solve start the operator
  sees the live limit, the reserves, the salvage bounds and that this check runs before any provider call; the line
  never claims the check already passed. The guidance is advice delivered to the model, never proof that the model read
  or followed it.
- **Coupled gates:** the paired tests (`test/coupled/compact-lifecycle.test.mts`) cover:
  - FB3: stop advice past 1,792, with the report still completing within the reserve;
  - FB4: thousands of records in reused ledgers and ~3 MiB shards, including a truncated chunk and UNKNOWN coverage;
  - FB6: salvage at 4,096 with omissions;
  - FB7: one lane's limit stop keeps the other lane's result across a lost ACK, a restart and repeated syncs;
  - live overruns on Codex and Claude Code.
- **Known limit (named follow-up "salvage upload scaling"):** each distinct retained file is one evidence upload, and
  each upload journals several fsynced transactions on the account journal, whose cost grows with the invocation's
  upload list. Measured on the coupled harness, the first uploads take about 0.16 s each, slowing to about 0.5 s by
  500 uploads. A salvage capture of thousands of *distinct* files would therefore take a long time to transfer before
  the failure receipt. Identical files (locks, empty caches) share one upload. Batched or streamed upload journaling
  belongs to the deferred artifact-store follow-up.

## go-v1.9 native computation command allowance (#48, client #32)

go-v1.9 plans pin `execution-profile-v6`: the v5 profile (the file budget above, unchanged) with a native computation
command allowance. New plans from the server's `coldharvest.local-models.v8` policy select 400 commands; the contract
admits at most 400. go-v1.8 and older plans keep their pinned allowance (200), record formats, status formats and log
capacity, and they resume under their own revision.

- **Allowance:** every command start counts (each `exec_command` or Bash call, and each nonempty input write to a
  running command). The 401st start stops the attempt (`computation_budget`, budget `commands`), on Codex and Claude
  Code alike. An empty poll of a running command is not a start.
- **Salvage:** starts past the allowance (for example in parallel before the stop is observed) stay as truthful
  overrun evidence. The private record is `coldharvest-computation-record-v4`, published as `computation-log-v4` with
  up to 512 command records (80 MiB). Starts beyond 512 are counted as omitted, never silently dropped, and the
  receipt's command count states every start.
- **Status:** samples are `task-budget-v3`: the `task-budget-v2` fields plus the command allowance, the observed
  command starts (a lower bound), the remaining allowance and its reserves. The checkpoint is at ⌊¾·allowance⌋ and the
  stop at allowance − 40 (300 and 360 at 400), so 40 starts stay free for the final report and compact result. Up to
  an allowance of 160 the stop equals the checkpoint. Small allowances use the same frozen formula (#54): 1 advises
  stop from the first sample, keeping its one start for the final report; 2 and 3 stop at 1 and 2. The
  advice is at least what both the file and the command reserves require. The model-visible status file is
  `coldharvest-budget-status-v3`. These are advice, never enforcement, extra allowance or a reset.
- **Guidance:** besides the file-budget guidance, a v6 computation solve's acknowledged input must carry the server's
  command-allowance guidance with exactly the reserves of the pinned allowance, and its round-trip guidance (how to
  wait for long-running work and how to read results back). The client checks both before any provider call and
  refuses the solve otherwise (`INVALID_RESPONSE`). They are advice delivered to the model, never proof that the model
  read or followed them.
- **Provider-request accounting:** a v6 native subscription receipt states the aggregate of the private usage ledger
  (`usage-ledger-v1`: counts, disjoint token totals, the harness aggregate, and the accounting state with its reasons)
  beside its control evidence. It never carries response identities, prompts or reasoning text. When nothing was
  submitted it states `unavailable` (`no_responses`) rather than zero. Older receipts keep their own shape.
- **Tests:** `test/go-v1.9-adoption.test.mts` covers the selected allowance, the boundary overrun at 401, truthful
  salvage, old-plan decoding at 200 and the finalization headroom.

## Later one-off follow-up attempts (not implemented here)

The original planning session may later prepare new, explicitly authorized one-off attempts for
Erdős #963, #475 and #509, building on the recovered work. These are new attempts. They do not
reopen completed slots or retry blindly. Historical statuses, deadlines, allowances and receipts
stay intact. Old unknown work is settled separately, through the audited path and only with
explicit confirmation, with no database resets or fabricated receipts.

Each follow-up needs a problem-specific input manifest with:

- the exact same target statements and quantifiers, and the exact problem versions;
- explicit lineage to the prior run: invocation, workflow, task and execution identities, and the
  provider route and revision of each lane;
- checksummed scientific artifacts from the recovery copies, including paths, SHA-256 and byte
  lengths, labelled with their original classification: accepted partial result, or recovered
  unaccepted evidence;
- known gaps, failed approaches and finite-computation coverage, stated plainly. This includes
  **incomplete p = 41 coverage** and **unfinished Claude exploration on #963**. Neither may be
  presented as a finished proof or a completed computation;
- current novelty standing, with a fresh reassessment as the existing gate requires. Historical
  source reviews do not stay fresh forever. The existing one-off difficulty exception applies only
  to each exact target.

The dossier may include both vendors' prior scientific work, with attribution and its unreviewed
status. Follow-ups must be labelled as building on prior work, not as fresh independent
discoveries. Keep each new vendor context separate, and allow no cross-sharing between lanes while
they run. Private prompts, credentials and unrelated raw transcripts never enter the scientific
dossier.

This update adds none of the following: generalized targeting or import, an optional second solve
round, automatic continuation, prior-work sharing in ordinary first attempts, or automatic critique
of partial progress. It does not prepare or edit the live experiment checkouts, import their data
into tasks, or start any research.
