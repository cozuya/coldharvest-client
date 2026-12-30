# Native subscription executors

`go` and latest-only `resume` use these executors. The workflow journals and centrally acknowledges
the exact prepared private input before granting dispatch and calling the provider. The
executors never select another provider or funding route, install tools, read native tokens or
rewrite the participant's global configuration.

## Interface evidence

Native harness versions are **recorded, not gated** ([version policy](native-compatibility.md#version-policy-client-15-c01)).
Any installed Codex or Claude Code may run; the behaviour checks below protect each task and name the
missing or mismatched control/capability with the observed version. Interface evidence so far covers
`codex-cli` 0.163.0/0.164.0/0.165.0 and Claude Code 2.1.284/2.1.293/2.1.312 (synthetic fixtures,
offline schemas and non-inference probes); none is a live research qualification.
The original 0.163.0/Claude evidence dates to 2026-10-23; the 0.164.0 schemas and non-inference
handshake were inspected on 2026-10-28. That check verified all 56 imposed configuration controls, ChatGPT account type, the model
catalog, and an ephemeral Luna/low thread with zero turns. Neither check establishes live research
qualification. See [version evidence and profile prerequisites](native-compatibility.md).

| Adapter | Official interface | Local capability and boundary |
| --- | --- | --- |
| OpenAI subscription | Codex app-server over stdio JSON-RPC | Native ChatGPT account required; fresh ephemeral thread, pinned model/effort, structured output, direct native web retrieval for new profiles. |
| Anthropic subscription | Claude Code print/stream-json | Native `claude.ai` account required; fresh session, no session persistence, pinned requested model/effort, structured output, optional WebSearch/WebFetch. Effective effort is unknown when the native stream does not expose it. |

Codex exposes initialization, account identity, thread/turn operations and model-reroute events in
its [official app-server interface](https://learn.chatgpt.com/docs/app-server). Per-call controls
come from the [configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)
and the versioned [0.163.0 configuration schema](https://raw.githubusercontent.com/openai/codex/rust-v0.163.0/codex-rs/core/config.schema.json).
The client reads effective configuration without starting a thread, derives disabling overrides
for inherited MCP/plugin entries, then checks the effective controls before inference. It refuses
an overridden native provider endpoint or unverified isolation. The exact official ChatGPT default
`https://chatgpt.com/backend-api/` is accepted when exposed by config readback; alternate origins,
paths, credentials or query strings are rejected. Host tool/approval requests are
not accepted. Log, trace and metrics exporters are disabled per call, alongside prompt/response
logging and analytics, so inherited telemetry cannot export private inputs. Codex's CLI splits
override keys on literal dots: inherited MCP/plugin names outside letters, digits, `_@/-` fail
preparation explicitly because their disabling override cannot be represented safely.
Retrieval tasks require effective live search and permission from `configRequirements/read`'s
managed search-mode list. A disabled, cached-only or empty allowlist stops before thread creation.
Preparation and dispatch both check the paginated `model/list` catalog for the exact model, requested
effort and text input support. A config echo alone is insufficient. Discovery is bounded to ten pages
of at most 100 models within the existing probe/task deadline; malformed or repeating pages fail
closed. Upgrade suggestions never select another model. The version reported at initialization is
recorded beside the binary probe; a difference is provenance, not a failure. Catalog/config/account replies stay outside research
capture, and no account usage, balance or inference request is part of discovery.

Claude's [print interface](https://code.claude.com/docs/en/headless) and
[CLI reference](https://code.claude.com/docs/en/cli-reference) document the stream, schema, prompt
file, safe/restricted mode and permission controls used here. `--bare` is excluded because it
disables native subscription authentication. Non-computation roles omit shell, agent and filesystem
tools; files are returned as bounded structured text. An enabled go-v1.4 solve additionally gets
sandboxed Bash, with its outputs/files retained under the computation limits. Safe mode disables
personal/project customizations outside that solve path; managed policy still applies.

A go-v2 subscription execution offers the CH-owned `submit` tool (#57 R6) and therefore runs **without**
`--safe-mode`: safe mode disables every MCP server, including the one named on the command line (#50 S0).
What keeps personal and project customizations out of such an execution is then, explicitly:
`--restricted`; `--setting-sources ''` (no user, project or local settings); `--settings` with
`disableAllHooks: true` and `autoMemoryEnabled: false`; `--strict-mcp-config` with a configuration that names
only the CH server; `--disable-slash-commands`; `--permission-mode dontAsk` with `--permission-prompts none`;
and `--tools`/`--allowedTools` naming only the role's tools and `mcp__ch__submit`. The client checks what
the harness then reports: any tool in the init inventory beyond those, or any MCP server other than `ch`,
stops the task. #50 S0 observed on Claude Code 2.1.321 that a project `CLAUDE.md` and a project skill placed
in the working directory were not loaded under this launch (prompt tokens unchanged), and that dropping safe
mode added one entry to the init `agents` list while no Agent tool was offered. That is live evidence for
that version only; the route check of the first live gate repeats it. Executions that do not offer `submit`
(go-v1, and the sandbox startup check) keep `--safe-mode`.

**What a running session is told (#147).** The budget text gives a session its guidance values (tool calls, searches,
page fetches, tokens, sandbox commands, live files) and promises to tell it once when it crosses one. The client keeps
that promise (`src/providers/solver-notices.ts`) for every go-v2 session with tools, marked `launch.notices` in its
request. Codex takes the notice as `turn/steer`. Claude Code takes it as a further user message on its input, so such a
session runs with `--input-format stream-json` on every platform and its input stays open until its result frame; hooks
stay disabled.

A notice goes out only while a tool call runs whose result the model must answer: a sandbox command, a search or a page
fetch of Claude Code, and on Codex a command, a `web.run` call or a search inside an `exec` cell. It is then read with
that result. Sent after the last answer it would start another turn. So a crossing after the last such call, or in a
Codex session whose searches are the provider's own, is recorded and not told. The receipt keeps each text the harness
took and whether a new response followed (`launch.notices`), and the observation's crossing then says `warned: true`.
Research tool calls are counted as the observation counts them, without the harness's own calls. The number of requests
is not told: the record counts the turns ColdHarvest issues there. A session prepared before this existed carries no
mark, runs as it was prepared, and is neither told nor stopped.

The open input holds nothing up. Claude Code's input is closed at its result frame or at a refusal, and a harness
that stays 15 seconds after its result frame is ended. When anything was said, the client ends the harness at
the result frame and reads no answer after it; what the harness still wrote stays in the capture and counts as usage. A notice that finds the input closed is lost and stops nothing.

A guidance value never stops work. One thing does: a run of sandbox commands that do nothing (`true`, `:`, an empty
script or a comment) and succeed. After 10 in a row the session is told; the 41st stops it (`computation_budget`, with
`launch.emptyCommandStop` and no crossed limit in its observation), and its files are kept like those of any other
stopped solve. Any other command, search, page fetch or submission starts the count again. A command that waits, fails
or repeats is work.

The [model configuration reference](https://code.claude.com/docs/en/model-config) documents
`switchModelsOnFlag: false`: an unattended flagged request refuses instead of switching. The
per-call `availableModels` list contains the requested model. Its matching is prefix-based;
`availableModelsMatch: exact` is managed-only and is **not** falsely supplied through `--settings`.
Reported model changes stop the executor immediately. No prompt rewrite, alternate-model tool
approval or vendor retry follows a refusal. Undisclosed substitution and provider-internal work
before an exposed event cannot be claimed detectable or reversible. Managed restrictions remain
in force and may cause a setup/capability stop.
Codex's transient safety-buffering status with the same model is not a rollback; an offered
`fasterModel` is never selected. An explicit reroute or changed effective model still stops work.

Claude's aggregate model usage includes native helper/internal calls. It is retained separately
from the primary identity observed in init/assistant/stream frames. A helper's accounting entry
alone does not establish solver substitution. Native retrieval may involve vendor-managed helpers;
ColdHarvest cannot pin or assign an exact role to every undisclosed helper. The private native
stream and exposed aggregate usage retain the available evidence.
Fractional or unsafe-integer usage numbers, including `costUSD`, become decimal strings in the
integer-only archive representation. Original native usage bytes remain in the private stream.

The [environment reference](https://code.claude.com/docs/en/env-vars) documents native update and
retry controls. Child environments retain native account locations while excluding API keys,
endpoint/billing overrides and shell/Node startup injections. Automatic updates are disabled;
standard proxy and CA certificate settings remain available for native connectivity.
Claude telemetry, error reporting and nonessential traffic are disabled per call; participant
privacy opt-outs are never removed in order to enable that traffic.
Claude API retries are zero and structured-output attempts are one. Codex's unbounded retry
feature is disabled; its native transport still owns bounded internal connection retries. Up to
eight declared same-turn transport/rate retry notifications are allowed within the deadline;
policy, authentication and allowance failures still stop immediately.
There is no usage, reset-time, balance or credit query.

The pinned vendor [SDK stream types](https://unpkg.com/@anthropic-ai/claude-agent-sdk@0.3.284/sdk.d.ts)
define typed assistant errors, refusal/fallback events and passive rate-limit notifications.
Authentication errors with synthetic model names remain authentication failures. A reported
native retry stops the task; a passive allowance warning does not veto it. A rejected allowance
event stops work without a balance query or automatic funding switch.

Scout, quick-screen and novelty require a completed native lookup, in addition to a valid
structured answer. Codex uses the bound `item/completed` web-search event; a started item or
failed turn is insufficient. Claude requires a non-error `tool_result` bound to an observed
WebSearch/WebFetch call in the same session. Empty completed search results are valid retrieval;
model-supplied citations alone are not. Incomplete lookups or missing successful retrieval veto
scientific completion while preserving the returned answer and private stream for recovery.

## Profile controls

A new-profile workflow validates its entire pinned role plan before preparing fresh provider work.
The prior-resolution screen uses the exact server model/effort and the approved 20-minute deadline,
16 searches, 20 fetches and observed output-or-reasoning cutoff of 4,096 tokens. Frontier roles retain
100 calls and 90 minutes. Native thinking remains provider controlled; a profile requesting disabled
thinking or a hard provider token cap is rejected. See [accounting and version limitations](native-compatibility.md#native-profile-implementation-evidence-c03).
Original, continuation and dispatch acknowledgments bind the canonical complete profile digest.
New starts and takeovers advertise go-v1.4; saved start requests replay unchanged. Both native adapters
can run a computation-enabled solve in their own sandbox and scratch directory (client #15 C03/C04; see
[Codex](native-compatibility.md#codex-sandboxed-solve-computation-client-15-c03) and
[Claude Code](native-compatibility.md#claude-code-sandboxed-solve-computation-client-15-c04)); their
commands, outputs and produced files are captured, bounded and uploaded with the computation log
(C05; see [computation evidence](native-compatibility.md#computation-evidence-budgets-and-accounting-client-15-c05)).

## Evidence, limits and recovery

`prepare` writes the exact supplied system/user text and output schema into private owned storage.
An exclusive preparation claim permits retrying an identical request after a native setup failure, before
a prepared/dispatch receipt exists. Changed or corrupt requests are not overwritten. A crashed
claim or interrupted local file write is reconciled by `resume`. A provably undispatched incomplete
preparation is preserved separately; unknown work is never discarded or blindly repeated.
`dispatch` requires unchanged prepared bytes and exclusively creates a durable dispatch marker
before launching a native task. Each execution gets its own directory, with no other initial
solver's files. Returned file paths reject traversal, hidden control directories, agent instruction
files and portable case collisions. Task stdout and Claude stderr remain private because native
events can echo inputs. Codex capture starts only after the configuration/auth handshake, and
its diagnostic stderr is excluded: both can contain unrelated native configuration credentials.
Capture files must open before task input is submitted. A split preflight notification finishes
before Codex enables capture, without recording configuration response bytes.
UI events contain only identities and bounded status, never raw provider prose.
Cancellation or a failed initial notification before any native process starts records a known
rejection when storage is available. Required retrieval capability is checked before native probes.
Before new native work, cached input must match this client's derivation of its schema, model parameters
and fixed native controls. A mismatch records a known pre-execution rejection without native probes;
restore the compatible client configuration before resuming that task. Each prepared input records the
harness version observed at preparation. A different version at dispatch (for example, another project's
concurrent install) is recorded in the journal and private `harness.json` evidence, not treated as failure.
An upgrade does not rewrite an already acknowledged input, and an unknown dispatch stays unknown.
Already-recorded terminal
outcomes remain readable for transfer without requiring the current adapter to redispatch them.
Native instruction-file variants and file/directory ancestor collisions are also rejected.
Wire schemas use disjoint `anyOf` and single-value enums, following the supported
[structured-output subset](https://developers.openai.com/api/docs/guides/structured-outputs#supported-schemas);
the pinned contract's full semantic checks still validate every returned result locally.

The default task deadline is 90 minutes (5,400,000 ms); each native probe is bounded at 15 seconds. A stream is
limited to 64 MiB, an event to 33 MiB (including escaped research), returned structured research to 16 MiB/128 files, tool calls
to 100 per task. Claude's derived `--max-turns` is 101, allowing a final answer after the
retrieval budget; structured-output/internal completion tools do not consume the retrieval budget.
Codex counts unique retrieval call IDs, so raw/start/completion notifications do not double-charge. New profiles use direct native web.run arguments and its bound lifecycle, except on a model with its own reserved `web.run` (`gpt-6.2-astra`, client #42), which keeps the built-in search: each `webSearch` item's completed action is its category (`search`; `other`, `openPage` or `findInPage` a page read; anything else unclassified), and only a completion carrying `results` is a success. Historical hosted calls retain their original status evidence.
The client stops when it observes retrieval call 101, preserving the capture and uncertain state;
this cannot undo provider-side work that occurred before the event arrived. These limits are
independent of the workflow's three-candidate-cycle allowance. Tool-call exhaustion, task timeout
and output-size/provider-output limits have distinct stop messages. Native turn exhaustion is
also reported separately: a Claude model turn need not contain a retrieval call. The service's
observation list remains within its pinned 100-entry cap, while the overflowing 101st event stays
in the full private capture; a tool-limit failure can therefore be archived and acknowledged. Legacy `output_limit` receipts
remain readable with their original classification; they are not retrospectively relabeled.
Backend request timeouts, probes, heartbeat/lease intervals and cancellation cleanup deadlines
are unchanged. Streaming deltas share the byte/time limits without an independent event-count ceiling.
Reaching a stream bound stops work and retains the captured
prefix; subsequent bytes can be cut off. It is not a completed research result. POSIX process groups receive TERM, then KILL, and descendants
are settled even if they close output descriptors. A separate supervisor watches a private IPC
connection and kills its process group when the client dies, including SIGKILL. Native output
pipes are inherited directly, so the client can still drain buffered output after native exit.
Draining remains bounded to one second after shutdown begins; a forced cutoff is a failure.
An error the harness states that ends its exchange (a Claude Code error frame, assistant or standalone; a Codex
`error` that says it will not be retried) is the run's failure at once; later frames are drained as after any stop, and nothing more is written to the
harness. It then has up to three seconds to write its own end (the `result` frame or the completed turn, with its
usage) before it is signalled, and a run that reads that end stops it then (#179 W8j): stopping at once could cut the
frame off, so a busy host lost the run's terminal usage from the retained capture. A run with no drain reader for that
end (one without a compact profile) is signalled at once. So is every stop the client decides on: a budget stop, a
capability stop, and a refusal that a verification, novelty-check, publication or helper role stops at, except one
Codex says it will not retry. That one has ended the turn, so its completed turn is waited for like any other.
After all output pipes close, flushing captured bytes to disk is not subject to that pipe-drain timer.
Group termination covers descendants that remain in the owned POSIX group, not independent
daemons that detach themselves. Their inherited pipes cannot hold the client open indefinitely.
On macOS, a group whose members are already exiting answers a kill with EPERM rather than ESRCH;
teardown rechecks the group after its leader closes and reports a failure only if the refusal
persists. Windows-native process isolation is unfinished and fails closed; this implementation is
fixture-tested on Linux/WSL and macOS. [Ordinary CI](ci.md) selects either owner runner;
a pass records only that runner's OS, with existing platform skips.
Notification delivery gets an abort signal and a deadline of at most 15 seconds (or the shorter
task deadline). A stalled sink cannot hold shutdown indefinitely. Partial captures are synced on
failure paths; a failed capture flush prevents a durable outcome receipt claiming recovery.
Invalid protocol events stop interpretation while bounded raw capture continues through shutdown.
Ill-formed Unicode is classified as invalid provider output before writing a recovery receipt.
Callbacks are notified in event order but can overlap. The journal serializes durable evidence updates,
and the terminal has one owner that serializes status and durable writes.

Preparation returns prompt text, and solve output carries a null snapshot reference. The workflow
uploads the actual bytes and binds authoritative artifact/snapshot identities. Other role shapes
derive from the pinned server contract, including exact novelty/critique targets and concrete
no-candidate gaps. Missing output is unknown, never a returned mathematical failure.

Only this execution's complete local outcome is recoverable here. Re-reading or redelivering it
does not launch a native process. A dispatch marker without an outcome remains unknown. Neither
ephemeral Codex nor nonpersistent Claude sessions offer provider-side continuation through this
adapter, and `recoverKnown` does not search unrelated native history. Network/disk errors preserve
private files; latest-only recovery reconciles them before starting new work. Workflow coordination
owns central acknowledgment, leases and late output; transfer-only `sync` never constructs an executor.

## Later operator-authorized smoke

This procedure consumes the operator's own native access. It is never part of tests or CI.

1. Confirm the supported native version and authenticate using the provider's own documented
   login outside ColdHarvest. Do not copy a native token into a request file.
2. Prepare one private JSON `ExecutionRequest` matching `src/providers/types.ts`: a fresh UUID,
   a valid task with the intended explicit native model/effort, and short synthetic system/user
   text that asks for the corresponding structured output. Use harmless known public material
   for a retrieval check, not an open research problem. Keep its parent directory 0700 and file
   0600. The output schema is supplied by the adapter. No private research template belongs in Git.
3. Explicitly run from this source checkout, using new private state storage:

   ```sh
   node scripts/native-smoke.mts --authorize-native-usage --request /private/smoke-request.json --state /private/new-smoke-directory
   ```

4. The driver permits one logical task and a 60-second inference deadline. Record commit, native
   version, requested/effective identities, observed retrieval, returned bytes and outcome. Retain
   raw artifacts privately; publish only a redacted receipt. A STOP is a real failed/incomplete
   smoke. Do not retry an ambiguous task merely to obtain PASS.
5. Repeat separately for the other native adapter only if authorized. This source-only adapter
   smoke does not establish installed-client/server/Mongo workflow qualification or mathematics.

No live adapter smoke has been executed for this milestone. Installed-client coupled qualification
uses deterministic executables with these interface shapes and a real isolated backend/database.

The routine status calls novelty a **prior-resolution screen**. Its normalized
observation exposes only recognized effort values; unexpected provider metadata
stays in the private capture and identity receipt. Delivery applies this rule to
older saved outcomes too, withholds an unrecognized effective model and suppresses
request/session IDs containing the private input. Numeric usage is displayed as
measured or unavailable. Dated search-action API-equivalent estimates are separate
from subscription charges; see [accounting](api-providers.md#dated-api-equivalent-estimates).
Use the [parallel native operator handoff](next-version-client-operator.md) for the exact
package, every-role metadata readiness and separately authorized go-v1.4 workflow. The earlier
[OpenAI-only handoff](prior-resolution-client-operator.md) remains historical.

Before scouting, the workflow checks every enabled role profile. Successful checks are cached
by exact profile within that execution driver, including simultaneous callers. Recovery of a
go-v1.4 solve or critique checks only that task's role, so an unavailable computation sandbox
does not block a read-only critique. Known outcomes and transfer-only sync require no probes.


New Codex profile inputs use the [C08 runtime controls](native-compatibility.md#codex-model-selected-runtime-repair-c08).
Those controls handle model-selected code mode and disable agents independently of the older
feature flags. Web searches and page-reading calls (open/find/click/PDF screenshot) remain separate; combining their categories
in one native call stops explicitly. Metadata readiness proves configuration/model compatibility,
not a live retrieval result. Previously dispatched unknown invocations retain their original
input and execution state after a client upgrade.
