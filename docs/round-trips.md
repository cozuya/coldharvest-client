# Model round trips during computation (client #32, server #48)

This document covers the measurement of model round trips around waits, and the synthetic baseline it is compared
against. It records evidence only: nothing here changes a limit or the harness's behavior.

## Private round-trip record (B04)

A native (subscription) computation solve whose dispatch finishes with a submitted provider turn gets a private
`round-trips.json` beside its receipt (`src/providers/round-trips.ts`, format `coldharvest-round-trips-v1`).

The raw capture keeps no arrival times. A live recorder therefore notes the client time at which each tool call and
each completed provider response arrived, relative to the first observed frame. The timing window closes when the
native process settles, so a command that waited silently until a deadline or cancellation keeps its whole wait.
The record is published at the end of the dispatch, after the usage ledger. Live timing cannot be rebuilt after a client restart, so a recovered
execution has no round-trip record. It is never uploaded and never part of a receipt.

| Field | Meaning |
| --- | --- |
| `record.calls` | Each tool call (at most 4,096; later ones are counted in `omittedCalls`), with its arrival and result times, requested `yield_time_ms`, the harness-reported wall time, the returned output bytes and, for a command, when its exit was observed. Kinds: `command`, `empty_poll` (Codex `write_stdin` with empty `chars`), `stdin` (nonempty `chars`: an input operation, whose contents stay in the private computation record), `web`, `internal`. |
| `record.responses` | The arrival time of each completed provider response, keyed like the usage ledger. |
| `summary.emptyPolls` | Count, requested yields, the interval between consecutive polls, polls that returned no output, and total returned bytes. |
| `summary.pollOnlyResponses`, `pollOnlyUsage` | Responses whose only calls were empty polls, and their ledger usage. This is a measurement, not a judgement: such responses can still carry useful reasoning. These are null when no usage ledger exists. |
| `summary.time` | `toolBusyMs`, `commandRunningMs` and `modelOnlyMs`, described below. |

The three time measures are interval unions, so overlapping intervals are never added:
- `toolBusyMs` is the union of all tool-call intervals.
- `commandRunningMs` is the union of command lifetimes, from start to observed exit, or to the end when no exit was
  seen.
- `modelOnlyMs` is the elapsed time minus `toolBusyMs`. It is unavailable once calls were omitted, because their
  untimed waits would otherwise be counted as model time. `toolBusyMs` is then a lower bound.

Claude Code commands are synchronous (background tasks are disabled), so its record has commands and no polls.

## Synthetic long-running batch workload

`test/helpers/round-trip-workload.mts` replays a deterministic batch as Codex app-server frames with virtual arrival
times. It emulates a model *policy* (how often it polls, how long it waits, how much it prints back). It does not
measure any real model. No provider is called, and no private research or experiment data is used.

- **Workload:** 30 cases of 15 s each, run one after another by one background process (450 s). Each finished case
  prints a 96-byte progress line. The full result ledger has 240-byte rows. The initial context is 20,000 tokens.
- **Synthetic usage:** every request re-sends the context. The previous request's prompt is a cache read, and
  everything appended since (response output and tool output, at 4 bytes per token) is a cache write.
- **Model latency:** 4 s per response in every policy, so only the behavior differs.

### Baseline (B04, `test/fixtures/round-trips/baseline.json`)

Policy: start the batch with a 10 s yield, then poll with empty `write_stdin` and 1 s yields until the process
exits, then print the whole result ledger and report. This is the shape client #32 describes: short polls between
responses, not one per second of wall time.

| Measure | Baseline |
| --- | --- |
| Elapsed | 459 s |
| Provider responses | 91 |
| Empty polls | 88 (one every 5 s; 58 returned no output; 2,880 bytes total) |
| Poll-only responses | 88 |
| Prompt tokens (cache read / cache write) | 2,581,644 (2,543,148 / 38,496) |
| Poll-only prompt tokens | 2,486,872 |
| Output tokens (reasoning subset) | 15,200 (10,000) |
| Tool busy / command running / model only | 99 s / 451 s / 360 s |

The test regenerates this report and compares it byte for byte.

### Measured report (B09, `test/fixtures/round-trips/proposed.json`, `comparison.json`)

Proposed policy: the behavior the go-v1.9 round-trip guidance asks for. The model starts the batch, then waits with
empty `write_stdin` and **30 s** yields while it has no useful independent work. At the end it reads a 480-byte compact
summary instead of the whole ledger; the full ledger stays in its retained file (B08). Model latency (4 s) and the
output of each response are the same as the baseline, so only the waiting and reading behavior differ.

| Measure | Baseline | Proposed | Difference |
| --- | --- | --- | --- |
| Provider responses | 91 | 16 | −75 |
| Empty polls (poll-only responses) | 88 (88) | 13 (13) | −75 |
| Prompt tokens | 2,581,644 | 350,492 | −2,231,152 |
| Cache reads | 2,543,148 | 326,575 | −2,216,573 |
| Cache writes | 38,496 | 23,917 | −14,579 |
| Output tokens (reasoning subset) | 15,200 (10,000) | 3,950 (2,500) | −11,250 (−7,500) |
| Elapsed | 459 s | 459 s | 0 |
| Tool busy / model only | 99 s / 360 s | 399 s / 60 s | +300 s / −300 s |

