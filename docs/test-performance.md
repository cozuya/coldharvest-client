# Test execution and qualification

Issue #7 keeps the real transport/database coverage while removing repeated Mongo process startup.
The coupled runner owns one disposable Mongo 8.0.16 replica set. Every case still applies the accepted
server migrations to a new structured/private database pair, seeds its own synthetic account/policies,
and uses a separate Fastify server, archive, credential home and workspace. No flush, transaction,
restart, lease or provider-evidence assertion is bypassed.

Each test file runs in its own Node process. Cases in a file remain serial because the fixture changes
`Date.now()` to test lease expiry. The former large recovery files are divided by behavior so they do
not leave most workers idle. Docker allocates its loopback port; Fastify binds port zero and uses that
actual port for the server's existing Host validation. Installed-client cases (any `installed*.test.mts`; the go-v1 ones
were removed when the installed commands moved to go-v2) share a tarball built and verified before any workers start. Provider boundaries remain deterministic fixtures.

## Retained go-v1 coverage after launch

Client #129 retires failed
coupled cases whose subject was **continuing an active go-v1 workflow**, not reading
or preserving archived research. Launch-imported unfinished invocations are closed
as abandoned; the go-v1 closure prompts, resolver Restart, nested resume lease
renewal and competing go-v1 workers are not installed command paths. Their former
runtime-only coupled tests remain in Git history. This does not remove the pinned
go-v1 server gate, archive/evidence tests, or any stored-data schema/reader.
Keep explicit submitted-vs-uncalled receipts, terminal contract failures,
quarantined capture bytes, idempotent transfer, input/workspace history, and
profile/revision compatibility assertions. The current launch suite owns the
active resume, lease, cancellation and closure workflow. See #129 for the case list.

## Commands

Routine feedback requires no server or Docker:

```sh
pnpm test
pnpm check
```

Full qualification additionally requires Docker, a real PTY, and a clean, built disposable checkout
of each pinned server: the retained go-v1 server and the launch server named in
`test/helpers/coupled-server.mts`. The launch suite's seed inventory case also needs a clean checkout of
the seed commit named in `test/helpers/seed-inventory.mts`. Their frozen dependencies must already be installed:

```sh
COLDHARVEST_TEST_SERVER_ROOT=/absolute/disposable/legacy-server \
COLDHARVEST_TEST_LAUNCH_SERVER_ROOT=/absolute/disposable/launch-server \
COLDHARVEST_TEST_SEED_ROOT=/absolute/disposable/seed \
COLDHARVEST_TEST_ARTIFACTS=/absolute/owned-parent/new-qualification pnpm test:qualify
```

The owner runs this command on the final clean client revision. It verifies both server pins and the seed pin, then
runs check, real formatter checks, serial installed HTTP-fixture tests, legacy fixture lifecycle checks,
both full coupled suites with six workers, the serial scale suite and a final format check, sequentially.
Only the launch coupled lane retains its actual tested tarball. Success writes a private
`qualification.json` with unchanged client/server/seed commits and trees, phase results and package/manifest
SHA-256 hashes. Failure or interruption produces no success receipt; a retained package alone is not
qualification. The artifact directory must be new, outside all four checkouts, beneath an existing
parent owned by the caller. Unset `NODE_OPTIONS` and `npm_config_node_options`; inherited runtime
options, preloads and test filters are refused. Do not pass name/file filters to the qualification command.
CI runs the first three gates; it cannot claim the private-server
gate. Do not run another build/pack suite in the same checkout concurrently. Packed integration remains
serial because its install/update/rejected-package tests intentionally rebuild `dist`.

The coupled runner defaults to **six workers**, accepts one through six, and supports optional file/name
selection for diagnosis:

```sh
COLDHARVEST_TEST_SERVER_ROOT=/absolute/disposable/server-checkout \
COLDHARVEST_TEST_SEED_ROOT=/absolute/disposable/seed \
  pnpm test:coupled --workers 4 --profile /tmp/ch-profile-unique
COLDHARVEST_TEST_SERVER_ROOT=/absolute/disposable/server-checkout \
  pnpm test:coupled --workers 1 test/coupled/resume-start.test.mts
```

Use a fresh profile directory for each comparison. `run.json` records total wall time, build/pack,
Mongo startup/cleanup, worker time and cleanup outcome. Per-process `cases-*.ndjson` records case
loading, migrations, policy seed, server setup, workflow and teardown. HTTP and filesystem-sync
operations are nested measurements, so **do not add them to the phase totals**. The optional sync
instrumentation awaits the real `FileHandle.sync()`; it never substitutes a successful no-op. Those
operation counters cover the fixture process, not filesystem work inside the installed CLI subprocess.

Name-filtered runs are samples, not full qualification. Missing Docker/server/PTY prerequisites fail
instead of skipping the coupled gate. Ordinary tests never use live providers, the normal database,
the global client installation, or registry publication.

## Cleanup and isolation

