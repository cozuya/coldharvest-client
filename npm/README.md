# ColdHarvest

ColdHarvest puts your own AI subscriptions to work on open mathematics problems. The CLI picks a
catalogued open problem in the fields you choose, checks it has not already been solved, has independent
models attempt it and critique each other, and writes the results to a folder on your machine. Everything the
research produces is published at [coldharvest.io](https://coldharvest.io).

## What you need

- **Claude Code or Codex, or both.** ColdHarvest works through these command-line tools:
  [Claude Code](https://www.npmjs.com/package/@anthropic-ai/claude-code) and
  [Codex](https://www.npmjs.com/package/@openai/codex). `coldharvest setup` checks for them, offers a guided install of
  a missing one, and has you sign in to it yourself.
- **Linux, macOS (Apple silicon) or WSL2 on Windows.** WSL1 and Intel Macs cannot run the sandboxed solves. On
  Linux and WSL2, the sandbox needs Bubblewrap and `prlimit` (Debian and Ubuntu:
  `sudo apt install bubblewrap util-linux`), and installing Lean needs Git and GNU tar. On macOS, solves also need the
  system Python 3 from the developer tools (`xcode-select --install`). Where the sandbox cannot start, solves still run,
  without computation, and the run says so.
- **Node.js 24.12 or later**, for the npm install.
- **For `verify` only, the Lean toolchain**, which `coldharvest verify` installs itself on first use, after asking:
  about a 5 GB download and 11 GiB on disk (a fresh install on macOS needs 21 GiB free). Lean runs on Linux x86_64
  (including WSL2) and Apple silicon macOS, not on Linux arm64.

Model use is paid as usual: a Claude or ChatGPT subscription signed in to the tool, or an Anthropic or OpenAI API key.

## Try it

```sh
npx coldharvest go
```

The first run shows one notice, then asks which provider access to use and which fields to work in. Continuing
past the notice accepts the Terms of Use at coldharvest.io/terms and the Privacy Policy at coldharvest.io/privacy.

Until you create an account at coldharvest.io and sign in, you run as a guest: your runs are public and shown as
"anonymous", and guests have a smaller storage quota. `novelty`, `verify` and `publish` need you to sign in first.
Signing in on the same install offers to move its guest runs to your account; finish or close an open guest
run first.

To work on a problem you choose instead, name it: `npx coldharvest run CH-12`.

## Install

```sh
npm install -g coldharvest
coldharvest login     # sign in with your coldharvest.io account in the browser
coldharvest go
```

A global install also adds the short name `ch` (`ch go`, `ch login`) when no other program already uses it.
npm 11 may warn that the package's install script is not covered by `allowScripts`; the shortcut is still made.
`coldharvest alias status` says whether it was, and `coldharvest alias install` adds it later. `coldharvest`
always works.

### Without Node.js

Each [GitHub release](https://github.com/cozuya/coldharvest-client/releases) has a standalone archive for Linux
(x64, arm64) and macOS (Apple silicon). It carries its own Node.js. On Windows, use WSL and the Linux archive.
Download the archive for your machine and `SHA256SUMS` into one folder. In that folder, set `archive` to its name
(`coldharvest-0.1.15-linux-x64.tar.gz`, `coldharvest-0.1.15-linux-arm64.tar.gz` or
`coldharvest-0.1.15-darwin-arm64.tar.gz`) and run the rest; nothing is extracted unless that archive's checksum matches.
A release can be published before its macOS archive is built: it then says so, and on a Mac you install with npm
until the archive is attached.

```sh
archive=coldharvest-0.1.15-linux-x64.tar.gz
grep " $archive\$" SHA256SUMS | { if command -v sha256sum >/dev/null; then sha256sum -c -; else shasum -a 256 -c -; fi; } &&
  mkdir -p ~/.local/share ~/.local/bin &&
  tar -xzf "$archive" -C ~/.local/share &&
  { case $(readlink ~/.local/bin/coldharvest) in "$HOME"/.local/share/coldharvest-*) rm ~/.local/bin/coldharvest ;; esac; } &&
  ln -s ~/.local/share/"${archive%.tar.gz}"/bin/coldharvest ~/.local/bin/coldharvest
coldharvest login
```

`~/.local/bin` must be on your PATH. Only a link to an earlier archive is replaced; any other `coldharvest` there
stops the steps. For the short name, if `command -v ch` prints nothing, run
`ln -s ~/.local/bin/coldharvest ~/.local/bin/ch`: it follows the `coldharvest` link, so it needs no change when you
update. To update, run the same steps with the newer release's archive, then remove the older version's folder
from `~/.local/share`. A `ch` you linked to a version's folder before goes with it: link it again as above. The archives are unsigned: if macOS says it cannot check the app for malicious software, run
`xattr -dr com.apple.quarantine ~/.local/share/coldharvest-0.1.15-darwin-arm64` once. The guided install of Claude Code
or Codex in `coldharvest setup` uses npm; without it, install them with their own installers first.

## What runs where

- **On your machine:** the models run through your own Claude Code or Codex session (or your API key). ColdHarvest
  starts each step with a fresh session, writes each attempt's results folder where you run it, and keeps its
  local state in your config and state folders. Your provider credentials and API keys stay on your machine and
  are never uploaded.
- **At coldharvest.io:** the catalogue of open problems, the coordination of attempts, and the public archive.
  Everything a run uses and produces, its exact prompts and model inputs and any hint, hint file or target
  description you give included, is archived and public by default, and runs are permanent. The website does not
  show the prompts ColdHarvest supplies, but they are not confidential: they are in the client and in the run's
  archived inputs.

## Commands

| Command | What it does |
| --- | --- |
| `go [path]` | Choose the next open problem in your fields, then screen, solve and critique it. |
| `run CH-N` | Work on the catalogue problem you name. It warns first: already tried by your models, rated 5 stars, resolved, settled or unlisted, a proof on record, a flagged statement, or a duplicate. In a terminal a warning asks "Run anyway?". A repeat by your own models is not asked about when you give a hint, nor outside a terminal, where any other warning starts nothing unless you add `--yes`, which answers Yes. Press Enter to continue without a new hint, or use `--hint` to add one. `--fresh` skips earlier work and subfield lessons. |
| `setup` | Choose your fields and provider access. |
| `login` / `logout` | Sign in with your coldharvest.io account, or sign out. |
| `resume` | Continue your latest attempt after an interruption. |
| `close` | Discard your latest open attempt (asks first). |
| `check` | Make one small call on each subscription route to check it works. |
| `novelty`, `verify`, `publish` | Search for earlier work on a solve, check it in Lean, and publish a checked result. |
| `sync` | Write or rebuild the latest attempt's results folder. |

If you know of an earlier paper, add its public DOI to the search with `coldharvest novelty CH-40 --doi 10.1234/example.1`.
Replace the example with your problem number and the paper’s DOI. The search report tells you when reviewers could only access a summary or did not cite the DOI directly.

`coldharvest --help` lists every option.

## License

Apache-2.0: see the LICENSE file included in this package. Its NOTICE file covers the bundled contract artifact
(Apache-2.0, from the same author) and Zod (MIT).
