# Releasing coldharvest 0.1.0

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
"$scratch/prefix/bin/coldharvest" --help           # ends: Service: https://coldharvest.io. …
"$scratch/prefix/bin/coldharvest" alias status     # ready; with another ch on PATH (your own install) it names that one
```

Do this in a new shell, or unset the variables afterwards. npm 11 warns that the package's `postinstall` (the
optional `ch` shortcut) is not covered by `allowScripts`; it still runs. In a terminal, `"$scratch/prefix/bin/coldharvest"
go` should show the notice and the `Continue?` prompt. Choose **Cancel** there: continuing starts real research
on the hosted service, which is a separate decision, not part of this check.

## 5. Publish to npm

```sh
npm login --registry=https://registry.npmjs.org/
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
git tag -a v0.1.0 "$released" -m "coldharvest 0.1.0"
git push origin v0.1.0
# Stop here unless this prints the released commit.
git ls-remote origin 'refs/tags/v0.1.0^{}'
```

The tag starts **Standalone archives** (`.github/workflows/standalone.yml`, #169). On GitHub-hosted runners it builds
`coldharvest-0.1.0-<platform>-<arch>.tar.gz` for Linux (x64, arm64) and macOS (Apple silicon): the release
package with its dependencies and the official Node 24.12.0, checked on each target with no Node on PATH. It
attaches them with `SHA256SUMS` to a **draft** release for the tag. While the repository is private, those runners
bill Actions minutes (macOS at a higher rate). When the run has finished, add the npm package and the notes, then
publish the draft:

```sh
gh release upload v0.1.0 ./release-pack/coldharvest-0.1.0.tgz
cat > release-notes.md <<'NOTES'
npm install -g coldharvest, or npx coldharvest go. Without Node.js: the standalone archive for your platform (README).
SHA-256 of the npm package: <sha256 from step 3>; the archives' are in SHA256SUMS.

What you need:

- Claude Code or Codex, or both, which ColdHarvest works through (`coldharvest setup` offers a guided install);
- Linux or WSL2 with Bubblewrap and `prlimit` (Debian and Ubuntu: `sudo apt install bubblewrap util-linux`), or
  Apple silicon macOS with the developer tools (`xcode-select --install`);
- Node.js 24.12 or later, for the npm install (not for a standalone archive);
- for `verify` only, the Lean toolchain, which `coldharvest verify` installs itself after asking (about a 5 GB
  download, 11 GiB on disk; a fresh macOS install needs 21 GiB free), on Linux x86_64 (including WSL2) or Apple
  silicon macOS.

Model use is paid through a subscription signed in to that tool or an API key.
NOTES
gh release edit v0.1.0 --title "coldharvest 0.1.0" --notes-file release-notes.md
gh release edit v0.1.0 --draft=false
```

The "What you need" list is the README's, word for word; change both together.

If a draft release was made first, the workflow uploads to it instead; it never changes a published release. Intel Macs
get no archive: they cannot run solves. The archives are unsigned: there is no Apple
Developer account (owner, #169), and the README gives the one line for the macOS warning. There is no native
Windows build; on Windows, WSL uses the Linux archive. `pnpm pack:binary` builds the archive for the machine it
runs on (Node 24.12.0 only), and `node --test test/standalone/archive.test.mts` checks one built for an unreachable
origin.
