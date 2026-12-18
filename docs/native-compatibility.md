# Native compatibility and profile prerequisites

This records interface evidence for client #11,
not live model qualification. Both native executors consume role profiles. The immutable go-v1.4
package is now pinned and advertised (client #15 C02); go-v1.3 `execution-profile-v1` profiles keep
their frozen shape, and go-v1.4 `execution-profile-v2` profiles add solve-only computation.

## Version policy (client #15 C01)

Per the owner's 2026-10-29 decision ([server #23 §1.1](https://github.com/cozuya/coldharvest/issues/23)),
native harness versions are **recorded, not gated**. The exact-version allowlists and the
"prepared version must equal dispatch version" checks for Codex and Claude Code are removed; any
installed version may run. The client/server go-v1.x contract negotiation stays strict.

- **Behaviour checks remain** and are what protect a task: config readback of every requested control,
  model/effort catalog discovery, managed web-search permission, thread sandbox/approval/instruction
  echo, raw retrieval-event opt-in, Claude init tool inventory and model echo, and stop on unknown events.
  A failure is `unsupported_capability` and names the missing or mismatched control or capability plus
  the observed version, for example `Codex 0.163.0: missing or mismatched config control
  features.standalone_web_search`. It fails before any thread or turn where the harness exposes the
  control in metadata; thread-start controls fail before the turn. A JSON-RPC method-not-found reply
  from an older app-server names the method (`app-server config/read`) instead of looking like a
  network failure. Dispatch-time and event-driven failures (an unknown item type, an unexpected tool,
  a missing raw retrieval status) keep the same detail in the local outcome receipt (never sent
  centrally) and print a `Capability check: …` line. Details use fixed labels only; provider-supplied
  tool or item names stay in the private capture.
- **Claude Code launch flags:** before the auth probe, the offline `--help` output must define every
  launch flag the client passes on an option line (a mention in another option's text does not count) (verified on real 2.1.284 and 2.1.312). `--max-turns` and
  `--system-prompt-file` are documented but hidden from `--help`, and `--version` short-circuits option
  parsing, so they cannot be checked offline; a CLI rejecting them after input is written leaves an
  `unknown` outcome that is never redispatched (documented gap). Missing frames are never treated as
  proof that no provider call occurred.
- **Raw retrieval events:** config readback echoes unknown keys (verified on real 0.163.0/0.164.0/0.165.0),
  so profiled Codex retrieval also asks the harness to describe its own experimental protocol offline
  (`codex app-server generate-json-schema --experimental`, no account, network or model) and requires
  the `experimentalRawEvents` thread field and the raw response-item notification before any thread.
  Real 0.163.0, 0.164.0 and 0.165.0 all advertise both (identical notification schema). Every feature
  flag the client turns on (`standalone_web_search` for profiles, `skip_host_skill_discovery` for every
  launch) must appear in the harness's offline `codex features list` inventory; disabling a feature the harness lacks is already
  satisfied. Both checks repeat at dispatch, so a harness replaced after preparation is checked before
  its thread starts. Remaining non-feature controls (agent, tool and code-mode namespace settings)
  are verified by readback/origin only; a harness that ignores them is stopped by the event-surface
  checks after the turn starts, as an `unknown` outcome that is never redispatched (documented gap).
- **Unrecognized version output** (not `codex-cli <version>` / `<version> (Claude Code)`) or a failed
  version probe is a named capability error, not `unsupported_version`.
- **Provenance:** each dispatch records the harness command, resolved executable path, probed version,
  the version at preparation and (Codex) the version reported at initialization in the journal
  execution record and a best-effort private `harness.json` copy (its failure never fails a task). A harness swapped mid-invocation, such as
  the 2026-10-29 concurrent `npm install --global @openai/codex@0.163.0`, is recorded and the run continues.
- **Reported version:** the execution observation sent to the server carries the harness version that
  actually ran (the running app-server's own report when available, else the `--version` probe); older
  receipts (from the version-gated client) report their prepared version.
- **Inputs stay truthful:** the prepared input keeps the version under which it was acknowledged; old
  inputs and their hashes are unchanged. Legacy receipts with `unsupported_version` remain readable,
  and recovery of a durable outcome never relaunches a task.
- **Pause reason:** a native capability, legacy version or missing-binary stop pauses the workflow, and
  reports the task failure, with the contract's `unsupported_capability` reason instead of
  `network_uncertain`/`provider_failure`.
- **Model support** (for example `claude-haiku-5-5`) comes from catalog discovery (Codex), the native
  model echo, or a definitive rejection before execution — never a minimum version.

Non-inference evidence, 2026-10-29: the owner's installed `codex-cli` 0.163.0 (global) and 0.164.0
(app-server cache) plus a disposable 0.165.0 ran through this preparation path with an isolated
synthetic home and no credentials. Each passed version parsing and app-server initialization, then
stopped at the expected authentication check. No thread, turn, model or quota request was made.
Synthetic fixtures cover older, newer, pre-release and unknown versions, a missing runtime control,
a harness rejecting raw retrieval events, a mid-invocation swap and legacy receipts. Earlier version-specific
evidence below is retained for history.

## Codex sandboxed solve computation (client #15 C03)

Only a computation-enabled go-v1.4 **solve** on a native Codex subscription route computes. Every
other role keeps the read-only sandbox mode, no shell and the existing checks; an exec call from any
other role stops with `command execution for this role`. Native sandbox computation (both harnesses)
is verified on Linux/WSL2 only; on other platforms a computation profile stops before provider work
(`native sandbox computation on this platform (Linux only)`).

- **Scratch.** Each such solve gets a fresh private directory `<invocation>/scratch/<execution>/`
  (mode 0700), created after the exclusive dispatch marker and never reused. It is the thread and
  config cwd; `TMPDIR` is `scratch/tmp`, so Codex's own sandbox helper files and command temporaries
  stay there. The private evidence directory is separate. Scratch is retained after the run; see
  [computation evidence](#computation-evidence-budgets-and-accounting-client-15-c05).
- **Permission profile.** The client launches a named profile `coldharvest_solve` instead of a sandbox
  mode (Codex refuses both together): the filesystem root read-only, the solve's scratch writable,
  network disabled, and these locations denied: this invocation's evidence and all scratch (including
  the other lane's), every Claude Code lane's short runtime directory (`/tmp/coldharvest-<uid>`), the
  ColdHarvest state and config roots, `CODEX_HOME` and `~/.codex`, the Claude
  Code configuration (`CLAUDE_CONFIG_DIR`, `~/.claude`, `~/.claude.json`), and common credential
  stores (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.docker`, `~/.kube`, `~/.netrc`,
  `~/.git-credentials`, `~/.npmrc`, `~/.pypirc`; GitHub CLI at `GH_CONFIG_DIR`,
  `$XDG_CONFIG_HOME/gh` and `~/.config/gh`; gcloud at `CLOUDSDK_CONFIG` and `~/.config/gcloud`). It
  turns on only `shell_tool`, refuses login shells, passes commands only core variables, and keeps
  approvals `never`; the real harness rejects escalated-permission requests under that policy. The
  direct `functions` namespace makes each command an observable raw item.
- **Binding.** The acknowledged input binds the profile as tokens (`<scratch>`, `<state>`,
  `<codex-home>`, …), plus `localTools: ["native-shell"]` and a `sandbox` identity. Host paths are
  resolved only at launch, so a later container launch can mount the same directories. Inputs
  without computation are byte-for-byte unchanged.
- **Readiness, not versions.** Before any thread: the offline feature list must include `shell_tool`;
  config readback must equal the requested profile exactly (a participant layer merging another
  writable path, a parent profile or a network rule is refused). The effective
  `shell_environment_policy` must add nothing: a participant's own `set` variables (which survive
  `inherit = "core"`), filters, shell profiles or disabled default excludes are refused, because they
  would reach every command. On macOS, a desktop installation may also contribute its browser backend
  list, trusted browser-client hashes and trusted Node REPL paths. For these three settings the client
  supplies fixed empty values. The participant’s filters still apply at thread creation. Other host
  assignments fail the exact readback. The client requires `NODE_DISABLE_COMPILE_CACHE=1`
  (#28 B04), which readback must echo exactly; an `include_only` allowlist, which Codex applies after
  `set`, must keep it or the launch is refused. Then `codex sandbox` runs the client's
  own harmless self-check with the exact binary and generated profile: writing scratch must work, and
  reading or writing evidence, writing beside scratch, writing the shared `/tmp` (C05) and a loopback
  connection must all fail. The
  thread is started with the profile and must echo it (`activePermissionProfile`, legacy
  `workspaceWrite` without network). Preflight, preparation and dispatch each repeat the check;
  a failure before any observed provider metadata is provably uncalled (`rejected_before_execution`).
  A failed thread echo retains its actual model/session metadata and reports `unknown` with
  `providerSubmission: not_submitted`; no turn is written or blindly retried.
- **Events.** Codex reports raw `function_call` commands (`exec_command`, or `write_stdin`
  for a running command) and their outputs. Direct calls can also emit `commandExecution` items;
  nested code-mode calls may not. Raw call IDs supply the accounting, without double counting
  companion items. Commands have their own budget kind and never count as tool or retrieval calls.
  The harness also offers `apply_patch` and MCP resource tools beside the shell; using one stops the
  task. A cutoff stops the native process group, including running sandboxed commands.

Evidence (2026-10-30, synthetic HOME, loopback Responses emulator, fake API key, no inference): the
owner-installed 0.163.0 and disposable 0.164.0, 0.165.0 and 0.166.0 all passed the client's sandbox
self-check as it was then, exact profile readback and thread echo, and ran a loopback-model command that
wrote scratch while evidence, the other lane's scratch and `~/.ssh` stayed unreadable. At that time,
the shared `/tmp` write denial added in C05 had emulator coverage only. The later issue #22 check
below rechecks 0.166.0; a release that leaves `/tmp` writable fails computation readiness closed.

Gaps and limits:

- Read confinement is a deny list, not an allow list: the rest of HOME and system files stay readable.
  Codex re-executes its own binary inside the sandbox, normally from under HOME, so denying all of
  HOME prevents the sandbox from starting (verified on 0.163.0 and 0.166.0). Anything readable can
  enter model output; owner dogfooding accepts this, third-party use needs the later container step.
- Codex deny mounts resolve existing symlinks, including parent components, before nested entries
  are pruned. Masking the canonical target also hides its contents through the original alias;
  bwrap cannot mount tmpfs over the alias itself. A nested link that escapes an already denied
  directory keeps its separate canonical denial. Ordinary missing stores retain their path under
  the resolved parent. Dangling links, loops, unreadable/non-directory ancestors, ambiguous `..`
  spellings, unrepresentable targets and conflicting permissions fail closed. A credential alias
  cannot point into scratch or acquire the intentional scratch re-allow through another parent.
  The tokenized acknowledged input is unchanged; only Codex's launch-time deny paths change.
- An existing canonical denied path inside an already denied parent cannot be mounted by bwrap
  (the sandbox fails to start), so such nested entries are left to their denied parent.
- A symlinked credential store on `/mnt/c` is masked at its target. Other readable Windows files
  under `/mnt/c` remain readable; this deny list is not Windows-drive isolation. Third-party
  container isolation remains outside this owner-only sandbox boundary.
- Other tool-specific credential overrides (for example `AWS_SHARED_CREDENTIALS_FILE`, `DOCKER_CONFIG`,
  `KUBECONFIG`, `GNUPGHOME`) are not followed; only the default locations above are denied.
- The sandbox self-check does not consult Codex exec-policy rules. A participant's own `allow` rules
  (documented as running matching commands outside the sandbox) were tested with a loopback model on
  0.163.0–0.166.0 and stayed confined under this profile and approval `never`; a later harness that
  changed that would not be caught by the self-check.
- CPU and memory are unenforced (see C05 below for the observed limits). Inside the sandbox, Node's
  asynchronous pipe writes can be lost at exit, so the self-check writes its result synchronously.

Issue #22 B02 adds a source-only, explicitly invoked check using the actual installed executable:

```sh
node scripts/check-codex-sandbox.mts --binary /absolute/path/to/codex
```

It uses a fresh synthetic home and credential markers, invokes only `--version` and `codex sandbox`,
and removes its fixtures. On WSL2 with Codex 0.166.0 (2026-11-01), the original synthetic `.aws`
symlink mount failure was reproduced before the repair. After the repair, the maintained readiness
self-check passed scratch writes, evidence read/write denial, sibling and shared `/tmp` write denial,
and loopback network denial. Separate probes could not read credential markers through either alias
or canonical path for directory/file links, a linked parent, kernel `link/..` traversal inside a
symlink target and a nested link escaping a denied parent. HOME itself is a symlink, with scratch
under its state directory, so the native check also verifies the canonical deny/alias write rebind. This is actual native sandbox evidence with synthetic paths; no owner credentials, model
turns or inference are used. It does not replace every-role operator readiness or full qualification.

## Claude Code sandboxed solve computation (client #15 C04)

Only a computation-enabled go-v1.4 **solve** on a native Claude Code subscription route offers `Bash`
(`--tools`/`--allowedTools`), and only under Claude Code's own sandbox. Every other role keeps
`--safe-mode`, `--restricted`, the empty MCP configuration, no subagents and no Bash; Bash offered in
its init inventory or used stops the task (`init tool inventory`, `command execution for this role`).
(go-v2 subscription executions differ in one respect since #57 R6: they name the one CH `submit` server and
run without `--safe-mode`; see "safe mode" in `docs/native-providers.md` for what replaces it.)

- **Settings** (`--settings`, a trusted scope): `sandbox.enabled`, `failIfUnavailable`,
  `allowUnsandboxedCommands: false` (a `dangerouslyDisableSandbox` retry is ignored),
  `autoAllowBashIfSandboxed`, no `excludedCommands`, `network.allowedDomains: []` with
  `strictAllowlist` (every host refused without a prompt), and `filesystem.denyRead` of the whole
  home directory plus the state, config, native and tool homes, this invocation's evidence and all
  scratch, and the shared runtime root. Only the solve's scratch and its own runtime directory are
  re-allowed for reads and writes (`allowRead`/`allowWrite`; Claude Code honours the nested re-allow).
  Read confinement is therefore `home_denied`. Writes into denied regions land in an ephemeral mask and
  never reach the host. Built-in Read/Edit/Write tools run outside the sandbox and stay unavailable.
- **Scratch and runtime.** The cwd is the solve's scratch directory, as for Codex. Claude Code puts
  its proxy sockets under the harness `TMPDIR`, and Unix socket paths are limited to about 108 bytes,
  so `TMPDIR` is a fresh 0700 runtime directory `/tmp/coldharvest-<uid>/r-…`. Commands see
  `$TMPDIR/claude-<uid>` inside it and may leave useful files anywhere in it. After the run the whole
  runtime is copied into the private evidence (as `runtime.partial`, renamed to `runtime/` when
  complete; links copied as links and never followed, sockets and pipes skipped) and only then
  removed. Copied file data, directories and the final rename are flushed before source deletion.
  A failed flush or over-2-GiB copy keeps the runtime in place and records its path in
  `runtime-retained.json`. Runtime directories are named after their execution (`r-<id prefix>-…`). A long `TMPDIR` would not stop Claude Code from starting: every command would fail with
  "Sandbox is required but failed to initialize" after the model request.
- **Binding.** The acknowledged input binds the settings as tokens (`<home>`, `<scratch>`, `<runtime>`,
  …), plus `localTools: ["native-shell"]` and a `sandbox` identity. Inputs without computation are
  byte-for-byte unchanged.
- **Readiness, not versions.** Claude Code has no offline sandbox command and starts its sandbox
  lazily, but with `failIfUnavailable` it checks the sandbox dependencies at startup, before it reads
  input or contacts the provider. Preflight, preparation and dispatch therefore run the exact launch
  flags with empty input: a refusal names `native sandbox prerequisites (sandbox.failIfUnavailable)`;
  anything other than the missing-input error names `native sandbox startup check (empty-input print
  run)`. A dispatch-time failure is provably uncalled. A sandbox that still fails at the first command
  stops the task with `native sandbox startup (Claude Code)`.
- **Events.** A command is a `Bash` tool_use with a text tool_result (`Exit code N` prefixes a
  nonzero exit; `<sandbox_violations>` lists refusals). Commands have their own budget kind and never
  count as tool or retrieval calls; Claude Code's turn ceiling (`--max-turns`) therefore admits the
  tool-call and command allowances together. Background commands are disabled
  (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`), because their output would be spooled outside scratch.
  Commands inherit `NODE_DISABLE_COMPILE_CACHE=1` from the launch environment (#28 B04), so Node's
  compile cache does not fill the counted runtime directory.
  A cutoff stops the native process group; the spooled output of a command it interrupted is part of
  the runtime copy. A computation solve whose init inventory lacks `Bash` stops (`init tool inventory`).
- **Model routes.** Model support comes from the init/model echo, never a version. The
  `claude-haiku-5-5`/`low` screen and the profiled `claude-opus-5-5`/`max` solve and critique pass the
  same metadata readiness; the installed CLIs send exactly those models and efforts.

Evidence (2026-10-30, synthetic HOME, loopback Messages emulator, fake API key, no inference): the
owner-installed 2.1.284 and disposable 2.1.284 and 2.1.314 passed the client's startup check, refused
by name without bubblewrap/socat (no request), offered `Bash` with the solve settings, and ran a
loopback-model command that wrote scratch while evidence, the other lane's scratch and runtime,
`~/.ssh` and `~/.claude` stayed unreadable, `/tmp` read-only and the network unreachable. The
solve requests carried `claude-opus-5-5`/`max` and the screen requests `claude-haiku-5-5`/`low`.

Gaps and limits:

- **Shell snapshot (carried gap, owner-accepted 2026-10-30).** Claude Code 2.1.284 builds its Bash
  shell snapshot outside the sandbox from the user's shell startup files, so variables exported in
  `~/.bashrc` reach sandboxed commands (and could enter model output) despite the reduced native
  environment. 2.1.314 does not. No client-side switch prevents this offline, and versions are not
  gated; use Claude Code 2.1.314 or later for computation solves.
- A HOME of `/` is refused (`home directory for sandbox read confinement`), since denying it would deny
  the whole system.
- Claude Code has no settings readback. A release that ignored a sandbox key would not be detected
  offline; the startup check, `failIfUnavailable` and the per-command sandbox-failure stop remain.
  Managed (enterprise) settings still apply and are outside client observation.
- Claude Code creates a `.claude` directory in the scratch directory (retained as a produced file).
  It persists an oversized command result in full under its own configuration directory
  (`~/.claude/projects/…/tool-results/`), naming that path in the result; the client retains only
  the result it received (a preview), marked as such by its text, not that file.
- Toolchains installed under HOME (pyenv, uv, nvm, conda) are unreadable inside this sandbox; system
  interpreters remain available.
- A sandbox location containing glob syntax (`*?[]{}`) is refused for both harnesses, since both read
  these entries as patterns.
- A crash between creating and removing a runtime directory leaves it under `/tmp/coldharvest-<uid>`
  (often memory-backed and cleared at reboot); its copy into evidence happens only at the run's end.
- CPU and memory are unenforced (see C05 below for the observed limits).

## Computation evidence, budgets and accounting (client #15 C05)

The workflow now accepts computation-enabled go-v1.4 plans. Full coupled qualification against
the final server revision remains C09 work.

- **Capture.** Each command is recorded from the tool traffic both harnesses report: its text (the
  first 8 KiB, with the complete text's byte length and SHA-256), its scratch-relative working
  directory (Codex `workdir`; `null` for Claude Code, which does not report one), exit status and
  duration when the harness reports them (Codex `Process exited with code N`/`Wall time`; Claude Code
  `Exit code N`, with duration unavailable), and its combined output. A Codex
  or Claude command without an explicit exit status records `null`; Claude's non-error flag
  does not prove exit zero (for example, a grep no-match result). Failed-command totals are
  unavailable when any command's final status is unknown.
  A Codex
  command still running continues through `write_stdin` on its session; a refused poll does not close
  that command or discard later output. Nonempty stdin is a separately retained and privacy-checked
  `write_stdin` input operation that consumes the command budget; empty polls do not. Its record names
  the session and exact input, while process output and exit status stay on the original command.
  Claude persisted-output previews
  and its `... [N characters truncated] ...` error results are explicitly marked truncated. A yielded session has no observable
  full command duration: the final poll measures only its wait, and the process may have exited before
  that poll. Tool-call frames may precede queued execution, so their timestamps never substitute for
  runtime. Its duration and aggregate wall-time counters stay unavailable. Output is retained up to
  256 KiB per command and 16 MiB per solve (beyond that it is marked truncated); the log holds 256
  commands and counts any beyond them.
  Malformed model command arguments are left to the native tool's validation; they do not abort
  the turn. Raw arguments stay in private capture, with an unrepresentable-command gap in the
  computation record. Later command evidence and returned research are retained, and the final
  receipt reports the local evidence gap instead of inventing executable command text.
- **Produced files.** After the native group has stopped, every writable tree is walked without following links;
  regular files with a safe portable path, at most 4 MiB, are copied into the private evidence
  (`computation/files/`) in UTF-8 path order up to 128 and hashed. Links, sockets, pipes and unsafe
  paths are counted as `unsafePath`; the rest as `sizeLimit` or `fileLimit`. The command record is
  published atomically as private `computation.json` and bound to the terminal receipt by its digest. File data and
  directory entries are flushed before that receipt; the record read limit admits worst-case JSON
  escaping. Claude files use
  disjoint `scratch/` and `runtime/` prefixes, sharing one limit; runtime command temporaries are included.
  Runtime names can encode the uid and host cwd, so the public log uses opaque `runtime/file-NNN` aliases;
  exact names stay in the private record. Other paths are unchanged unless they name a host spelling.
  Codex helper files in `scratch/tmp` count too. Harness-created sockets and spool files count against
  these shared limits: their paths are also command-writable, so excluding helper-looking names would
  allow a command to evade the budget. Very small limits can therefore stop on harness overhead alone.
  Case/NFC-folded path collisions count as unsafe paths.
  Unreadable entries preserve accessible files but report a storage gap and unavailable complete inventory totals.
  A measured lower bound above a pinned file/disk limit still proves a computation budget overrun,
  including when the final inventory is incomplete. Earlier observed disk overruns remain recorded.
  Monitoring and capture stream directory entries and stop inventory after 4,096 entries (8,192 for a go-v1.8
  file-budget profile), 32 levels or 4,096-byte relative paths. Monitoring checks a five-second deadline; capture and
  runtime retirement check a separate cleanup deadline between entries (30 seconds, or 600 seconds for a go-v1.8
  file-budget profile), including after a cancelled task.
  Live monitoring keeps byte and produced-file (non-directory entry) lower bounds; either over its
  limit stops the task at once, however much of the tree remains unseen. Directories alone prove no
  produced-file count, so a walk that reaches its traversal bound without such proof, or three
  consecutive incomplete walks (unreadable entries or a stalled walk), stops the task as `storage`:
  disk use can no longer be observed, and the final capture of that tree is an evidence gap too.
  Entries and directories that vanish during a walk are skipped temporaries.
  An unsupported native command event also marks the private record incomplete and command totals
  unavailable, while preserving any already-proven budget overrun; raw native capture remains retained.
  A bounded or failed inventory stays explicitly incomplete in the private record. Recovery retries
  private archival of surviving scratch/runtime files after the failure is acknowledged; it keeps the
  historical capture gap visible because later files cannot prove the original inventory was complete.
- **Budgets (observed).** More commands than the limit, a native-reported command duration over its wall
  time, scratch over its byte limit and more produced files than the limit (both measured every five
  seconds and after the run; vanished temporaries are skipped and known over-limit lower bounds survive
  unrelated read gaps) stop the task as `computation_budget` with the limit named. The reported counter
  keeps the largest proven over-limit measure even if files vanish before the final capture. A stop during the run leaves the outcome `unknown`; an overrun found after a completed
  run is retained as a failed completion, like a token cutoff. Output limits are enforced by
  truncation. Limits are reported as `observed`, except command wall time becomes `unenforced` when
  a command has no native duration (including Claude Bash and yielded Codex sessions): the client cannot
  infer actual start or exit times from queued tool traffic. The task deadline still bounds the run.
  CPU and memory are unenforced and absent.
- **Observation.** Every go-v1.4 receipt states `providerSubmission` (`submitted` once the turn or
  input was written, else `not_submitted`); a computation solve adds the `computation` block (sandbox
  identity with the tokenized configuration's digest, enforcement, counters, budget) once its sandbox
  readiness has passed. A rejection before execution has no command record; it can report the sandbox
  readiness already established, with all computation counters zero or unavailable. Disk monitoring
  starts only after provider submission; readiness-probe helper bytes cannot become pre-submission work.
- **Host paths.** Commands see their absolute scratch directory (and Claude Code its runtime), so
  ordinary `pwd` output, tracebacks and absolute commands repeat host paths. The private record lists
  the spellings the client chose (scratch and runtime as created and resolved, the shared runtime root,
  Claude Code's runtime project name for the scratch path, and the account home). Public command text
  and outputs replace each exact occurrence with `<scratch>`, `<runtime>`, `<runtime-root>`,
  `<scratch-name>` or `~`; known ancestor paths (including external state roots) use the opaque `@`
  token. An unusually deep layout whose protection map exceeds its bound keeps the log private.
  Public command bytes and digest describe that complete tokenized text. A
  truncated output also drops host-path fragments of three or more characters at each cut, literal or
  escaped (an edge token whose decoded form carries a fragment is dropped whole): before the
  retained prefix ends and on both sides of provider truncation markers (Codex `…N tokens truncated…`,
  Claude Code `... [N characters truncated] ...` and its persisted-output preview end). Produced files
  keep their exact length and offsets: each spelling becomes its token padded with `/` (or `-` inside a
  runtime project name), so length-prefixed binary data stays structurally valid; a checksum-protected
  format that embeds a host path will not verify publicly. A cwd naming a host spelling is published as
  unavailable (`null`), and such a produced-file path (like every Claude runtime name) as a
  collision-free opaque alias. Any other encoding of a host path that survives (for example
  JSON-escaped) withholds the whole log; for command text this is decided
  on the complete command, before its 8 KiB prefix is cut. The private record, its upload
  labels and raw captures keep the exact original bytes. The returned research itself (answer and
  returned files) is published as returned.
- **Upload.** At transfer, every retained command output and produced file becomes a separate
  `research_output` of the execution, then the canonical `computation-log-v1` bytes; the log
  reference goes on `complete` and on every non-pre-execution `failure`. The exact private record
  (original command text, host-path list) and every original file whose public form differs are also
  archived privately; identical files are archived as the log's own artifacts. Upload labels are
  idempotent, so a retried transfer never uploads twice. A changed record or retained file is an
  evidence gap: the failure receipt is reported before surfacing the gap, so recovery is not permanently
  blocked on missing local bytes. Produced files are opened without following links or waiting on special
  files, and reads are bounded by their recorded size. Legitimate publication staging links on private
  retained files are settled before recovery; unrelated hardlinks remain refused, and partial staging
  files remain private evidence. Hash-verified cached or uploaded copies are recovered
  first, including a cached record whose upload registration never happened. Only a damaged immutable
  cache entry is a gap; a local storage failure while caching (a full disk, I/O or descriptor error),
  or a transient error reading the local record, retained files, their surviving originals or cached
  copies (descriptor exhaustion, I/O, resource limits), stops delivery for a later retry without a
  failure receipt. A missing, unsafe or changed
  file remains an explicit gap. Withholding after a private echo is
  permanent; an evidence gap alone does not, so restored hash-bound evidence can still complete the
  result (a derivative archived privately only because of the gap gets a separate public successor). A lost retained copy is
  also recovered from its surviving original (scratch, the live runtime or its retired copy) when the
  bound digest and length match, read with descriptor-relative no-follow traversal on Linux. A corrupt immutable cache entry stays untouched and is reported as a gap if the existing download
  path cannot recover it; its terminal failure receipt can still be reported. This also applies when
  originals remain readable but their cached upload blobs are damaged: independent files still archive,
  and the private record preserves inline command outputs. A missing bound record does not prevent
  bounded private archival of surviving retained/scratch/runtime files on resume, and neither does a
  retained file that no copy can restore. Recovery quotas charge each distinct version of a logical
  produced file once: a retained copy and its identical original share one artifact and both stay
  listed by path. A registered computation upload whose local blob is later damaged can never be
  retried; sync reports it as that execution's evidence gap (non-blocking once its result is
  acknowledged), while every other pending-upload failure remains unscoped. Computation
  gaps remain separate from native-stream gaps; sync privately archives later-restored files without
  altering the acknowledged result. If the private command record survived without a terminal receipt,
  sync archives it and its accessible produced files privately under versioned labels, keeps the dispatch
  unknown, and never redispatches it. If a crash preceded the record, Linux recovery privately inventories
  this execution's surviving scratch, retained files and recorded runtime, using descriptor-relative traversal
  to resist live directory swaps. It admits at most 4,096 directory entries (16,384 for a go-v1.8 file-budget
  profile, whose retained copies sit beside their originals), 32 directory levels, 4,096-byte relative paths and the
  pinned file/byte limits (a go-v1.8 profile's salvage file count and retained bytes),
  retains a torn record privately, archives a record left only under its publication staging name
  (bounded, unchanged, never treated as published), and records omissions in a private inventory. It never infers a terminal
  result; other hosts retain an explicit recovery gap for this Linux-only computation path.
  Private echoes include each assembled solve-input component (including seed and prepared prompt),
  detected before command/output truncation and checked in produced files. Withholding persists
  across retries; the command record and accessible produced files upload privately, with no public log or claimed completion. Empty
  commands, which go-v1.4 cannot represent with a truthful positive byte count, are archived privately
  and reported as an evidence gap.
- **Critique evidence.** A go-v1.4 critique reads the candidate's computation log named in its own
  server-assembled context, then gives the reviewer the exact snapshot entries followed by the log,
  command outputs and produced files, in `orderCritiqueEvidence` order. Non-UTF-8 entries are
  base64. The full escaped request and API adapter envelope, including private instructions and the
  output schema, are sized. Entries that do not fit the input limit are listed as `omittedEvidence`
  (`omittedEvidenceEntrySchema`) with their digests, never silently truncated. go-v1.3 critique
  input is unchanged.
- **Not covered here:** this batch's evidence is unit and emulator evidence; the coupled run against
  the S03+ server that validates these receipts is part of C09.

## Private provider-request ledger (client #32, server #48 B02)

Every native (subscription) execution with a submitted provider turn gets a private `usage-ledger.json`
(`coldharvest-usage-ledger-v1`, `src/providers/usage-ledger.ts`) beside its receipt. It is accounting evidence
only. It is never uploaded, never part of a receipt digest, and never a budget limit; budget enforcement is
unchanged.

- **Source.** The ledger replays the retained raw capture (`stdout.ndjson`) through one reducer, with the same
  private-file checks as every capture.
  - Codex keys each physical response by `rawResponse/completed` `responseId`. This is an experimental raw event
    on threads that already opt into raw events.
  - Claude Code keys each response by `message.id`.
  - A finished execution publishes its ledger after its durable receipt. Every receipt recovery (resume, sync,
    re-entry) that finds a known outcome without a ledger replays the same capture, so the results agree.
    Replaying again never counts a response twice.
  - Recovery publishes a ledger only for receipts that state a submitted or uncertain provider turn. Receipts
    that do not state submission (profiles without a computation field) qualify when a provider request identity
    was observed or the capture itself shows provider work (a response, attempt or terminal). An execution never
    submitted gets no ledger.
  - An unreadable capture publishes nothing, so a later recovery can still replay it.
- **Rules.**
  - Each response counts once. Identical repeats are duplicates; a different repeat of a final completion is
    flagged as a conflict.
  - Missing usage is unavailable, never zero. Reasoning is a subset of output.
  - Ordinary input, cache reads and cache writes (with 5m/1h splits when Claude reports them) are disjoint.
  - Harness aggregates (the Codex thread total, the Claude result `modelUsage` or `usage`) are kept beside the
    per-response sum with their difference, never substituted for it. The two Claude reports overlap, so the
    aggregate keeps the larger value of each component and never adds them. A model that omits a counter leaves
    the others' sum as a lower bound, named in `aggregate.partial`; the accounting then stays a lower bound
    (`partial_aggregate`).
  - A context compaction has no response identity, and harness totals are not known to include it. Any compaction
    leaves the accounting a lower bound (`compaction_usage_unverified`).
  - Claude usage grows while a message streams. After its `message_stop`, a smaller assistant snapshot is stale;
    a larger value is a conflict.
- **Accounting states.**
  - `complete`: every response finished with consistent core counters, a successful terminal, and no aggregate
    above the sum.
  - `lower_bound`: something prevents a complete claim, and `reasons` names it (for example compaction or helper
    requests without identity, retries or failed attempts, unidentified completions, an incomplete capture).
  - `unavailable`: no usable per-response counter (for example an older harness that reports only aggregates).
  - Components only some responses reported are listed in `partialComponents`: their totals are lower bounds.
- **Calls per response.** Commands, empty `write_stdin` polls, nonempty stdin, web and internal calls are
  attributed to the response that issued them. Calls from a failed attempt and calls before an unidentified
  completion are kept separately, never assigned to another response.

### Spend so far (client #32, server #48 B03)

Beside the ledger, a private `usage-report.json` (`coldharvest-usage-report-v1`, `src/providers/usage-report.ts`)
is bound to the ledger bytes by digest. The operator sees it when each execution is received, labelled with its
provider and role. An outcome settled
silently by resume reconciliation keeps the retained report as its record. An interrupted publication is settled
before either file is trusted. A report is shown only if it is well formed and bound to the ledger beside it, and a
rendering failure never interrupts result delivery.

- **What it is.** A subscription API-equivalent estimate at Standard list rates (pricing sources in
  the module). It is never a charge, invoice, subscription cost, balance or forecast of the cost to finish.
- **Model.** The rates come from the model the harness reported running, never only the requested setting.
  Unknown models, mismatched Claude message models and non-Standard reported tiers are unpriced, and the report
  counts them. A Claude response that reports no model of its own is also unpriced, and so is any response whose
  repeated reports conflict. Codex responses carry no model of
  their own. A Codex execution whose reported model changed from the request leaves every response unpriced,
  including a reroute announced only while the process drained, which the ledger keeps in `announcedModels`.
  A Codex ledger written before that field existed cannot establish model continuity, so it is unpriced too.
- **Per request.**
  - The long-context threshold applies to each request on its own: OpenAI prompts over 272K tokens, and Claude
    Haiku 5.5 prompts (including cache reads and writes) over 100K tokens.
  - Ordinary input, cache reads, cache writes and output are priced separately. Reasoning is inside output and
    is never priced twice.
- **Web tool calls.** Their fees are not in the report's own figure. The report names their count, and the estimate
  becomes `at least`; the delivered estimate adds them at the search price.
- **Uncertainty is explicit.**
  - Codex reports no service tier, so Standard is a stated assumption.
  - When a cache write's lifetime is unknown, it is shown as a range: 30m to 12h (OpenAI) or 5m to 1h (Claude).
    Zero cache writes need no lifetime. Codex states the split in each response's usage metadata
    (`input_tokens_details.cache_write_tokens_details.ttl_30m_tokens` / `ttl_12h_tokens`), which the ledger reads
    since server #67 H07; a split that does not add up to the writes is not used.
  - When the ledger is not `complete`, or some responses are unpriced, the estimate is marked `at least`.
- **Arithmetic.** Sums use integer nanodollars, rounded once to microdollars, and are shown as half-up cents.
- **Provider amounts.** Amounts the harness attaches to a response (Codex `usageMetadata.amount`) stay verbatim in
  the private ledger and are only counted, never presented.
- **`aggregate_exceeds_responses` (Claude Code).** Claude Code's terminal aggregate (`modelUsage`) counts its own
  web-search helper requests, which no streamed response identifies. Every report of an execution that searched
  carries this reason, and the report is `at least`. The route check and the live gate bound those requests at the
  dearest rate of the models the aggregate names (`unattributedBound`); nothing else prices them.
- **Delivered to the server (server #67 H07).** Each native execution's delivered observation states this report as
  its `apiEquivalentEstimate` (`deliveredEstimate`): every response priced, plus each billable web search at $0.01
  for an execution that returned its answer (the adapter's count of searches, never a fetch; a failed Anthropic
  search is unbilled, a failed OpenAI one is unknown; a stopped execution's searches may never have run and are
  left out). It is `complete` only when the accounting is complete, every response is priced, the cache-write
  lifetimes are known and every search is known billable or not (every web call classified as a search or a fetch). Otherwise it is the certain part, a `lower_bound`
  (the low end of a lifetime range, without the unidentified helper requests). A report that priced nothing (no
  response identified, or none priceable) states no estimate; an execution refused before anything was sent is a
  known zero. A delivery record the journal already holds is resumed with the observation it was built with. The
  attempt's report ends with the sum over its dispatched executions, one estimate each, labelled `at least` unless
  every one is complete, and `unavailable` when none is priced. Before this, only screens and resolvers on the go-v1 price list delivered one.

## Codex 0.164.0 qualification

On 2026-10-28 the installed CLI reported `codex-cli 0.164.0`. Its offline-generated app-server
schemas were compared with the retained 0.163.0 schemas from the original qualification.
The request shapes used here, model discovery, token-usage notification and reroute notification
are unchanged. Response definitions add image-generation input variants and the `sci`/`sci_plus`
account-plan values; neither grants permission to use image/host tools or requires an account-plan
allowlist. Authentication uses the account's `chatgpt` type.

The fresh non-inference receipt at **2026-10-28T16:34:37.946Z** records initialization, native
account/config reads, 56 effective control checks, managed requirements, model discovery and a
fresh ephemeral thread. The thread echoed `gpt-6-luna`/`low`, read-only sandbox, no approvals
and no inherited instruction sources. **No turn or research inference was submitted.**

The [official interface](https://learn.chatgpt.com/docs/app-server) documents offline schema generation,
catalog pagination, thread/turn operations and events. (Superseded by the version policy above: the
executor formerly accepted exactly 0.163.0/0.164.0 and required the installed version to match the
prepared one.) Each immutable prepared input records the version observed at preparation; an
already prepared 0.163.0 input does not become a 0.164.0 input after an upgrade. Terminal receipts remain readable without native access; a dispatch marker with
no outcome remains unknown. Cancellation still terminates the owned process group and preserves
uncertainty; it does not claim resumable native conversation history.

Synthetic executable fixtures cover both versions' preparation, metadata pagination, structured
retrieval result and terminal recovery, including the new account-plan values and default endpoint.
The 0.164.0 harness also exercises all existing rollback, cancellation, error, privacy, capture and
unknown-dispatch cases. The historical version refusal has been replaced by capability checks;
unsupported catalog capabilities and endpoints still stop before a research turn. These fixtures
do not establish real provider accuracy or funding availability.

## Four-route screen design

Exact policy selections come from the server. These are the approved candidates and known
limitations, not enabled local overrides:

| Route | Prior-resolution candidate | Frontier roles | Controls and evidence |
| --- | --- | --- | --- |
| OpenAI subscription | `gpt-6-luna`, `low` | Pinned `gpt-6-astra`/`max` policy | Codex 0.164.0 catalog advertises low/medium/high/xhigh/max for Luna, not none. Structured turn output and hosted web-search events; native output limits are observed cutoffs. |
| OpenAI BYOK | `gpt-6-luna`, `none` | Existing pinned frontier policy | Responses supports the candidate's retrieval/structured-output features and effort; provider output cap includes reasoning. Account access and actual execution remain unqualified. |
| Anthropic subscription | `claude-haiku-5-5`, `low` | Existing `claude-opus-5-5` policy | Vendor docs list 2.1.293 as the Haiku minimum, but support is established by the native model echo or a definitive pre-execution rejection, not a version gate (C01). No automatic upgrade, fallback, or claim of disabled thinking/effective effort. |
| Anthropic BYOK | `claude-haiku-5-5`, `low`, thinking disabled | Existing Opus/adaptive-thinking policy | Messages permits disabled thinking at low effort. Strict result tool, actual search/fetch and acknowledged pause continuations remain required. No live receipt yet. |

Primary references inspected 2026-10-28: [OpenAI Luna model](https://developers.openai.com/api/docs/models/gpt-6-luna),
[Anthropic effort](https://platform.claude.com/docs/en/build-with-claude/effort#recommended-effort-levels-for-claude-haiku-55),
and [Claude model/version requirements](https://code.claude.com/docs/en/model-config#available-models).

A profiled plan exposes every pinned role before the first long scout. The coordinator checks
all required provider/access groups before preparing fresh work, so a known unsupported later
screen stops before any scout inference. A secondary solver requires only its solve/review roles. Native API support and config echo do not establish subscription
support. Retain the exact original and continuation input acknowledgments and old journal bindings.

The approved native exception is a stop after observed cumulative output exceeds **4,096 tokens OR
reasoning exceeds 4,096 tokens**, with a 20-minute task deadline, 16 searches and 20 fetches.
It is not a hard provider generation cap. Missing measurements remain unavailable; do not use zero
or sum overlapping output/reasoning counters. Codex reports cumulative thread totals and last-response
usage; Claude may expose only aggregate output/helper usage without a separate reasoning count.
Overshoot remains an execution failure with retained evidence. The native adapter details below specify observation timing and failure accounting.

Codex web items have stable IDs and optional `search`, `openPage`, `findInPage`, or `other`
actions. The screen mapping is: search uses the search counter, open/find
consume fetch budget, unknown action is an unsupported screen capability. One call may contain
multiple search queries; one model turn is not one retrieval call. Claude exposes WebSearch/WebFetch
tool-use/result IDs; failed calls count against budgets but do not prove successful retrieval.
Existing frontier roles retain their combined 100-call/90-minute defaults and current quality.
API cumulative token caps and acknowledged continuations were implemented in C04.

Routine classification below 1,500 non-reasoning tokens and well below $1 API-equivalent remain
unevaluated goals. Synthetic replay cannot measure cheap-model scientific accuracy or actual costs.
Dated token/cache/tool prices are needed for estimates; subscription usage is not an API charge.
The offline npm preview, private local development build, global installation and `ch` shortcut
remain separate.


## Native profile implementation evidence (C03)

(Historical; version gates removed in C01.) Claude Code 2.1.293 was added as an exact supported
interface for Haiku 5.5, with 2.1.284 for legacy/frontier work. The 2.1.293 protocol is qualified by synthetic
executables and the published [SDK 0.3.293 types](https://unpkg.com/@anthropic-ai/claude-agent-sdk@0.3.293/sdk.d.ts),
inspected on 2026-10-28 (SHA-256 `bbfe75f8b5d29109d282d8b12d990f006744be11b53f86ce1b71c67824716254`).
No 2.1.293 installation, authentication handshake or live execution has been performed here.
The client never upgrades a binary; any installed version now runs subject to behaviour checks.

Codex `thread/tokenUsage/updated` contributes cumulative totals for the fresh thread, never
`last` plus `total` or a sum of repeated totals. Output/reasoning overlap is reported unavailable
because the pinned wire schema does not establish it; the approved cutoff compares each counter
separately. Claude streamed per-message cumulative usage is deduplicated by message ID and summed
across messages; the final `modelUsage` aggregate includes native helper work. Final totals replace,
not add to, earlier observations. Missing or regressed final counters are unavailable; internal
lower bounds retain earlier observed consumption for cutoff enforcement without presenting a
subtotal as a complete measurement.
The final Claude `usage.output_tokens` report also supplies an enforcement lower bound when
per-model accounting is incomplete. Overlapping stream, per-model and final aggregates are
compared by maximum, never added to each other.
Claude output includes thinking; optional `thinkingTokens` is the available subset. Estimated
thinking progress is not an actual token measurement. Missing cache/reasoning/usage remains null.
Native `costUSD` is retained privately and never becomes `usage.costMicrousd` or a subscription bill.
Dated API-equivalent search estimates are implemented; missing measurements remain null. Native token estimates remain unavailable, while supported API screen token estimates use reported usage.

The client stops after the first observed cutoff. Events may arrive after provider work already
occurred, including only at final output; this is not a hard generation cap. The deadline covers
native dispatch preparation, durable start notification and inference. Existing probe/HTTP/lease/
shutdown limits remain unchanged. For Claude, `--max-turns` is 37 for the 36-call screen and 101
for frontier roles; this is a secondary bound, not the retrieval counter. Failed tool calls consume
budget and stable tool IDs prevent repeated start/completion frames from counting twice.
Claude `StructuredOutput` and `EndConversation` calls also consume the profile's total tool
allowance, without increasing its search/fetch counts. A screen using all 36 retrieval calls
has no allowance left for an additional internal tool call.
Unknown Codex action types stop split-budget screening and retain unknown category counts.
Pending Codex items may omit the action; a completed item must resolve it before a screen
can succeed. A pending unknown item cannot hide an already measured split-limit overrun.
For new Codex profiles, ordinary `item/completed` does not establish lookup success: its
`ThreadItem` omits upstream status. The exact 0.164.0
[`rawResponseItem/completed` shape](https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/app-server-protocol/schema/typescript/v2/RawResponseItemCompletedNotification.ts)
preserves `web_search_call.status`; the
[pinned listener](https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/app-server/src/request_processors/thread_lifecycle.rs)
gates it before the typed event handler. New profiles explicitly initialize with
`capabilities.experimentalApi: true` and start the ephemeral thread with
`experimentalRawEvents: true`. Both controls are retained in the private input; metadata
readiness also checks the initialization opt-in. Legacy preparation/dispatch retain
`experimentalApi: false` and omit the raw-events field. These telemetry controls do not
enable host tools, permissions, agents or persistent sessions. Upstream labels this event internal-only
and omits it from the exported notification union; the installed CLI's offline schema still
contains its definition and the experimental thread-start field. This deliberately version-bound
dependency is covered by synthetic events that honor both opt-ins, not a new live receipt.
Both event forms share one ID; raw `search`/`open_page`/
`find_in_page` actions map to the same counters as their ordinary counterparts. Missing raw
status leaves failed counts unavailable and cannot establish a successful screen. Known failed
calls consume budget but do not prove successful retrieval. Old 0.163.0 receipts and legacy
execution retain their original completion semantics.
Elapsed time freezes at the terminal protocol frame (or failed dispatch settlement), so later
receipt parsing and notification delivery cannot move a successful observation past its deadline.
Capture and process failures remain failures independently of that frozen task time.

The historical go-v1.3 server rejected `rejected_before_execution` with an observed budget
termination. go-v1.4 accepts that state when the adapter proves no provider request was written,
including a deadline during startup. Private capture/identity evidence records this boundary.
A deadline or capacity response after submission remains unknown; missing response frames never
prove that a request was uncalled. Only eligible pre-submission capacity rejections can retry on
explicit resume. The 15-second version/auth probe limits remain separate from task deadlines.

Saved outcomes include exact requested profile identity, effective effort when exposed, elapsed
time, actual observed counts and termination. A completed saved outcome transfers even after native
metadata changes; no probe or provider call is needed. New work checks the complete plan again after
restart. A dispatch marker without a terminal outcome stays unknown. Recovered profile metadata must
match the exact prepared input; old inputs and terminal receipts acquire no inserted profile defaults.
The coupled native tests use the pinned runtime server, real Fastify and disposable Mongo to exercise
pre-scout readiness, profile ACKs, cheap screening then frontier preparation, and lost input/dispatch/
completion acknowledgments. They are synthetic interface evidence, not live provider qualification.


## Codex model-selected runtime repair (C08)

The first operator run exposed a gap in the metadata-only checks: Astra used code mode
and emitted an MCP resource-listing item, despite the disabled feature flags. The client
stopped with `unsupported_capability` before any accepted retrieval. Model/effort identity
was confirmed; this did not qualify the live route. The failed invocation remains retained.

In pinned Codex 0.164.0, [model tool mode takes precedence over feature flags](https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/core/src/tools/mod.rs#L65-L86).
New prepared profiles therefore retain additional controls in the acknowledged input:
`agents.enabled=false`, disabled goal/sleep/user-input helpers, direct-only `web`, and
excluded nested `functions`, `clock`, and `collaboration` namespaces. MCP/plugin disabling,
read-only sandbox, no approvals and exact model/effort checks remain. Code-mode `exec`/`wait`
may still be offered by model metadata (Codex 0.177.4's catalog marks every gpt-6 model `code_mode_only`), and
their nested tool surface holds only the ColdHarvest MCP tools (submit, and status or check_statement where offered);
their observed calls consume the total-tool budget. No OS execution or subagent permission is added.

#179 W8n (offline probe of Codex 0.177.4 against a local Responses endpoint, 2026-12-17): code mode declares a nested
MCP tool to the model as TypeScript reduced from its input schema, and below a fixed depth every subschema becomes
`unknown` (the resolver's candidate was `unknown | unknown | unknown | null`). A direct-only namespace for the MCP
server does not help: its function parameters are cut the same way. The tool's description reaches the model whole
(30 KB kept), so on Codex (every OpenAI route, a subscription's or an API key's) the submit tool's description also
states the argument's whole shape in compact TypeScript-like text; a publication's draft and README review keep the
plain description their settlement records. On every route, a type, value or form refusal states the shape expected
at its path, and an unknown key the keys allowed, narrowed to the union form the submitted value chose. The tool's
description and the refusal words are the running client's: they are not part of the acknowledged input, whose bytes
and digest a resumed or reissued execution keeps. The runtime instructions are part of it: they now say which tools are
nested, and an input prepared with the earlier text, which said the surface was empty, keeps that text and is
recognized.
Metadata readiness checks these effective controls before scouting. It still cannot certify
model behavior or a successful live retrieval.

The [native standalone web executor](https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/ext/web-search/src/tool.rs)
emits raw namespaced `function_call` arguments and a `webSearch` lifecycle sharing `call_id`.
The started item has no action. Completion follows a successful native search request;
it does not emit a hosted `web_search_call.status`. The adapter binds both event forms,
uses actual arguments to distinguish search from open/find/click/screenshot, and accepts reference-based
page opens even when their summarized action is `other`. A pending or failed request
cannot prove successful retrieval; missing failure accounting remains unavailable.

One `web.run` invocation counts once, including batched queries or page reads. The current
contract requires disjoint search/fetch categories. The acknowledged transport instruction
requires separate calls for searches and page-reading operations. Following a link or reading
a PDF screenshot consumes the fetch budget, including when the summary action is `other`.
A mixed search/fetch call,
non-retrieval web action, malformed event or forbidden tool stops with retained evidence;
mixed categories remain unknown instead of understating a fetch count. Duplicate lifecycle
notifications do not consume extra budget. Existing 16-search/20-fetch/36-total and
100-total frontier limits are unchanged.

The installed 0.164.0 executable was exercised against a loopback Responses/search emulator
with an isolated native home, synthetic model catalog and fake credentials. That probe
verified model-selected code mode, an empty nested tool inventory, direct web arguments,
reference-event binding, and absence of agent/resource-helper tools from the offered surface.
It used no live model or search service. Synthetic adapter/coupled regressions additionally
cover split limits, pending/failed calls, duplicate frames, forbidden tools, immutable inputs,
and transfer after restart. This is native protocol evidence, not subscription/scientific
qualification. The next authorized operator run supplies that separate evidence.

Old prepared inputs keep their original bytes and hashes. An unexecuted old profile lacking
these controls is rejected before a new native process; terminal receipts remain transferable,
and an already dispatched unknown invocation is never automatically retried or rewritten.

## Models with a reserved `web.run` (client #42)

`gpt-6.2-astra` reserves its own `web.run`, so the API refuses a request that defines a custom function of
that name:

> Invalid Value: 'tools'. Function 'web.run' is reserved for use by this model and must match the configured
> schema.

This is HTTP 400, raised before any model work, as seen live on Codex 0.172.0.

Two controls each present web search as such a function:
- `features.standalone_web_search`;
- a code-mode `direct_only_tool_namespaces` that names `web`.

The Codex catalog marks both `gpt-6-astra` and `gpt-6.2-astra` `tool_mode: code_mode_only`, and has no flag for
the reservation. So `codexReservedWebRunModels` (`src/providers/codex-runtime.ts`) lists such models explicitly.

**Controls.** A listed model gets `codexBuiltInWebControls`:
- standalone web search is off;
- no code-mode namespace is direct-only for runtime profiles, and only `functions` is for computation solves;
- the developer instructions name the built-in search.

Every other model keeps the direct `web.run` controls unchanged.

**Consistency.** The controls are part of the prepared input. `hasCodexRuntimeControls` and
`hasCodexComputationControls` take the model, so an input carrying another model's surface is refused as
before. The prepare and dispatch readback, the known-features check, the `thread/start` developer-instruction
echo and the sandbox profile digest all use the model's own set. The input's `retrievalObservation` is
`codex-builtin-web-item-v0.172.0` for a listed model.

**Accounting.** Live, Codex 0.172.0 runs the built-in search inside code mode's `exec`:
- **Shape:** a `custom_tool_call` per cell, which is an internal call. Each search or page read inside it is a
  `webSearch` item whose id begins with `exec-`, started with no action. No raw `web_search_call` arrives.
- **Category:** a completed item whose action is `search` is a search. `openPage` and `findInPage` are page
  reads. `other` is counted as a page read too, but it is Codex 0.172.0's fallback, not proof of one. Codex
  derives the action from the command in this order: `search_query`, `literature_search_query`, `image_query`,
  an `open` of an absolute URL, `find`, and otherwise `Other`. So `other` covers an open by reference
  (`turn0search0`, as live) and any page action without its own variant, never a `search_query`. A newly named
  action stays unclassified, which stops a split-limit profile rather than guessing.
- **Status:** Codex 0.172.0 (`ext/web-search/src/tool.rs`) completes the item after a successful and a failed
  `client.search` alike. Only a success carries `results`; the error goes to the model's tool output inside the
  exec cell. So a completion without a `results` array is a failed call, which can never count as retrieval
  evidence. A rare success without results is counted failed, never the reverse.
- **Order:** a completion without its start is refused, and a repeated completion must give the same verdict.
- **Classified at completion:** unlike a direct `web.run` call, whose arguments classify it before it runs, a
  built-in call has no category until it completes. A go-v1 split limit therefore sees an extra search only after
  it ran, and a call in flight when a run stops stays unclassified (a non-launch receipt then reports null split
  counts). go-v2 observes these counts rather than enforcing them, so this is an accepted limit.
- **Raw status:** if a raw `web_search_call` status arrives, it and the item's verdict must agree, in either
  order, or the run stops.
- **Usage ledger:** it counts each `webSearch` item's start as a web call. Raw and direct calls share the
  item's id, so none counts twice, and a token-only spend report stays a lower bound.

Treating `other` as a page read is a choice. It keeps such a call counted against the fetch ceiling rather
than leaving it unclassified.

**Evidence:**
- **Spike:** a live spike through the real adapter (three subscription calls, about $0.26 API-equivalent,
  2026-11-30). The standalone flag alone still drew the 400 (`additional_tools` offered `web` / `run`). Without
  the direct-only `web` namespace it ran, with one search and one page read counted.
- **Fixtures:**
  - `test/fixtures/streams/builtin-web-62-2026-11-30-a.json.gz` is that successful session.
  - `reserved-web-run-62-2026-11-30-a.json.gz` is the refused one.
- **Replay:** the emulator replays both through the adapter (`replayTurnFile`). The shape tool now keeps a
  web search action's `type`. The refusal's cause is in its error text, which shape replaces, so its replay
  settles as a failed turn before any work without naming the cause.
- **Not yet live:** a frontier route check of `gpt-6.2-astra` (`ch check`) needs the client's fixed origin.
  The isolated gate can stage it with `serve --openai-model gpt-6.2-astra`.

**GPT-6.3 Astra (2026-12-11).** `gpt-6.3-astra` replaces `gpt-6.2-astra` as the frontier OpenAI model; it is
priced as 6.2 (OpenAI's pricing page, read on its release day) and 6.2 keeps its entries for its runs and
receipts. Codex 0.174.0 refuses it on a ChatGPT account ("not supported when using Codex with a ChatGPT
account"); 0.177.1 runs it, so setup's Codex minimum is 0.177.1. On 0.177.1:
- **Same web surface as 6.2:** offered the direct-only `web` namespace, 6.3 draws the same reserved-`web.run`
  400 before any model work (`reserved-web-run-63-2026-12-11-a.json.gz`), so it is in the reserved list. With
  the built-in search, its search ran inside code mode's `exec` as a `webSearch` item (action `search`, no raw
  `web_search_call`) and was counted.
- **Route check:** the real route-check tasks for quick screen and preparation passed at `max` through the real
  adapter on the subscription (about $0.22 API-equivalent, measured; the refused probe spent nothing). The
  preparation session is `codex-0.177.1-gpt-6.3-astra-route.json.gz`. The reported model context window was
  258,400, as on 6.2, and no compaction was observed.
- The `codex sandbox` self-check (`scripts/check-codex-sandbox.mts`, no inference) passes on 0.177.1.


