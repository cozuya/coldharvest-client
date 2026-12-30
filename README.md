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
- for `verify` only, the Lean toolchain, which `coldharvest verify` installs on first use (about a 5 GB
  download, 11 GiB on disk; a fresh macOS install needs 21 GiB free), on Linux x86_64 (including WSL2) or Apple
  silicon macOS.

Model use is paid through a subscription signed in to that tool or an API key.

## Install

**If you have npm**, paste this into a terminal, then run `coldharvest go`:

```sh
npm install -g coldharvest
```

The first command also adds the short name `ch` (`ch go`, `ch login`) when no other program already uses it.
`coldharvest alias status` says whether it was, and `coldharvest alias install` adds it later. `coldharvest` always
works. To try it without installing, run `npx coldharvest go`.

**No npm?** Find your computer below and paste its lines into a terminal. They download ColdHarvest, which carries its own
Node.js, and start it.

### Mac (Apple silicon: M1 or newer)

Open Terminal: press ⌘ and Space, type `Terminal`, press Enter. If you've never used Apple's developer tools, run
`xcode-select --install` once. Then paste:

```sh
mkdir -p ~/.local/share ~/.local/bin &&
  curl -fL https://github.com/cozuya/coldharvest-client/releases/download/v0.1.35/coldharvest-0.1.35-darwin-arm64.tar.gz | tar -xz -C ~/.local/share &&
  ~/.local/share/coldharvest-0.1.35-darwin-arm64/bin/coldharvest --version &&
  ln -sf ~/.local/share/coldharvest-0.1.35-darwin-arm64/bin/coldharvest ~/.local/bin/coldharvest &&
  ~/.local/bin/coldharvest go
```

A release can be published before its Mac archive is built: it then says so, and until it is there you install with npm.

### Linux, or Windows with WSL

On Ubuntu or Debian, run `sudo apt install bubblewrap util-linux curl` once. Then paste:

```sh
mkdir -p ~/.local/share ~/.local/bin &&
  curl -fL https://github.com/cozuya/coldharvest-client/releases/download/v0.1.35/coldharvest-0.1.35-linux-x64.tar.gz | tar -xz -C ~/.local/share &&
  ~/.local/share/coldharvest-0.1.35-linux-x64/bin/coldharvest --version &&
  ln -sf ~/.local/share/coldharvest-0.1.35-linux-x64/bin/coldharvest ~/.local/bin/coldharvest &&
  ~/.local/bin/coldharvest go
```

On an ARM computer, write `linux-arm64` in place of `linux-x64` (three times).

Next time, start it with `~/.local/bin/coldharvest go`, or with `coldharvest go` if `~/.local/bin` is on your PATH. For the
short name, if `command -v ch` prints nothing, run `ln -s ~/.local/bin/coldharvest ~/.local/bin/ch` once.

