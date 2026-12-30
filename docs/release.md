# Releasing coldharvest

A release is one pipeline, **Release** (`.github/workflows/release.yml`). The owner's whole part is to approve it.
The manual path below remains the fallback.

## The release pipeline

1. **The bump commit** on `main` sets `RELEASE_VERSION` in `scripts/pack-release.mts` and the archive names in
   `README.md`, `npm/README.md`, this repository's `docs/development.md` and `test/pack-release.test.mts`. It adds
   `release-notes/X.Y.Z.md`: what changed, then the README's "What you need" list with Node.js said to be for the npm
   install only (`test/release-notes.test.mts` checks the list). The pipeline puts the install steps
   (`docs/release-install.md`, with this version's file names) above it and the package's SHA-256 below it.
   Before tagging, the release gates of step 0 below hold for that commit: the service is up, the release canaries
   have passed, and the full validation and exact-revision qualification have passed. The pipeline does not run
   them (it makes no provider calls).
2. **Pack it yourself** from a fresh clone of that commit, under `umask 022` as CI packs
   (`umask 022; pnpm install --frozen-lockfile; pnpm pack:release`), and note the printed SHA-256. The pack is
   deterministic: CI packs the same bytes. File modes are part of those bytes, hence the umask.
3. **Push an annotated tag** on that commit whose message carries the checksum:
   ```sh
   git tag -a vX.Y.Z <bump commit> -m "coldharvest X.Y.Z" -m "sha256: <64 hex from step 2>"
   git push origin vX.Y.Z
   ```
   Tags are `vMAJOR.MINOR.PATCH`, or a numbered `-alpha.N`, `-beta.N` or `-rc.N` prerelease.
4. **The pipeline checks and builds**, before anything is published:
   - the tag is annotated, on `main`, and names the version that commit packs;
   - `pnpm pack:release` packs and audits the npm package, and its SHA-256 must equal the tag's `sha256:` line;
   - the commit has `release-notes/X.Y.Z.md`;
   - the two Linux standalone archives build and are checked on their own runners (`standalone.yml`); the macOS
     one comes after the release (below).
5. **The owner approves** the `npm` deployment in the run (Review deployments → Approve). Nothing is published
   before this, and everything published afterwards was built above.
6. **The pipeline publishes the tarball to npm** by trusted publishing (OIDC). No token or secret exists, and npm adds
   provenance. A plain version goes to the `latest` tag; a prerelease goes to `next`, with a GitHub prerelease whose
   install lines name the version. `next` now points to the offline inspector alpha (step 0): the first prerelease
   moves it, so decide about the inspector first.
   If that version is already on npm with exactly these bytes (the fallback below), it is not published again; with
   other bytes, the run stops.
7. **It waits until the registry serves exactly those bytes** (sha1 and sha256), for up to 30 minutes, logging the
   listing and the tarball download separately; then it publishes the GitHub release:
   the Linux archives, `SHA256SUMS`, the npm tarball, and the notes. A published release for the tag is never changed
   but to attach its macOS archive (below); a draft left by an interrupted run is completed.
8. **Raise the update notice on the service** once a stable release's macOS archive is attached too: in the server
   repository, `docs/launch-operator-handoff.md` (first entry) sets two values in
   `packages/accounts/src/client-release.ts` together: `releasedClientVersion` to this release's number, and
   `releasedClientContract` to the `revision` in its `vendor/contracts-source.json`. Every reply then names the release
   (`x-coldharvest-release`), which `ch` from 0.1.34 on compares with its own version; older ones compare the contract.
   Without it, nobody is told that they are out of date. A prerelease skips this step.

**The macOS archive comes last.** Hosted macOS (Apple silicon) runners can be short of capacity, and a job no runner
takes fails ("The job was not acquired by Runner of type hosted") or waits in the queue. So npm and the GitHub release
wait for the Linux archives only. The release is published with them, a `SHA256SUMS` for them, the commit it was built
from, and the line "The macOS (Apple silicon) archive is not attached yet: on a Mac, install with npm until it is."
The run's last job, `archive-darwin`, then starts **Release macOS archive** (`.github/workflows/release-darwin.yml`) in
a run of its own, so a wait for a macOS runner holds back no later release. That run builds and checks the macOS
archive for the commit the release names, checks the release's Linux archives against `SHA256SUMS`, uploads the macOS
archive with a `SHA256SUMS` that lists all three (staged first as `SHA256SUMS.next`, so the list is never lost), and
removes that line. It changes nothing else, and nothing on npm. If no macOS runner takes its job, it fails alone; once
macOS runners are available, choose **Re-run all jobs** on it, or start it from `main` for the tag
(`gh workflow run release-darwin.yml --ref main -f tag=v0.1.8`). Run again, it finishes whatever an interrupted run
left undone. A manual dry run of `release.yml` builds the Linux archives only. There are no self-hosted runners: the
repository is public.

Before publishing to npm, the pipeline checks again that the tag names the commit it packed: a tag moved or deleted
while the run waited publishes nothing. If a run fails after its approval, fix the cause and choose **Re-run failed
jobs**: the npm step publishes nothing again when the registry already has exactly these bytes.

One release runs at a time, and a running release is never cancelled; dry runs queue separately. GitHub keeps only
one waiting run per queue, so push one release tag at a time: a third tag pushed while one release runs and another
waits replaces the waiting one (choose **Re-run all jobs** on it afterwards). The workflow runs only in
`cozuya/coldharvest-client`, on GitHub-hosted runners, with every action pinned to a commit. Only the approved publish
job can request an OIDC token, and only the release job can write to the repository; `archive-darwin` may only start
**Release macOS archive**, whose `attach` job may only upload the macOS archive and `SHA256SUMS` and edit the notes.

### Dry run

A manual run of **Release** is always a dry run of an existing tag. It does everything above, including waiting for
an approval, but runs `npm publish --dry-run`, creates or changes no release, and keeps the package, notes and
archives as run artifacts. It is dispatched from `main`, which the `npm` environment does not admit, so it waits
for approval in the `npm-dry-run` environment instead. The trusted publisher names only `npm`, so nothing a dry run
holds can publish. For a tag whose message has no `sha256:` line (any before 0.1.4), give the expected
checksum:

```sh
gh workflow run release.yml --repo cozuya/coldharvest-client --ref main \
  -f tag=v0.1.3 -f dry_run=true -f sha256=9152caa789bc4575bd9795068089b58e09fd9269e9859820e1c6b55fd866f132
```

### One-time setup (owner)

- **npm:** npmjs.com → Packages → `coldharvest` → Settings → Trusted publishing (the "Trusted Publisher" section).
  Under "Select your publisher", choose GitHub Actions and enter:
  - Organization or user: `cozuya`
  - Repository: `coldharvest-client`
  - Workflow filename: `release.yml` (the file name only)
  - Environment name: `npm`

  Allow direct `npm publish`, not only staged publishing. The fields are case-sensitive, and npm does not check them
  when you save. A new trusted publisher expires unless it publishes within 2 days, so add it shortly before the
  first release that uses it. Once a release has published this way, you can set Settings → Publishing access to
  "Require two-factor authentication and disallow tokens".
- **GitHub:** the repository's Settings → Environments → New environment `npm`:
  - Required reviewers: `cozuya`. Leave "Prevent self-review" off: the tag is pushed under that account.
  - Deployment branches and tags: Selected branches and tags, with the tag rule `v*` only.

  Then a second environment, `npm-dry-run`, for dry runs: required reviewer `cozuya`, "Prevent self-review" off,
  and Deployment branches and tags: Selected branches and tags, with the branch rule `main` only.

## Fallback: the manual path

If the pipeline cannot publish to npm (for example, trusted publishing is not set up), publish the same tarball by
hand (steps 0–6 below). Then, if the tag is not pushed yet, push it as in step 3 above; if a run for it already
failed, choose **Re-run failed jobs** on that run (pushing the same tag again starts nothing). The pipeline then
finds exactly those bytes on npm, publishes nothing again, and makes the GitHub release. If the pipeline itself
cannot run, finish with step 7 below.

Every step below is **owner only**. Agents prepare and check the package; they do not change repository
visibility, publish to npm, push tags or create GitHub releases. Run the steps in order. Each one says what you
should see.

## 0. Before you start

- **The service is up.** `https://coldharvest.io/v2/` answers, and the hosted `CH_TERMS_VERSION` is `2026-12-14`,
  the same as `RELEASE_TERMS_VERSION` in `src/profile.ts`. A release build's first run accepts exactly that
  Terms version, and the service refuses new guests under any other. While the domain is parked, `coldharvest
  login` waits about 10 seconds, then prints `Service request failed: timeout.` and exits with status 4. It does
  not print a stack trace, but nothing works.
- **The release canaries have passed.** A release needs a passing long-haul check and a passing pipeline check
  (`scripts/live-gate.mts`; commands in `docs/local-research-development.md`). Have the receipts of both, run on
  the commit you are releasing or on one with the same lease, session, counting, capture, workflow and recovery
  code.
- **The full validation has passed on this commit:** the full suites and the exact-revision qualification
  (`docs/test-performance.md`).
- **You can publish the name on the public registry.**
  `npm view coldharvest maintainers --registry=https://registry.npmjs.org/` lists your npm account. The name
  already holds `0.0.0-stage` and `0.1.0-alpha.0`; `latest` and `next` point to the alpha. The alpha is the
  offline export inspector: its README tells people to install `coldharvest@next` for `coldharvest inspect`,
  which 0.1.0 does not have.
- **2FA is on.** Your npm account has two-factor authentication enabled for publishing.

## 1. Check what the repository exposes

The repository is public, and so are its workflow runs, logs and artifacts. Before each release:
- **GitHub-hosted runners only.** Every job in `.github/workflows/` runs on a GitHub-hosted runner; a pull request,
  a fork's included, can change a workflow, so a self-hosted runner would run anyone's code on your machine.
  `test/ci-lanes.test.mts` checks the workflow files, and the repository must have no runners of its own, from
  before its first workflow run (a pull request's workflow can name any label a registered runner has):
  ```sh
  gh api repos/cozuya/coldharvest-client/actions/runners --jq .total_count   # 0
  ```
- **No secrets in what you add.** Tests and fixtures use synthetic keys only (`sk-SYNTHETIC-…`). Credentials,
  transcripts, local config and raw captures stay out of the repository.

## 2. Use the release commit's own checkout

Build from a clean checkout of the exact commit you will tag, on `main` of `cozuya/coldharvest-client`.

## 3. Build and audit the package

From a clean checkout of the `main` commit you are releasing:

```sh
pnpm install --frozen-lockfile
pnpm pack:release
sha256sum ./release-pack/coldharvest-0.1.0.tgz
```

It prints `Packed the ColdHarvest release 0.1.0 for https://coldharvest.io.` and `Terms: 2026-12-14`. The audit
must pass, or nothing is packed. It checks:
- the runtime allowlist;
- the release origin and the Terms version;
- the npm README, the Apache-2.0 LICENSE and the NOTICE (the bundled contract artifact's licence, and Zod's);
- no ColdHarvest test or fixture files (the bundled `zod` keeps its own published sources, tests included);
- no credentials.

Write down the SHA-256. The 2026-12-13 rehearsal (main `ab5856a`) produced:
- 1,167 files: 3.6 MB packed, 22 MB unpacked (44 MB installed with its npm dependencies);
- `engines.node` `>=24.12.0`;
- no source maps and no local paths.

## 4. Check a clean install of that tarball

Always give npm a path that starts with `./` or `/`. npm reads `release-pack/coldharvest-0.1.0.tgz` without one
as a GitHub repository.

```sh
scratch=$(mktemp -d)
export PATH="$scratch/prefix/bin:$PATH" HOME=$scratch XDG_CONFIG_HOME=$scratch/config XDG_STATE_HOME=$scratch/state XDG_DATA_HOME=$scratch/data \
  XDG_CACHE_HOME=$scratch/cache npm_config_cache=$scratch/npm-cache
npm install -g --prefix "$scratch/prefix" ./release-pack/coldharvest-0.1.0.tgz
"$scratch/prefix/bin/coldharvest" --version        # 0.1.0
"$scratch/prefix/bin/coldharvest" --help           # ends: Resume reconciles only the latest invocation. Service: https://coldharvest.io
"$scratch/prefix/bin/coldharvest" alias status     # ready; with another ch on PATH (your own install) it names that one
```

Do this in a new shell, or unset the variables afterwards. The package runs no install script (since 0.1.25), so npm
has none to warn about; the first command adds `ch`. In a terminal, `"$scratch/prefix/bin/coldharvest"
go` should show the notice and the `Continue?` prompt. Choose **Cancel** there: continuing starts real research
on the hosted service, which is a separate decision, not part of this check.

## 5. Publish to npm

```sh
npm login --registry=https://registry.npmjs.org/
# A prerelease (X.Y.Z-alpha.N, -beta.N, -rc.N) goes to `next`, as the pipeline would publish it, not `latest`.
npm publish ./release-pack/coldharvest-0.1.0.tgz --registry=https://registry.npmjs.org/ --tag latest --otp <code>
npm view coldharvest dist-tags --registry=https://registry.npmjs.org/   # latest: '0.1.0'
```

Publish the tarball you audited, not the checkout: `pnpm pack:release` rewrites the manifest, and the checkout's
`package.json` is `private`.

Leave `next` and `0.1.0-alpha.0` as they are while the offline inspector should stay installable. If you retire
the inspector, run:
```sh
npm dist-tag rm coldharvest next --registry=https://registry.npmjs.org/ --otp <code>
npm deprecate coldharvest@0.1.0-alpha.0 "The offline export inspector. Install exactly this version for coldharvest inspect." --registry=https://registry.npmjs.org/ --otp <code>
```

Either way, retire the empty stage version:

```sh
npm deprecate coldharvest@0.0.0-stage "Placeholder. Install coldharvest@latest." --registry=https://registry.npmjs.org/ --otp <code>
```

**Provenance.** npm provenance only works when the package is published from a supported CI provider, such as a
GitHub-hosted Actions runner with an OIDC token. A publish from your machine cannot carry it. Recommended:
publish 0.1.0 by hand as above, with 2FA. Set up npm trusted publishing from a GitHub-hosted workflow for later
releases, once the repository is public.

## 6. Check that the registry has exactly the audited bytes

```sh
check=$(mktemp -d)
npm pack coldharvest@0.1.0 --registry=https://registry.npmjs.org/ --pack-destination "$check"
sha256sum "$check/coldharvest-0.1.0.tgz"   # must equal the SHA-256 from step 3
```

Then repeat the `--version` and `--help` checks of step 4 with
`npx --yes --registry=https://registry.npmjs.org/ coldharvest@0.1.0`, in a fresh `$scratch`.

## 7. Tag and attach the package to a GitHub release

```sh
released=<released commit>
# The sha256 line is the package's, from step 3: the tag starts the release pipeline, which checks it.
git tag -a v0.1.0 "$released" -m "coldharvest 0.1.0" -m "sha256: <sha256 from step 3>"
git push origin v0.1.0
# Stop here unless this prints the released commit.
git ls-remote origin 'refs/tags/v0.1.0^{}'
```

The push starts the release pipeline, which finds the package already on npm and makes the GitHub release: wait
for it, and stop there when it succeeds. Only if the pipeline cannot run at all, run **Standalone archives**
(`.github/workflows/standalone.yml`, #169) by hand on the tag (`gh workflow run standalone.yml --ref v0.1.0`). On
GitHub-hosted runners it builds
`coldharvest-0.1.0-<platform>-<arch>.tar.gz` for Linux (x64, arm64) and macOS (Apple silicon): the release
package with its dependencies and the official Node 24.12.0, checked on each target with no Node on PATH. It
keeps them as run artifacts. When the run has finished, create the release with them, the npm package and the
notes:

```sh
gh run download <run id> --repo cozuya/coldharvest-client --pattern 'standalone-*' --dir assets
mv assets/standalone-*/coldharvest-0.1.0-*.tar.gz assets/
(cd assets && sha256sum coldharvest-0.1.0-*.tar.gz > SHA256SUMS && cat SHA256SUMS)
cat > release-notes.md <<'NOTES'
npm install -g coldharvest, or npx coldharvest go. Without Node.js: the standalone archive for your platform (README).
SHA-256 of the npm package: <sha256 from step 3>; the archives' are in SHA256SUMS.

What you need:

- Claude Code or Codex, or both, which ColdHarvest works through (`coldharvest setup` offers a guided install);
- Linux or WSL2 with Bubblewrap and `prlimit` (Debian and Ubuntu: `sudo apt install bubblewrap util-linux`), or
  Apple silicon macOS with the developer tools (`xcode-select --install`). Where the sandbox cannot start, solves still
  run, without computation, and the run says so;
- Node.js 24.12 or later, for the npm install (not for a standalone archive);
- for `verify` only, the Lean toolchain, which `coldharvest verify` installs on first use (about a 5 GB
  download, 11 GiB on disk; a fresh macOS install needs 21 GiB free), on Linux x86_64 (including WSL2) or Apple
  silicon macOS.

Model use is paid through a subscription signed in to that tool or an API key.
NOTES
gh release create v0.1.0 --repo cozuya/coldharvest-client --verify-tag \
  --title "coldharvest 0.1.0" --notes-file release-notes.md \
  assets/coldharvest-0.1.0-*.tar.gz assets/SHA256SUMS ./release-pack/coldharvest-0.1.0.tgz
```

The "What you need" list is the README's, word for word; change both together.

Intel Macs
get no archive: they cannot run solves. The archives are unsigned: there is no Apple
Developer account (owner, #169), and the README gives the one line for the macOS warning. There is no native
Windows build; on Windows, WSL uses the Linux archive. `pnpm pack:binary` builds the archive for the machine it
runs on (Node 24.12.0 only), and `node --test test/standalone/archive.test.mts` checks one built for an unreachable
origin.
