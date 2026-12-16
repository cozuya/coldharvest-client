# ColdHarvest

`coldharvest` (`ch` for short) puts your own Claude or ChatGPT subscription to work on open mathematics problems and
publishes the research at [coldharvest.io](https://coldharvest.io).

- **With Node.js:** `npm i -g coldharvest`
- **Without Node.js:** download the standalone binary for Linux or macOS from the
  [latest release](https://github.com/cozuya/coldharvest-client/releases/latest).

## What it does

ColdHarvest picks a catalogued open problem in the fields you choose and checks that it has not already been solved.
Independent models then attempt it and critique each other's work, and the results are written to a folder on your
machine. Everything a run produces is published at coldharvest.io for anyone to read and build on.

## Requirements

What you need:

- Claude Code or Codex, or both, which ColdHarvest works through (`coldharvest setup` offers a guided install);
- Linux or WSL2 with Bubblewrap and `prlimit` (Debian and Ubuntu: `sudo apt install bubblewrap util-linux`), or
  Apple silicon macOS with the developer tools (`xcode-select --install`). Where the sandbox cannot start, solves still
  run, without computation, and the run says so;
- Node.js 24.12 or later, for the npm install;
- for `verify` only, the Lean toolchain, which `coldharvest verify` installs itself after asking (about a 5 GB
  download, 11 GiB on disk; a fresh macOS install needs 21 GiB free), on Linux x86_64 (including WSL2) or Apple
  silicon macOS.

Model use is paid through a subscription signed in to that tool or an API key.

## Install

With Node.js:

```sh
npm install -g coldharvest
```

This also adds the short name `ch` (`ch go`, `ch login`) when no other program already uses it. npm 11 may warn
that the package's install script is not covered by `allowScripts`; the shortcut is still made.
`coldharvest alias status` says whether it was, and `coldharvest alias install` adds it later. `coldharvest` always
works. To try it without installing, run `npx coldharvest go`.

Without Node.js: the [latest release](https://github.com/cozuya/coldharvest-client/releases/latest) has a standalone
archive for Linux (x64, arm64) and macOS (Apple silicon) that carries its own Node.js. On Windows, use WSL and the
Linux archive. Download the archive for your machine and `SHA256SUMS` into one folder. In that folder, set `archive`
to its name (`coldharvest-0.1.15-linux-x64.tar.gz`, `coldharvest-0.1.15-linux-arm64.tar.gz` or
`coldharvest-0.1.15-darwin-arm64.tar.gz`) and run the rest; nothing is extracted unless that archive's checksum
matches. A release can be published before its macOS archive is built: it then says so, and on a Mac you install with
npm until the archive is attached.

```sh
archive=coldharvest-0.1.15-linux-x64.tar.gz
grep " $archive\$" SHA256SUMS | { if command -v sha256sum >/dev/null; then sha256sum -c -; else shasum -a 256 -c -; fi; } &&
  mkdir -p ~/.local/share ~/.local/bin &&
  tar -xzf "$archive" -C ~/.local/share &&
  { case $(readlink ~/.local/bin/coldharvest) in "$HOME"/.local/share/coldharvest-*) rm ~/.local/bin/coldharvest ;; esac; } &&
  ln -s ~/.local/share/"${archive%.tar.gz}"/bin/coldharvest ~/.local/bin/coldharvest
```

`~/.local/bin` must be on your PATH. Only a link to an earlier archive is replaced; any other `coldharvest` there
stops the steps. For the short name, if `command -v ch` prints nothing, run
`ln -s ~/.local/bin/coldharvest ~/.local/bin/ch`: it follows the `coldharvest` link, so it needs no change when you
update. To update, run the same steps with the newer release's archive, then remove the older version's folder
from `~/.local/share`. A `ch` you linked to a version's folder before goes with it: link it again as above. The archives are unsigned: if macOS says it cannot check the app for malicious software, run
`xattr -dr com.apple.quarantine ~/.local/share/coldharvest-0.1.15-darwin-arm64` once. The guided install of Claude Code
or Codex in `coldharvest setup` uses npm; without it, install them with their own installers first.

## First run

```sh
coldharvest go
```

The first run shows one notice, then asks which provider access to use and which fields to work in. Continuing past
the notice accepts the [Terms of Use](https://coldharvest.io/terms) and the
[Privacy Policy](https://coldharvest.io/privacy).

Until you create an account at coldharvest.io and run `coldharvest login`, you run as a guest: your runs are public
and shown as "anonymous", and guests have a smaller storage quota. `novelty`, `verify` and `publish` need you to sign
in first. Signing in on the same install offers to move its guest runs to your account; finish or close an open
guest run first.

To work on a problem you choose instead, name it: `coldharvest run CH-12`.

## Commands

| Command | What it does |
| --- | --- |
| `go [path]` | Choose the next open problem in your fields, then screen, solve and critique it. |
| `run CH-N` | Work on a problem in the catalogue. Press Enter to continue or add an idea with `--hint`. Use `--fresh` to skip earlier work and subfield lessons. |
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

## Where results go

Each attempt writes a results folder, `coldharvest-<CH-number>-<run>`, in the directory you ran the command from (or
at the path you give `go`). `coldharvest sync` restores missing files from the published record; files you changed are kept and reported, not
overwritten.
The same research is public at coldharvest.io.

## Privacy

ColdHarvest runs on your machine and reaches the models through your own Claude Code or Codex session, or your API
key; the provider (Anthropic or OpenAI) processes the model inputs as it does for any other use of your account.
Your provider credentials and API keys stay on your machine and are never sent to ColdHarvest. ColdHarvest keeps its
local state in your config and state folders.

Everything a run uses and produces is archived at coldharvest.io and public, including its exact prompts and model
inputs and any hint, hint file or target description you give. Runs are permanent. See the
[Privacy Policy](https://coldharvest.io/privacy) and the [Terms of Use](https://coldharvest.io/terms).

## Reporting a problem

[Open an issue](https://github.com/cozuya/coldharvest-client/issues/new/choose) with what you ran, the version
`coldharvest --version` prints, what happened, and the request ID if one was printed. Don't paste API keys or files
from your ColdHarvest state folder. This repository does not accept pull requests; see
[CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache-2.0 ([LICENSE](LICENSE), with [NOTICE](NOTICE) for the bundled contract artifact). Building from source is
described in [docs/development.md](docs/development.md).