`pnpm test:coupled:harness` checks two concurrent fixture processes, distinct databases/ports/files and
independent virtual clocks. Deliberate failure and timeout cases must drain their work and drop both
case databases. The injected 50 ms workflow timeout starts after fixture setup and its ownership
marker; loading/migrations retain a separate 30-second outer bound. SIGTERM tests cancel the runner
while another fixture's sentinel data stays intact.
The harness runs directly in its resource-owning process, with SIGINT/SIGTERM handlers; it is
not launched as a terminable `node --test` file worker. Two additional regressions interrupt
the harness itself during active fixture work and verify container, volume and scratch cleanup
while an unrelated sentinel survives. The parent owns the run's container/volume, records a startup
receipt, and settles or terminates its worker process group before removing resources. Cleanup verifies ownership
labels and exact generated names; it never prunes Docker or touches development projects.

The run directory is removed after successful cleanup, including interrupted workers' scratch files.
If resource cleanup fails, the command fails and prints the retained ownership receipt directory.
An uncatchable parent SIGKILL or host crash cannot execute teardown; keep that receipt for inspection
and remove only the recorded, ownership-verified fixture resources.

## Measurements

Measured on 2026-10-27 on the same WSL/Linux host (24 logical CPUs, about 23.5 GiB RAM), Node 24.12.0,
pnpm 11.25.0, accepted server `edad180404d92b153f57fa12084babb15b7e1748`. The before run used an
unchanged clean checkout of client `1039197f78696254eaeb0907c3e06e1ecb05ba7f`. Build/pack suites ran
sequentially. These measurements qualify deterministic fixtures, not live providers.

| Full suite | Command wall time¹ | Node test runner | Cases | Result |
| --- | ---: | ---: | ---: | --- |
| Original, one worker, Mongo per case | 1,256.08 s (20m56s) | 1,250.32 s | 111 | Pass |
| Shared Mongo, four workers | 317.33 s (5m17s) | 311.78 s | 111 | Pass |
| Shared Mongo, six workers | 244.20 s (4m04s) | 238.70 s | 111 | Pass |

Six workers reduced full command time by **80.6% (about 5.1×)**. All 111 executed test names match the
baseline exactly, with zero failures, cancellations or skips at either optimized setting. Both installed
paths still retain seven executions, two public results and complete archives without extra provider
calls. The unit runner now uses six workers (two before 2026-11-08), and packed integration remains serial.

The tuning sample selected the same 21 workflow cases, including both installed paths, continuation
acknowledgments, concurrent recovery, capacity, admin counting and oversized-manifest retention:

| Sample configuration | Command time, monotonic |
| --- | ---: |
| Original fixture topology, one worker | 300.59 s |
| Shared Mongo, one worker | 260.96 s |
| Shared Mongo, two workers | 128.95 s |
| Shared Mongo, four workers | 80.70 s |
| Shared Mongo, six workers | 63.50 s |

Every sample passed. Node additionally reported one filtered file with no selected cases; it is not
counted among the 21 workflow cases. Full qualification used no name filter. The temporary per-case
comparison mode was retired after profiling; the maintained runner always owns a shared fixture.

The original-topology sample spent 37.61 s starting Mongo, 29.43 s cleaning it up, 54.66 s applying
migrations, 164.90 s in workflows and 6.20 s in the remaining measured fixture phases. Within those
phases, measured HTTP requests took 70.36 s and real filesystem flushes took 1.20 s. This supported
removing repeated process startup and distributing cases, while retaining real migrations, durable
writes and transport. The nineteen file groups replace five original files; cases within each group
stay serial for clock isolation. The two installed paths also share one verified installation.

The six-worker run's slowest cases were oversized-manifest retention (37.51 s), installed API (25.28 s),
installed native (24.77 s), retired default workspace (24.03 s) and dual solve/critique (22.85 s). None
of their timeouts or assertions changed. Four workers used 646.17 s of measured user/system CPU versus
757.81 s with six; six is the faster measured choice with spare CPU on this host. A six-worker snapshot
showed about 2.36 GiB summed runner/worker RSS plus 915 MiB Mongo memory. This is a sample, not a peak
or a memory limit; summed RSS counts shared pages more than once. Lower `--workers` settings are
available for smaller hosts.

The subscription executor tests (`test/subscription.suite.mts`, 514 cases, about 2.6 s each because each starts
a provider emulator) run as four shard files, `test/subscription-1.test.mts` to `-4`. node:test runs one file's
cases one after another, so as one file they took 1,335 s, close to the qualification timeout. Each shard file
calls `useShard` (`test/helpers/shard.mts`) and imports the suite, which registers every fourth top-level test;
the cases, their timeouts and their assertions are unchanged. The four shards together took 226–260 s at six workers
(2026-12-13: 513 passed, 1 skipped, as the single file). Add a case to the suite as `shard()(name, …)`, not to a
shard file: `shard()` hands back node:test's `test` (or a no-op for another shard's case) and the call stays at the
suite's line, so each case keeps its own location for `--test-rerun-failures`. The suite imported without a shard
registers nothing. `shard(group)` registers every case of one named group in the same shard, so they run one after
another: the live- and incomplete-inventory cases, which build thousands of files at once, and the cases with a 2.5 s deadline that
such load overran on the 3-core macOS runner are one group. Every other case keeps its shard.

