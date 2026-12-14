# Selected attempts: `ch run` and `ch target`

**Who may use them.** From go-v2.39 (HW1) `run` is open to every participant and listed in `--help`; `target`
stays admin-only (go-v2.31) and unlisted, and a participant who tries it is told, in one line, to use `ch go` (or
`ch go --choose` to pick a candidate). Before anything is allocated, `run` reads the service's run preview: earlier
attempts on the current statement by this configuration of current models, a proof on record, and a 5-star rating.
A proof on record starts nothing. With any other warning an interactive terminal asks "Run anyway?" (default No);
outside one a repeat is only warned about and a 5-star problem is not started. A `go --choose` switch to another
candidate starts its run without a preview and prints the service's start-time warnings (go-v2.30/31) as they come.

Client half of [server #41](https://github.com/cozuya/coldharvest/issues/41) (spec #38). The server's
[`docs/selected-attempts-operator.md`](https://github.com/cozuya/coldharvest/blob/ca785fcda57c38b7bb12c77819429fce324d1ab1/docs/selected-attempts-operator.md)
(at the pinned server commit)
is the owner's operation sequence: backup, migration 0010, staged resolver and v6 policies, activation and
rollback. Each step there is labelled by its effect. This page covers what the client does and how it is
qualified. Full qualification is the owner's (`pnpm test:qualify`).

## Commands

- `ch run <problem>`. The problem is a catalog number, `CH-<n>` or a problem ID. The command first shows the
  problem and the owner's recent attempts, read-only and without a provider call. Each attempt is listed with its
  result kinds and review states, and the results workspace this account's journal created for its run. The
  command then journals one exact start and runs the shared driver: a fresh prior-resolution screen, then one
  initial solve per enabled provider and the required critiques. An unknown or hidden problem starts nothing. A
  blocked problem is recorded as refused, with no model call. A screen that finds a prior resolution stops the
  attempt. No other problem is ever attempted.
- `ch target` needs an interactive terminal. It checks the invocation directory, then opens the multiline editor,
  ported from `one-time-research-original@4149fef`. Enter adds a line, Ctrl+D submits, Ctrl+U clears and Ctrl+C
  cancels. Pasted bytes are kept exactly, up to the 32 KiB contract limit. While editing, the editor shows one
  sliding row. After Ctrl+D (and after No → edit → resubmit) the client prints `Submitted (N lines, B bytes):` and
  the exact text before any request, rendered like a proposal: control and format characters become visible tokens,
  and indentation and line breaks are kept. LF, CRLF and CR (common in terminal pastes) all end a line, and a CR is
  also shown as a token. The echo shows at most 40 lines and 4,000 terminal cells (a tab counts to its 8-column
  stop), followed by "(K more lines not shown; the full text was submitted.)" or "(The rest of line L … not shown;
  …)"; the caps never shorten what is sent. The exact text is journaled with the first request. The server's
  resolver runs on the default provider's capped screen route. The client verifies the proposal digest and then
  shows the proposal exactly, with indentation and line breaks kept.
  - **Yes** confirms that exact proposal and enters the shared driver. Yes is never preselected.
  - **No** reopens the last submitted text for editing.
  - **Decline** withdraws the target.
  - Without a terminal, the target waits unconfirmed for `ch resume`. Nothing is screened or solved before Yes.
- `ch resume` and `ch sync` work for both commands. A lost reply is replayed under its original key. A decision
  that was sent but never accepted is refused on replay and asked again. A provider outcome is never repeated: a
  known result is delivered, and an uncertain one stays unresolved.
- **Resolver failure (go-v1.8, #46).** When a go-v1.8 target's resolver call ends without a proposal, `ch target`
  (in the same command) or `ch resume` offers:
  - **Restart**, only after a definite failure (for example, output that broke the contract): the same retained
    description is resolved again as a new submission (at most 8 in all). The text is never retyped.
  - **Withdraw**, after a definite failure or an uncertain call: the target ends without attempting anything.
    An uncertain call is never repeated; a late result is only retained.
  - **Later**, the preselected choice: the target stays paused and nothing is sent.

  Without a terminal nothing is chosen, and the paused target waits as before. go-v1.7 targets keep their
  behavior; the server offers recovery only to go-v1.8 and go-v1.9 plans.

## Compatible revisions

- The go-v1 code described here uses the go-v1.10 module (SHA-256 of its own artifact
  `59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a`, from server `6d6981e`, #54) and advertises it
  for new starts. Since server #50 B04b the installed package is `vendor/coldharvest-contracts-go-v2.1.tgz`, which
  ships that module unchanged; the go-v1.10 tarball is a retained receipt. go-v1.4–v1.9 plans resume under their own revisions.
- New `go`, `run` and `target` starts need the server's `coldharvest.local-models.v9` policy. Under v5–v8 the
  server refuses a go-v1.10 start, which authorizes nothing, and the next `ch target` restores the text. go-v1.8 and
  go-v1.9 targets keep their recovery (Withdraw, or Restart after a definite failure); go-v1.10 targets have the same
  recovery, offered for a settled resolver failure too.
- **go-v1.10 definite failures (#54).** A delivered output that fails a named contract check, or an observed output
  or reasoning budget stop, is sent as a settled `failed` receipt with its evidence: the bound native terminal, or the
  API provider's completed response with its request ID and output usage. A `run` or confirmed `target` screen or
  preparation then ends the attempt with `ended` (`screen_failed` or `preparation_failed`) and its evidence kept; a
  `go` search uses its next authorized cycle. Nothing is redispatched, and an uncertain call still reconciles first.
- **Closing a stranded attempt (#54).** A go-v1.4–v1.10 invocation whose non-laned step (a scout, screen,
  preparation or pre-go-v1.8 resolver) was reported `interrupted` has nothing left to reconcile. `ch resume` explains
  why it is stuck and, in an interactive terminal, asks whether to close it ("Leave it as it is" is preselected).
  Closing is journaled and sends `close_interrupted_attempt`; no provider is called and the step is never repeated.
  A `go` or `seed` search then continues with its next authorized cycle, a `run` or confirmed target ends with `ended`
  (`attempt_closed`), and a pre-go-v1.8 target is withdrawn. A lost reply is replayed by the next `resume`, even
  without a terminal. Without a terminal nothing is closed and `resume` says how to choose. Only the account's latest
  invocation can be closed or resumed; a go-v1.8+ resolver keeps its own Restart or Withdraw.
- **Model-facing rules (go-v1.10).** A v7 preparation's grammar carries the description of every inventoried rule that
  applies to the fields it offers (a resolver is never asked for material leads), plus the contract's material-lead
  grammar: a resolving lead needs `full_text` and a comparison. Measured union-typed parameters
  per request stay within the Anthropic strict limit of 16:

  | Role | Before go-v1.10 | go-v1.10 |
  | --- | --- | --- |
  | scout, quick screen | 10 | 13 |
  | novelty | 11 | 13 |
  | target resolution | 12 | 12 |
  | solve | 1 | 1 |
  | critique | 0 | 0 |

  Every grammar acknowledged under an older revision keeps its exact bytes. A breaking output is still rejected
  locally (`test/go-v1.10-rules.test.mts`), named by its contract sentence. A source URL is named by the client's own
  sentence, and the control-file path rule, which has no contract sentence, is named by its field. The server's declared-evidence checks on a
  material-lead screen are stated in the description and enforced centrally.
- **Native joint budgets.** Under v9 an Anthropic subscription screen or resolver has one budget for output and
  reasoning together (8,192 and 16,384), because Claude Code reports no separate reasoning. A stop names it: "one
  8,192-token budget for output and reasoning together".
- Under v7 and v8, an OpenAI API-key screen or resolver runs at effort `low` with one provider output cap covering
  reasoning and answer (8,192 for a screen, 16,384 for a resolver). The client accepts that route only as the
  go-v1.8 contract admits it, and never reports it as disabled thinking.
- Coupled and packaged qualification run only against the server commit pinned as `COUPLED_SERVER_COMMIT` in
  `test/helpers/coupled-server.mts`. That pin is the final server head.

## Anthropic API key (go-v1.8, #46 B10)

**Owner steps to enable it.** Each is described in the server's `docs/selected-attempts-operator.md` (go-v1.8 update):
1. Build the v7 models file with the Anthropic API-key routes switched on. In the documented
   `v7ModelPolicyDraft` script, the two switch arguments are OpenAI then Anthropic: `true true` enables both API-key
   routes, `false true` only Anthropic's.
2. Check, stage and activate that v7 policy once, after the go-v1.8 client is installed.
3. Each participant runs `ch setup`, chooses **API key** for Anthropic and pastes the key (stored only in the
   protected local store, never echoed). When more than one provider is enabled, setup also asks for the default.

**What runs.**
- **Screens and the `target` resolver:** the approved route, unchanged: `claude-haiku-5-5` at effort `low`, thinking
  disabled, the provider's own output cap and zero reasoning.
- **Preparation, solves and critiques:** the policy's API-key models. API-key solves have no native computation (#25).
- **Retrieval:** hosted web search and web fetch, within the pinned search and fetch caps.

**Failures are named and nothing is repeated:**
- Reaching the provider token cap: "stopped (reported output-token budget exceeded)".
- `max_uses_exceeded` from a hosted tool: "stopped (tool-call limit reached)". The stream's unread tail cannot be
  verified credential-safe, so its raw bytes stay quarantined in the local cache (never archived) and the command ends
  resumable. `ch resume` then offers Withdraw for a target.
- Either way, a go-v1.8 target's resolver offers recovery (Withdraw, or Restart after a definite failure), and the
  call is never repeated.

## Qualification evidence

These tests run against the real Fastify app and an isolated Mongo, with synthetic providers:

- `test/coupled/selected-run.test.mts`
- `test/coupled/selected-target.test.mts`
- `test/coupled/selected-recovery.test.mts`
- `test/coupled/target-recovery.test.mts` (go-v1.8 restart and withdraw, joint-cap OpenAI API-key resolver)
- `test/coupled/anthropic-api-key.test.mts` (`ch setup` with an Anthropic key; `run` and `target` over the Messages API emulator)
- The go-v1 packaged gate (`test/coupled/installed-selected.test.mts`) was removed when the installed commands
  moved to go-v2 (server #50 B06): the installed CLI no longer speaks go-v1. See
  `docs/local-research-development.md`.

Unit tests:

- `test/multiline.test.mts`: the editor, including real-PTY cases;
- `test/target.test.mts`;
- `test/selected.test.mts`.