Both runs see every case's completion line (2,880 bytes of progress output), and both have complete accounting.

How to read it, cautiously:
- **This compares two emulated policies on one synthetic workload.** It measures no model. A real model may wait
  longer or shorter, may not follow the guidance, and may do useful independent work while it waits. The guidance
  permits that work, and this workload has none to do. Nothing here is a savings claim, and there is no dollar
  figure. The earlier poll-associated amount from the client #32 evidence is not used.
- **Where the difference comes from:** almost all of it is the 75 fewer poll-only responses. Each one re-sent the whole
  context as a cache read. Cache writes fall less, because new tool output must still enter the context once. The
  compact final read keeps about 1,680 prompt tokens (6,720 bytes) out of each request that follows it (one here); it
  matters more when ledgers are larger and more requests follow.
- **Elapsed time is equal** only because a wait returns as soon as the batch exits (the emulator assumes the harness
  ends a yield early on exit). With a harness that always waits out the full yield, a 30 s yield could add up to 30 s
  after the batch ends. The waiting moves from the model to the tool (tool busy +300 s, model only −300 s).
- **Guidance only.** This shows what the guidance asks for, not an enforced wake-up. B10 found no supported batch or
  wait interface (below).

## Stronger wait control (B10): investigated, not implemented

The question was whether the native harness offers a supported interface that waits for a batch and returns on
completion, a meaningful failure, a required decision or a bounded checkpoint. It was probed locally against
codex-cli 0.166.0 (`codex app-server --stdio`). The probe used an empty temporary Codex home and a network namespace
with no network (`unshare -rn`), and started no turn, so no provider request was possible.

- **Dynamic tools are experimental.** `thread/start` with `dynamicTools` is refused unless the client declares the
  experimental API ("thread/start.dynamicTools requires experimentalApi capability"). With it, the thread starts.
- **They run outside the sandbox.** A dynamic tool call arrives as a request that the client process answers, on the
  host, outside the native sandbox. The client has no supported way to observe the sandboxed batch except its files.
  Advertising such a tool would also change the acknowledged go-v1.9 solve input, which needs a new contract revision.
- **Real behavior is unprobed.** How a model uses such a tool, and how cancellation and deadlines behave while a call
  is pending, cannot be checked without a provider request.
- **Stable alternatives fall short.** The stable features include `sleep_tool`, a fixed-duration sleep that does not
  return on completion, and `unified_exec`, whose bounded yields are what the guidance already uses. Nothing stable
  waits on completion.

So the client ships guidance and measurement only (the B05 guidance, B04 and B09 measurement). It does not claim
enforced wake-up, and the stronger-enforcement task stays open on client #32. Nothing here bypasses the sandbox, enables
host tools or patches a global CLI. The B09 assumption that a yield ends early when the batch exits is also unverified
against the real harness.

## Compact summaries with full evidence (B08)

The go-v1.9 round-trip guidance (server #48 B05, verified in every v6 solve input before any provider call) asks the
model to make each batch print a compact summary. The summary gives job and case IDs, completed and remaining coverage,
failures and UNKNOWN cases, checker verdicts, exit status and exact artifact paths. Full outputs, certificates and
failed branches stay in files, and the model reads details from them only when it needs them. This is guidance: the
client never rewrites, filters or truncates what a command returns to the model. Shortening that output could conceal
an error or drop coverage, and the requirement forbids that.

What the client guarantees is that the full evidence is retained and retrievable:
- **During the solve**, every file stays in the research working directory, where the model can read it again.
- **After the solve**, the private computation record keeps what the model actually saw: each command's text and
  returned output, within the existing bounds, with truncation flagged. The file capture keeps every research file
  byte for byte, within the go-v1.8 file budget (live 2,048 files; salvage 4,096 files and 2 GiB). Anything outside
  those bounds is an explicit omission, never a silent drop.
- **Retrieval:** the uploaded `computation-log-v4` binds each retained file by hash. `ch sync` and the results
  workspace restore the research files under `research/<task>/captured/<execution>/` (a Claude Code lane's under its
  `scratch/` subfolder).
- **Recovery:** a lost acknowledgment, a restart and repeated sync never redispatch the solve or count its usage again.
  The receipt's usage ledger and the private ledger come from one replay of the closed capture. A capture that cannot
  be read back is stated as `unavailable` (`capture_incomplete`), never as zero responses.

`test/coupled/compact-lifecycle.test.mts` ("compact batch summaries keep every case, certificate and failed branch
retained") runs three bounded batches that print only compact summaries. It checks four things:
- the retained command outputs are exactly those summaries, untruncated, with the failed batch's exit status;
- every artifact a summary names is retained under the hash it states;
- all 300 cases, the failed and UNKNOWN cases, the failed branch's trace and the restart information are kept;
- across a lost acknowledgment, a restart and three syncs, nothing is redispatched and the receipt matches the private
  ledger.