¹ Full command times and CPU figures come from `/usr/bin/time -v`; Node runner time excludes parent
packing and Mongo lifecycle work. GNU time and the monotonic wrapper differ slightly on this host.
The CPU figures exclude the Docker daemon/container. Largest-process RSS was about 0.49 GiB; it is
not aggregate memory.

Raw logs, phase records, resource samples, source inventory and exact test-name comparisons are kept
outside Git under `~/.local/state/coldharvest-test-performance/issue7-20261027/`. The instrumented
comparison source is preserved as `profiling-source.tar.gz` (SHA-256
`4caddc5905c985016f287dc0cdc6c6acd148778018d47622d8b8036638f3d5cf`). `comparisons.json`,
`full-runs.json` and `coverage-comparison.json` identify the commands and outcomes. The lifecycle
qualification originally passed all four cases; the interruption fix extends the maintained suite to
six. Its earlier profiling prototype additionally tested cancellation of the now-retired per-case mode.

The execution-limit follow-up added two real native-adapter/server cases for overflow reporting and
lost-acknowledgment recovery, bringing that historical suite to 113 cases. Issue #11 adds role-profile,
privacy, continuation, rollover and replay coverage; use its exact qualification receipt for current
counts. The measurements above refer to the unchanged 111-case issue #7 comparison.

The installed lane has sixteen serial cases sharing one verified tarball: two legacy seed-setting
refusals plus eight go-v1.5 native cases (each provider as default, solo/dual, computation on/off)
and four API cases (each default, solo/dual, computation off), plus two reliability recovery cases. Dual cases cover explicit seed on/off;
solo cases preserve a pre-seed setup record to test never-answered upgrade behavior. Other cases
drive setup through a real PTY. Login, `go`, completed `resume` and `sync` run outside the checkout.
An external-call barrier proves dual solves overlap. Checks cover independent contexts, exact-result
critiques including computation logs/files, private input ACKs, role limits, retained executions and
complete archives. Provider responses remain synthetic. The recovery cases retain old128/live129/final104 and
new256/live257/final104 evidence, lost failure acknowledgments, server/client restart, transfer-only
sync, real-terminal default-no handling of the unknown solve, and explicit synthetic abandonment
before the remaining opposite-provider critique. Legacy setup uses a real old-capability start
and native preparation before policy rotation; the installed client resumes its retained private
journal/cache without rewriting negotiation. Those two heavier cases use an explicit 240-second
per-command deadline and an advancing isolated fixture clock matching their CLI subprocesses;
the other installed commands retain 90 seconds and existing virtual-clock behavior.
The full maintained suite additionally exercises all shared classification vectors through the
actual source executors, lost ACKs, restart, policy rollover and archive recovery. Those source
cases are separate from the installed CLI paths; neither is live model qualification. The formerly
deferred profile/replay files now consume go-v1.4 plans without blanket contract-transition skips.

For exact-package operator handoff, set `COLDHARVEST_TEST_ARTIFACTS` to a **new absolute
directory** beneath an existing owned parent when running `pnpm test:qualify` or the
installed coupled lane. The parent runner copies its verified tarball and writes a
relocated `packed.json` before workers install it. Workers use that retained manifest;
fixture cleanup removes only the fixture, not this explicitly requested artifact.
A failed test still leaves an artifact, which is not qualified until the full receipt
passes. Record both tarball and manifest SHA-256. Never repack afterward and assume
identical bytes or bind an old package to a new source commit.
Selections excluding the installed test file explicitly report that no package was retained.

## Installed fixture toolchain

Packed installs and CLI subprocess fixtures use `test/helpers/toolchain.mts`. Its fresh PATH
contains explicit Node/npm wrappers (and pnpm when requested) and selected system tools, plus each case's own command
or install directories. It never adds the directory beside Node or the ambient PATH: a legitimate
owner-installed `ch` there must not shadow a fixture. npm is resolved from the selected Node
installation; explicitly requested pnpm keeps its original executable/shim location and must report the repository pin.
Temporary pnpm installs and existing offline/cache settings remain usable. Prefixes and wrappers
are removed with the fixture; the original executables are never replaced or removed.

The regression runs a copied Node with an incompatible adjacent `ch`, checks offline packed installs with the caller’s existing npm cache/configuration
and real shortcut ownership, and verifies the alien command survives cleanup. Build/pack still runs
before coupled workers and packed integration remains serial. Platform PTY skips remain explicit;
this isolation does not make macOS a Linux native-computation or full coupled qualification host.