The [latest release](https://github.com/cozuya/coldharvest-client/releases/latest) has the same files to click, and
`SHA256SUMS` with their checksums. The guided install of Claude Code or Codex in `coldharvest setup` uses npm; without it,
install them with their own installers first.

### Updating

```sh
coldharvest update
```

It says what it will do, then does it: an npm install is updated with npm; a downloaded archive is replaced by the new
one, which is checked against the release's `SHA256SUMS` and started once before your `coldharvest` command points at it.
The old folder stays until you delete it. Finish or pause your open runs first; while one is working on this computer,
`update` says so and changes nothing. ColdHarvest never updates itself: when a newer version is out it asks "Update
now?" at most once a day, and only in a terminal. Versions before 0.1.34 have no `update`: install the new one with the
steps above.

## First run

```sh
coldharvest go
```

The first run shows one notice, then asks which provider access to use and which fields to work in. Continuing past
the notice accepts the [Terms of Use](https://coldharvest.io/terms) and the
[Privacy Policy](https://coldharvest.io/privacy).

Until you create an account at coldharvest.io and run `coldharvest login`, you run as a guest: your runs are public
and shown as "anonymous", and guests have a smaller storage quota. `novelty` and `verify` need you to sign in
first. Signing in on the same install offers to move its guest runs to your account; finish or close an open
guest run first.

To work on a problem you choose instead, name it: `coldharvest run CH-12`.

## Commands

| Command | What it does |
| --- | --- |
| `go [path]` | Choose the next open problem in your fields, then screen, solve and critique it. |
| `run CH-N` | Work on a problem in the catalog. Press Enter to continue or add an idea with `--hint`. Use `--fresh` to skip earlier work and subfield lessons. |
| `setup` | Choose your fields, provider access and automatic checks. |
| `login` / `logout` | Sign in with your coldharvest.io account, or sign out. |
| `resume` | Continue paused runs one at a time on the computer that started them. |
| `close` | Choose an open run to discard, then confirm. |
| `check` | Make one small call on each subscription route to check it works. |
| `novelty`, `verify` | Search for earlier work on a solve, and check it in Lean. |
| `sync` | Write or rebuild the latest attempt's results folder. |

If you know of an earlier paper, add its public DOI to the search with `coldharvest novelty CH-40 --doi 10.1234/example.1`.
Replace the example with your problem number and the paper’s DOI. The search report tells you when reviewers could only access a summary or did not cite the DOI directly.

If a check could not read a paper that you have as a PDF, run `coldharvest novelty CH-40 --update` and give it your copy.
The text of the pages you confirm goes only to the AI providers running the check; ColdHarvest never receives the file,
its name or its full text. The public check names the paper and the pages read, and its report may quote a sentence or two.
If a long paper was read only in part, run it again: the pages not read yet go first, or name your own with `--pages`.
Publishers and libraries often print a name on each page. ColdHarvest takes the email addresses it recognizes and your
own name, as your computer or git has it, out of the text; add `--hide "NAME"` for any other, such as your library's.

When signed in, you can have up to five runs open at once. `go` and `run` take the next free slot.
All runs share your subscription. A run left idle for about eight days closes automatically.
Guests can have one run open.

`coldharvest resume` continues paused runs here. Use `coldharvest close` to choose one to discard,
including any work running elsewhere. To select a numbered slot, add `--slot N` (2 or higher)
to `go`, `run`, `resume` or `close`.

### Automatic checks

In `coldharvest setup`, choose what happens when your run ends with “Solved as stated” or “Refuted as stated.”
You must be signed in and the critique must support the result. The choices stay on this computer.

- **Novelty** defaults to yes. Searching for earlier work usually takes a few minutes and uses little of your plan.
- **Lean** defaults to no. It can take an hour or more, needs a lot of memory and uses much more of your plan.
  Enabling it allows the first Lean download without another prompt.

For one `go` or `run`, use `--novelty` or `--no-novelty`, `--verify` or `--no-verify`, or one of each.
The next interactive run after sign-in asks about any choices you haven't made. With `--yes` or without a terminal,
unanswered checks stay off. `resume` keeps the run's choices.

The result is saved and the slot is free before checks start. Novelty runs first. An earlier answer skips Lean unless you
gave `--verify`. Checks use the run's named providers and the usual API key spending stop. Only one Lean check runs at a
time on this computer. If a check stops, follow the printed command. The solve stays saved.

## Non-interactive use

Scripts, CI and coding agents running on your own machine can run `coldharvest go` without a terminal. A run is the
same as in a terminal: it uses your own Claude Code or Codex session or API key, so it is billed to your own plan, and
its research is public.

- `--accept-terms` accepts the [Terms of Use](https://coldharvest.io/terms), and that everything the run uses and
  produces is public, on behalf of the person running it. Pass it only when that person has read and agreed to them.
- With `--yes` or `--json`, `go` asks no questions, even in a terminal: what only the person running it decides stops
  the command instead (below). `--yes` fills missing setup with stated defaults. It never accepts the Terms and never
  chooses providers: name them with `--provider openai` or `--provider anthropic` (repeatable), or choose them once in
  `coldharvest setup`. Naming only some of the providers your account is set up to use runs with just those, for that
  command, and changes no settings; `run` and `verify` take `--provider` too.
- `coldharvest verify CH-123 --proof Main.lean --proof Verification.lean` checks a Lean formalization you wrote: the
  main file with its proof (its last theorem is the main one), and a Verification.lean that imports it, restates that
  theorem using only Lean and Mathlib definitions, and, when it has hypotheses, proves they can all hold. It is checked
  locally with the pinned Lean and Mathlib before anything is started or spent; only the statement review is paid for.
  When a hypothesis is a published theorem with no Lean proof, add `--citations citations.json` to name where it comes
  from. The review reads the cited edition, and the result says that it rests on that theorem, never that it is a full
  proof. The file, with one entry per cited theorem (`premise` is the hypothesis's name in your main theorem; state it
  for every value, as its source does, not about a parameter of your theorem):

  ```json
  {
    "checked": "What is proved, given the cited theorem.",
    "premises": [
      {
        "premise": "hGrowth",
        "paper": "A. Author, Title, Journal 12 (1998), 1-9",
        "theorem": "Theorem 1.1",
        "edition": "arXiv v1",
        "url": "https://arxiv.org/pdf/math/9800001v1",
        "statement": "What the cited theorem says."
      }
    ]
  }
  ```

- `coldharvest verify CH-123 --hint "…"` (or `--hint-file <path>`, one text file) gives the check's proof rounds a
  hint. It is published with the check. The statement is drafted and reviewed without it, and a supplied `--proof`
  takes none.
- `--json` writes the progress to stderr and ends with one JSON summary on stdout: how the command ended (`outcome`),
  the problem, the stages, the solve lanes, the results and the next command to run. When only a person can answer,
  nothing is started and the summary says `"action": "ask_human"`: `needs_terms` carries the Terms to show them, and
  `needs_provider` the providers to choose from, and which of them are installed here. Run again with their answer.
- `coldharvest login --no-wait` prints the sign-in link and its 8-letter code and exits (`--json` prints them as one
  JSON line). Once the person approves the code in their browser, a plain `coldharvest login` finishes signing in.
  The code expires at the time it shows; an expired code is reported, not replaced, until you start another.

```sh
coldharvest go --yes --provider anthropic --json
```

### From a web agent

A web agent, an AI agent working in its own hosted environment, can run ColdHarvest for you only where that
environment already has Codex or Claude Code signed in, at a version ColdHarvest supports, on Linux with a terminal and
Node.js 24.12 or later. Many agent environments ship neither, or one ColdHarvest cannot use. ColdHarvest uses whichever
is signed in there, billed to that person's plan, unless their ColdHarvest setup chose an API key for that provider
instead.

1. Sign in, so the run is credited to your account. The agent runs `npx --yes coldharvest@latest login --no-wait` and
   shows you the link and code; approve the code in your own browser; then the agent runs
   `npx --yes coldharvest@latest login`. Neither asks the agent anything. If the second one does not say
   "Signed in." (for example, the code expired first), nothing was signed in: the agent starts again from
   `login --no-wait` before going on. Without signing in, the run is a guest's: it is public and shown as "anonymous",
   and it can be moved to your account only by signing in from that same environment before it is gone.
2. The agent runs `npx --yes coldharvest@latest go --yes --json --provider openai` (`--provider anthropic` for Claude
   Code). When the summary says `"action": "ask_human"`, the agent shows you its message and waits for your answer.
   After `needs_terms` it adds `--accept-terms` only once you have explicitly agreed to the Terms of Use and to your
   research being public; after `needs_provider` it names each provider you choose with its own `--provider`. If your
   account is set up for both providers but only one is signed in there, naming that one runs with it alone; your
   settings are not changed.
3. Keep the agent's session open until the run ends. Where the environment cannot start the computation sandbox,
   solves run without computation, and the run says so.
4. At the end the agent runs `npx --yes coldharvest@latest logout`. It signs out and asks the server to end the
   session; if the server cannot be reached, it says so, and the session expires on its own. A guest who never
   signed in is asked first whether to discard its only credential, which would leave its research unclaimable for
   good: the agent answers no unless you agree.

A prompt to give the agent:

```text
Run ColdHarvest (https://coldharvest.io) for me in your terminal. It needs Linux, Node.js 24.12 or later and a signed-in Codex. Use only the ColdHarvest commands below. If Claude Code is signed in here instead of Codex, use --provider anthropic where they say --provider openai.
1. Run `npx --yes coldharvest@latest login --no-wait`. Show me the link and the code it prints, then wait until I say I have approved the code.
2. Run `npx --yes coldharvest@latest login`. If it does not say "Signed in.", show me what it printed and start again from step 1; do not go on until I am signed in.
3. Run `npx --yes coldharvest@latest go --yes --json --provider openai`. Keep this session open until it ends.
4. If the JSON summary it ends with says "action": "ask_human", show me its message and anything it lists, and wait for my answer. For "needs_terms": never add --accept-terms unless I have explicitly agreed to the ColdHarvest Terms of Use and to my research being public; if I agree, run the same command again with --accept-terms. For "needs_provider": tell me which providers it lists and which of them are installed here, then run it again with one --provider for each provider I choose; do not choose for me.
5. When it ends, show me the summary's headline, results and next command. Then run `npx --yes coldharvest@latest logout` and tell me what it printed about the server session. If it asks whether to discard a guest receipt, answer no unless I explicitly agree.
```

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

A problem with a catalog entry (its statement, status, source or a duplicate) goes through the
[Report a catalog entry](https://github.com/cozuya/coldharvest-client/issues/new?template=catalog-entry.yml) form, or
the button on that entry's page.

## License

Apache-2.0 ([LICENSE](LICENSE), with [NOTICE](NOTICE) for the bundled contract artifact). Building from source is
described in [docs/development.md](docs/development.md).
