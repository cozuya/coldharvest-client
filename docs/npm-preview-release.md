# Offline preview release

The owner authorized one public publication of `coldharvest@0.1.0-alpha.0` under
`next` on 2026-10-28. The root package remains private and development-only.
Only `npm-preview/` may supply this release. Do not publish the root package or
explicitly set/change `latest`. This is not authorization for automated or subsequent releases.

**First-publication constraint:** [npm CLI issue #8490](https://github.com/npm/cli/issues/8490)
records npm's maintainer confirmation that the registry creates `latest` on a
name's first publication even when another tag is requested, and a report that
removing `latest` is rejected. The original task requires leaving `latest` unset.
Do not publish until the owner explicitly accepts this registry-side effect;
`--tag next` alone cannot guarantee that original requirement. Do not publish a
second placeholder, attempt to delete `latest`, or weaken authentication to work
around it. The release PR must record the owner's decision and actual tags.

From the repository root, use the pinned pnpm and Node 24.12+:

```sh
pnpm install --frozen-lockfile
pnpm format
pnpm check
pnpm format:test
```

`pnpm check` includes the serial preview build/test suite. It creates only
synthetic exports, verifies traversal/symlink/metadata handling, packs the public
package, checks the exact six-file tarball, and installs into a temporary npm
prefix. It never publishes or replaces a global development install. The preview
uses the root's pinned TypeScript/Clack versions without its private dependencies.

Review the candidate and resolve material findings before release; keep it stable while it is reviewed.
Commit on a focused branch and open a PR; do not merge automatically.

After checks/review, pack the built preview into an ignored output directory:

```sh
mkdir -p local-pack/npm-preview
cd npm-preview
npm pack --ignore-scripts --pack-destination ../local-pack/npm-preview
cd ..
tar -tzf local-pack/npm-preview/coldharvest-0.1.0-alpha.0.tgz
sha256sum local-pack/npm-preview/coldharvest-0.1.0-alpha.0.tgz
```

Expected contents: `package.json`, `README.md`, `LICENSE`, `dist/cli.js`,
`dist/inspect.js`, `dist/ui.js`, all beneath `package/`. No install scripts, `ch`
alias, private contracts, profile, tests, prompts, run data, config or build tools.

Check the official registry and authenticated owner immediately before release:

```sh
npm config get registry
npm whoami --registry=https://registry.npmjs.org/
npm view coldharvest versions dist-tags maintainers --json --registry=https://registry.npmjs.org/
```

A 404 does not establish account authorization; a successful login and publication
are needed. If login is required, use ordinary interactive authentication/2FA:
`npm login --auth-type=web --registry=https://registry.npmjs.org/`.
Never create a publishing token or weaken account security. If the name belongs
to someone else, stop. Never reuse an existing version.

Publish the exact reviewed tarball once, under the owner's authorization:

```sh
npm publish ./local-pack/npm-preview/coldharvest-0.1.0-alpha.0.tgz --tag next --access public --registry=https://registry.npmjs.org/
```

Verify the version, `next`, maintainers and actual `latest` state against the
registry; report any registry-created `latest` explicitly. Compare the downloaded public tarball SHA-256 with the
reviewed tarball, then install `coldharvest@next` into another disposable npm
prefix and run help, version and inspection. Record the source commit, SHA-256,
owner, actual publication/installation results and any pending action in the PR.
Do not describe a dry run, authentication failure or pending review as publication.
