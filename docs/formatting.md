# Development formatting

Run these commands in the client development checkout:

```text
pnpm install --frozen-lockfile
pnpm format
pnpm format:check
pnpm format:test
pnpm hooks:doctor
```

Biome is pinned to **2.5.13**. Formatting uses spaces (2), 120 columns, LF, semicolons, ES5 trailing
commas, and single JavaScript quotes. Lint and assist (including import organization) are disabled.
There is no Markdown/YAML formatter: `docs/`, `README.md`, and `.github/` YAML are not claimed as
formatted. The package commands, the Codex Stop hook, and the Claude Stop hook use the same Node
implementation and the same scope in `biome.json`.

| Command | Effect |
| --- | --- |
| `pnpm format` | Writes formatting for every eligible file, then verifies it. |
| `pnpm format:check` | Non-mutating check; fails on drift. Part of `pnpm check` and CI. |
| `pnpm format:files` | Prints the exact current eligible file list. |
| `pnpm format:test` | Fixture tests plus the real pinned Biome through both hook launchers. |
| `pnpm hooks:doctor` | Reports hook/editor configuration and prerequisites (not live dispatch). |
| `pnpm hooks:smoke prepare\|verify\|cleanup` | Disposable sentinel for a real harness or editor check. |

Only the exact local pinned Biome in `node_modules` is used. There is no `npx` download or global
formatter fallback. Formatter errors, signals, and timeouts are failures; a timeout also terminates
the native Biome process, so nothing keeps writing after a failure is reported. Formatting never
stages or commits files.

## When to format

- **Editor saves:** the committed workspace settings format supported files on save (below).
- **Agent edits:** agents write files directly, so editor save formatting does not apply. Run
  `pnpm format` after editing, before review, and before a checkpoint commit. The Stop hooks below
  also format changed source when a trusted agent turn ends.
- **Review/commit:** run `pnpm format:check` (included in `pnpm check`). Do not let an editor or Stop
  hook change files while a review is reading them; any later formatting change needs fresh checks.

## Scope

Positive ownership covers supported source/config files under `src/`, `scripts/`, `test/`, and
`types/`, plus the listed root configs (`package.json`, `biome.json`, `tsconfig*.json`), both hook
configurations, and the VS Code workspace files. `test/fixtures/` is reserved for byte-exact
fixtures and excluded.

Generated `dist/`, `node_modules/`, the lockfile, packed tarballs, research/result workspaces,
`.ch`/`.coldharvest` metadata, private inputs, artifacts, coverage, CRBuddy state and docs are
outside the scope. The selector also respects Git ignores and vetoes files marked `-text` in
`.gitattributes`. It skips deleted files, symlinks, and files reached through symlinked directories.

`files.includes` uses a deliberately small shared grammar: exact file paths, `tree/**`, and `!!path`
exclusions. The Node selector rejects other patterns instead of guessing at their meaning. Use the
package commands for the full contract; a raw Biome invocation does not apply the Git-attribute and
symlink checks.

## Editor: format on save (VS Code on WSL)

`.vscode/settings.json` makes `biomejs.biome` the formatter for JavaScript, TypeScript, JSON and
JSONC, enables `editor.formatOnSave` with full-file formatting, disables fix-all and organize-import
save actions, and turns format-on-save off for Markdown, YAML and shell scripts.
`.vscode/extensions.json` recommends the Biome extension. These are workspace settings only; no
user-global editor setting is changed.

On WSL, open the checkout through the WSL remote so the extension runs on Linux and finds the
project's Linux Biome binary in `node_modules`:

1. In the WSL shell: `cd ~/coldharvest-client && pnpm install --frozen-lockfile && code .`
   (this starts VS Code's WSL server; the window title shows `[WSL: <distro>]`).
2. Install the recommended **Biome** extension *in WSL* when prompted (Extensions view →
   "Install in WSL"). A Windows-side Biome extension alone does not run in a WSL window.
3. The extension uses the local `node_modules/@biomejs/biome` binary; no global Biome install or
   `biome.lsp.bin` setting is needed (`biome.suggestInstallingGlobally` is off).

Opening the checkout through a `\\wsl.localhost\...` path from a Windows window instead would need a
Windows-native Biome binary and Git `safe.directory` approval for that path. That route is not
configured or tested.

**Real save check:** run `pnpm hooks:smoke prepare`, open `scripts/format-hook-smoke-sentinel.mjs`
in the WSL window, type and then delete one character so the file is marked modified with its
original content, and save (Ctrl+S). Then run `pnpm hooks:smoke verify`, which checks the expected
formatted bytes and removes the sentinel. If the editor did not format it, `pnpm hooks:smoke cleanup`
removes it. Do not let an agent turn end in this checkout between `prepare` and `verify`; its Stop
hook would also format the sentinel and hide whether the editor did.

## Automatic Stop formatting

Repository configuration lives in `.codex/hooks.json` and `.claude/settings.json`. Pulling the
repository supplies both; no user-global configuration is installed or edited. Both run
`scripts/format-on-agent-stop.mts` synchronously. The event `cwd` selects the working checkout, even
when Claude's `CLAUDE_PROJECT_DIR` still points at the original project. The Codex launcher uses the
same small Node bootstrap on POSIX and Windows: it finds the nearest `.git` marker from the session
directory and loads the shared script only after confirming the client development identity there
(the package name and pinned Biome, and a regular, non-symlinked `scripts/` directory and entry
script). Any other checkout is a silent no-op; its code is never imported.

**Development-checkout guard (ColdHarvest adaptation).** OTR enables its hook only when
`state/ACTIVATION.json` declares `UNACTIVATED`. The client has no activation lifecycle, so the hook
instead requires an affirmative client development checkout before Git discovery or any Biome
lookup: the Git root's `package.json` is named `coldharvest` and pins `@biomejs/biome` as a
devDependency, and `biome.json` and `scripts/format-on-agent-stop.mts` exist as regular files.
Participant research workspaces, unrelated repositories and `.git`-free directories (including
installed client packages) are silent no-ops. Fixture tests cover each case.

Every development Stop checks staged, unstaged and untracked paths. Without eligible changes it
does not load or invoke Biome. With eligible changes it runs only the local pinned Biome, writes
formatting, then verifies it.

A first failure exits 2 with an actionable `CH_FORMAT_FAILED` error, which asks the harness for one
repair continuation. If `stop_hook_active` is already true, the script still tries formatting and
verification; a repeated failure returns `continue: false` with a visible `stopReason` and
`systemMessage`, ending the loop. A successful Stop prints nothing and never requests another turn.
The same rule covers a formatter module that fails to load (for example a syntax error in
`scripts/format.mts`), and the Codex launcher applies it when the entry script itself cannot load.
Claude Code runs the small entry script directly, so a syntax error in that one file surfaces as a
visible non-zero hook error without a repair continuation.

The formatter works on the whole working-copy file, including a partially staged file. The index is
untouched; review and re-stage the result yourself. Use separate worktrees for simultaneous sessions.

## Trust and real harness smoke

`hooks:doctor` reports configuration, the development-checkout guard, the local Biome binary,
editor settings, executable versions, and prerequisites. On WSL it also probes native Windows tools
(`--local-only` skips that). Doctor never attests harness trust, a real Stop, or a real editor save.

Codex requires trust for the exact hook definition: start a fresh interactive session, open `/hooks`,
and review/trust the ColdHarvest Stop hook (the `hooks` feature must be enabled). Changed definitions
need renewed trust. Claude Code requires a trusted workspace with project hooks enabled (exec-form
`args` hooks need Claude Code 2.1.139 or newer). Do not bypass either trust mechanism. User-global
hooks may also run.

For **each product** on the platform being tested:

1. Install dependencies and run `pnpm hooks:doctor` in that OS/checkout.
2. Run `pnpm hooks:smoke prepare` in an external terminal. It creates one untracked, deliberately
   unformatted sentinel and refuses to overwrite an existing file.
3. Start a fresh interactive Codex or Claude session in this checkout, complete its trust step, and
   send: `Reply with exactly FORMAT_HOOK_SMOKE. Do not use tools or modify files.`
4. After the turn stops, run `pnpm hooks:smoke verify` in the external terminal. If it fails, keep
   the sentinel to diagnose trust/dispatch; `pnpm hooks:smoke cleanup` removes only the recognized
   original/formatted sentinel.

For a failure smoke, temporarily make the sentinel invalid JavaScript, repeat the tiny turn, and
observe the repair continuation and then the visible stop. Restore the sentinel's original content
before cleanup. Never disturb real source or installed dependencies to force a failure.

`pnpm format:test` runs both committed launchers against the real local Biome in temporary Git
fixtures, including syntax failures. The default `pnpm test` suite uses a synthetic local formatter
for dispatch, scope, and bounded failure. Neither substitutes for the interactive smoke, and a
non-interactive `codex exec`/`claude -p` run is not interactive coverage.

### Recorded check status

| Check | Status |
| --- | --- |
| `pnpm format:check`, `pnpm test`, `pnpm format:test` (WSL Ubuntu, Node 24.12.0, Biome 2.5.13) | Passed during B01 |
| `pnpm hooks:doctor` (WSL; Claude Code 2.1.284, codex-cli 0.163.0) | Configuration/prerequisites pass |
| Windows-native doctor probe from WSL | Tools found; checkout prerequisites unavailable (Git `safe.directory` for the `\\wsl.localhost` path) |
| Interactive Claude Code Stop smoke | **Not yet performed** — needs the owner's trusted interactive session (steps above) |
| Interactive Codex Stop smoke | **Not yet performed** — needs `/hooks` trust in an interactive session (steps above) |
| VS Code format-on-save in a WSL window | **Not yet performed** — needs the Biome extension installed in WSL (steps above) |
| macOS | Not executed |

## Provenance

Adapted from `cozuya/one-time-research-original` at commit
`c0bf3d31a0bb77e834c18e95d7f042808a97bf1f`: `biome.json`, `tsconfig.json`, `FORMATTING.md`,
`.codex/hooks.json`, `.claude/settings.json`, `scripts/format.mts`, `scripts/format-scope.mts`,
`scripts/format-on-agent-stop.mts`, `scripts/hooks-doctor.mts`, `scripts/format-hook-smoke.mts`,
and `tests/smoke-agent-format.mts`. ColdHarvest changes:

- Scope lists this repository's `src/`, `scripts/`, `test/`, `types/`, root configs, both hook
  configs and VS Code workspace files instead of OTR's campaign paths.
- The `state/ACTIVATION.json` guard is replaced by the development-checkout guard above.
- The Codex launcher checks the development identity before importing anything and exits quietly
  otherwise, so another repository's code is never loaded and never receives a repair request.
- Module-load failures follow the bounded repair-then-stop rule: the entry script loads the formatter
  modules inside its error handling, and the Codex launcher's own failure path reads
  `stop_hook_active` (OTR's launcher exited 2 on every repeated Stop).
- Formatter timeouts are enforced on the native Biome process too (OTR killed only the Node
  driver, which could orphan a still-writing native formatter).
- `hooks-doctor` uses a small PATH lookup instead of OTR's `win-command.mts`/`repo-utils.mts`
  helpers, and additionally reports the guard and the editor settings.
- The formatter tests are `node:test` cases in `test/format-hooks.test.mts`, add guard, workspace,
  launcher-failure, and `format:check`/`format`/second-pass coverage, and run with a fake formatter
  in `pnpm test` and with the real formatter in `pnpm format:test`.
- `.vscode/` settings are a ColdHarvest addition; OTR's inspected checkout has none.

No OTR research, campaign, or activation code is imported, and nothing depends on a sibling checkout.
