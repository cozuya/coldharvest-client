# Scaffold validation boundary

> **Historical record (October 2026).** This describes how the initial scaffold was generated and
> validated before the repository existed. The one-time `scripts/create-github.sh` bootstrap that
> created the private repository and issue #1 has been retired: its npm/Node 22 steps would now
> recreate an npm lockfile and no longer match issue #1. Current development uses pnpm and Node
> 24.12+; see the README and `docs/formatting.md`.

The creation environment has Node 22.16.0 and TypeScript 5.8.3, but cannot resolve npm
registry DNS and does not have @clack/prompts installed. The generated repository therefore
cannot honestly claim a full dependency-installed `npm run check` or interactive Clack
preview has run in that environment.

Checks performed there:
- Dependency-free package/shortcut tests.
- TypeScript syntax transpilation using the available compiler (not full type checking).
- Non-TTY CLI smoke tests against that generated JavaScript.
- JavaScript and Bash syntax checks.
- npm tarball allowlist dry-run against the generated JavaScript (no publication).

The bootstrap script performs a real `npm install --ignore-scripts`, writes the actual
lockfile, and requires the full `npm run check` to succeed before creating/pushing the
private GitHub repository. CI repeats the full check on Node 22 and 24.

The GitHub connector available in the creation conversation could edit existing repositories
and issues but did not expose repository creation. Remote creation/publication of the spec
is performed by the user's explicitly run bootstrap script, not falsely reported as done.
