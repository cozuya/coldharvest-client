# Bounded development evidence

`node scripts/evidence.mts` is source-only. It copies a completed command/API capture
into a fresh private artifact directory, hashes the exact bytes, and prints at most
4,096 UTF-8 bytes / 40 lines. The raw artifact and JSON receipt paths and raw SHA-256
stay visible (paths are escaped verbatim; avoid secrets in directory names). Long fields, lines or views carry explicit truncation markers.

Capture the original command's exit status separately; a successful redirect or
logging command is not its status. For example, from the client checkout:

```sh
# Use an existing run-owned 0700 directory outside the product checkout.
gh api repos/cozuya/coldharvest-client/issues/22 > "$RUN/issue.json" 2> "$RUN/issue.stderr"
api_exit=$?
node scripts/evidence.mts --input "$RUN/issue.json" --run-dir "$RUN" \
  --kind github --exit-code "$api_exit" --field /number --field /state --field /title
node scripts/evidence.mts --input "$RUN/issue.stderr" --run-dir "$RUN" \
  --kind tests --exit-code "$api_exit"
```

GitHub's default fields are `/number`, `/title`, `/state`, `/html_url`. `json` requires
explicit RFC 6901 pointers; arrays use numeric segments. Select scalar child fields
rather than dumping objects. `review`, `diff` and `tests` provide an excerpt, not an
acceptance verdict or a complete test-count parser. The same exported capture/view
functions support owned workflow tools without shell parsing. A larger rendering budget
does not extend the 40-line text capture excerpt; use the raw artifact for later lines. Always retain stderr
as well as stdout when both contain diagnostics. Redirect large API responses to
private files before asking an agent to inspect them.

Missing fields, unknown/nonzero command exit, unreadable/changed inputs, invalid UTF-8,
malformed JSON and records larger than the 8 MiB selection limit are named. Selected
JSON numbers are unavailable if JavaScript rendering would change their original
literal, including rounding, overflow, `-0` or noncanonical spelling such as `1.0`.
The exact literal remains in the raw artifact; canonical numbers and string IDs stay visible. The CLI
returns nonzero for these incomplete/failed evidence states. Complete raw bytes are
retained even when selection is unavailable; failed reads retain the partial capture
explicitly labelled incomplete. A truncated view can have exit zero because capture
and selection succeeded; its marker still requires inspecting raw evidence before
review acceptance. Inspect full reviewer reports in bounded chunks and account for
every reviewer. No summary can substitute for that gate.

Receipts record the observed Git HEAD/tree and whether the worktree is dirty. Hidden index
flags (`assume-unchanged` or `skip-worktree`) also mark it dirty, even when ordinary Git status
is empty. This is Git checkout metadata, not a claim that ignored files or clean-filtered bytes
match the committed tree. Receipts
**do not identify uncommitted content or prove qualification**. Record the candidate's
complete tree separately before and after review. Source identity verification and
CI observation build on this capture layer; see the [observer procedure](ci-observer.md).

Private raw data remains lossless and may contain secrets; do not publish it. Visible
views redact sensitive field names, known GitHub/OpenAI-style tokens, HTTP Bearer/Basic credentials and PEM private keys,
and escape terminal controls. A text capture (or selected string) containing a sensitive
assignment or recognized credential pattern is withheld as a whole, including
nested/escaped JSON, styled logs and multiline literals; the tool does not guess
where an arbitrary secret value ends. Redaction sets the omission flag and displays
the same explicit omission marker as other incomplete views.
Credential flags (including quoted/serialized arguments), bracketed assignments and URL
userinfo are recognized. Terminal controls and recognized serialized character escapes
cause conservative withholding before inspecting any control payload. Use unstyled
selected metadata for colored logs. Invisible Unicode characters are rendered as visible
escapes using the client's shared terminal renderer.
Use selected JSON metadata when a withheld text preview is insufficient. Known numeric
usage counters in unstyled text remain visible; a sensitive parent field still takes precedence. This is conservative assistance, not a
sanitizer for arbitrary private prose. Select only the fields needed and inspect
before sharing. Artifact directories must already be private and owned; the tool does
not change existing permissions, overwrite artifacts, execute input, dispatch CI,
install a client or modify repository state. The package allowlist excludes this
script, tests and receipts.
