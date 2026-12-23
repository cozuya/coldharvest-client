# Client CI

`Client checks` (`.github/workflows/ci.yml`) runs on **GitHub-hosted runners only**: one `client-checks-<os>` job on
`ubuntu-24.04` for every push to `main`, pull request and manual dispatch, and on `macos-15` for a manual dispatch
only. Hosted macOS runners can be short of capacity, and a job no runner takes is cancelled, which would fail the check
of every push to `main`. To run the macOS checks, dispatch the workflow (for example on `main` before a release). A
release builds and checks its macOS archive on a hosted macOS runner of its own (`release-darwin.yml`), independent of
these checks. Every job has a time limit. This repository is public, and a pull request (a fork's included) can
change the workflow it runs, so no workflow may name a self-hosted runner; `test/ci-lanes.test.mts` checks every
workflow for that. Pull requests get the read-only
`contents: read` token and no secrets. A newer push to a branch or pull request cancels its queued or running check;
a rerun (attempt 2 or later) is in a group of its own.

On each runner, Node **24.12.0** then **current 24** run sequentially. Both must pass frozen installation,
`pnpm check`, `pnpm format:test`, `pnpm test:integration` and source cleanliness/identity checks. A failed minimum
lane still allows the current lane to provide diagnostics; any failed, skipped, cancelled or missing lane keeps the
job from passing. Current 24 is resolved afresh by `setup-node` (`check-latest: true`). The job has a 150-minute
deadline. The check names are `client-checks-ubuntu-24.04` and `client-checks-macos-15`; a push to `main` and a pull
request have only the first, so a branch rule requires that one.

Every run creates a private, short `/tmp/ch-client.*` directory, with separate local source clones, `node_modules`,
build output, selected Node/npm/pnpm wrappers, pnpm stores, npm configuration/cache/prefix and temporary files for
each lane. The source-only `scripts/ci-lanes.mts` uses the repository pnpm pin. The pnpm setup actions also have
separate bootstrap stores, caches and configuration. The lane wrapper exports the pinned pnpm's store setting rather
than passing an install-only flag to package scripts.

Each lane needs Git supporting `--no-lazy-fetch` for the ordinary observer tests. A hosted macOS image's system Git
predates it, so the workflow sets `CH_CI_GIT` to the first Git on the runner's PATH that has it, and the lanes use
that one alone; without one, they use the system Git.
Each lane probes that capability before clone/install and fails with a prerequisite message
if unavailable; all observer coverage stays enabled. Apart from `CH_CI_GIT`, the lane's system search is
`/usr/bin:/bin:/usr/sbin:/sbin`. Check a Git with `<git> --no-lazy-fetch version`; the workflow never installs or
upgrades Git.

A lane runs `pnpm test` with six test files at once, or one per core on a runner with fewer (a hosted macOS
runner has three), through `CH_TEST_CONCURRENCY`; a test's own deadlines are then not spent waiting for a core.
Outside a lane, `pnpm test` runs six.

The job summary records SHA/tree, runner OS, actual Node versions, run/attempt and both
lane outcomes. Complete command logs and per-lane receipts are retained as the seven-day
`client-checks-<os>-<run>-<attempt>` artifact, containing only the results directory. The temporary
root is removed after successful artifact upload; if upload fails or the runner dies,
retain the printed root for inspection. Before removing it manually, verify its
`.client-ci-owned` run/attempt marker and that no command from that run remains active.
A partial receipt with pending/running commands is incomplete, never reusable success.
If Node setup fails before either interpreter is available, the report step may also fail;
the setup failure remains visible and cannot yield a passing job.

Platform-specific exclusions stay explicit in the original test logs. macOS does not
run Linux native-computation or util-linux PTY cases. Ordinary CI does not replace the installed-client, Fastify/isolated-Mongo and harness
[qualification gate](test-performance.md), which needs the private companion server and runs outside it. Tests use deterministic provider fixtures;
live provider inference is a separate operator action.

The standalone archives (`.github/workflows/standalone.yml`) also build on GitHub-hosted runners, inside the release
pipeline (`.github/workflows/release.yml`, started by a `v*` tag) or a manual dispatch; see [release](release.md). The macOS
archive job (run by `release-darwin.yml`) also runs the novelty check's open-PDF reader test
(`test/novelty-pdf.test.mts`, PDFKit under `sandbox-exec`), which never skips on Apple silicon.
