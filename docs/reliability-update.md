# Reliability update — client #25

> Historical go-v1 update and qualification receipt. For the current two-server owner qualification
> command, required pins, retained package and exact-source receipt, use
> [test execution and qualification](test-performance.md#commands). The one-server commands below
> describe that earlier update and must not be used for the launch candidate.

Issue #25 coordinates the bounded update in
isolated client/server branches. The deliverable is paired reviewed draft PRs with owner-run
qualification pending. Round two and critic computation remain excluded.

## B01 contract checkpoint

Immutable server receipt
and [server draft PR #37](https://github.com/cozuya/coldharvest/pull/37) record the accepted source/export.

The client consumes server-owned go-v1.5 from source commit
`7dbd6961145acd6ff0f3b40a8831e005b976c6bd`, tree `953c5a273597d6d154f9adadedab27b6c3a58597`.
The pinned package is `vendor/coldharvest-contracts-go-v1.5.tgz`, 209746 bytes,
SHA-256 `11ba82571e6d70a26e490d6afe336e937c3a2c1980fca627dc12dab3c82149b2`.
The historical provenance and toolchain receipt is `vendor/contracts-source-go-v1.5.json`.
[Issue #28](compact-recovery.md) records the newer go-v1.6 contract pin, now advertised for new starts.
Server export input digest: `c9d462fe33ad95ffc3de9f1f681e56e1ff939710b3abf7c3b5a2adee294e0bfc`.
The synthetic fixture entry point is `researchReliabilityFixtures()`; no schema is copied into the client.

This checkpoint adds decoding for distinct live/final file accounting, 256-file v3 profiles,
capture provenance, trusted novelty times/current standing, and runtime capabilities.
New starts advertised go-v1.5 at this checkpoint; [issue #28](compact-recovery.md) later moved new starts to
go-v1.6. Resume advertises the retained plan revision, including go-v1.4;
old pinned profiles and pending receipts keep their original limits and bytes. Historical provider structured-output grammars keep their original retrieval fields; v3 profiles
now elicit explicit material leads (B05 below). The paired server contract checkpoint also gates
unimplemented service claims explicitly.

Historical go-v1.4 package/receipt bytes remain available for compatibility checks, alongside
go-v1.2/v1.3. Production packaging bundles only the selected current contract artifact.
A synthetic pending failure generated with the original S01 package retains live 129/final 104,
75 runtime cache files and the original 128-file profile. New parsing preserves all request fields
and the canonical computation log digest. This is not an owner-run recovery receipt.

## B03 file accounting and limits

New native solve plans use execution-profile-v3 with a 256-file bound. Historical v2 plans retain
128. Commands, time, scratch bytes and output limits are unchanged. Both native adapters count all
writable research and runtime files, including empty files and cache overhead; no path-name exemption
or global environment change is used. The staged server policy requires later owner activation.

The client retains a live observed file peak separately from final capture. Enumeration gaps are
explicit and keep the total unknown; they are not invented omitted files. Client capture timestamps
are nondecreasing sequence times, clamped to the retained live observation if the host clock rolls
back; they are not trusted service timestamps. An acknowledged partial log keeps its original gap
and remains eligible for private survivor recovery. Captured files carry their
chosen research/runtime root and original byte identity before host-path redaction. Final presence
does not certify execution. Partial evidence remains useful, while missing bytes or unaccounted
commands cannot be represented as a complete log. Legacy retained logs are not rewritten.

Terminal output identifies the limiting bound and observed value, final capture completeness, and
pending or rejected central acknowledgment. A receipt conflict does not imply a provider outage.
The paired server accepts truthful overrun failures and preserves the surviving result and existing
critique allowance without granting another solve.

## B04 snapshot provenance

New v3 results prefer retained final research capture bytes, including binary data and original
line endings. Runtime files remain in the computation archive. A conflicting model copy stays in
the full returned answer; model-only files are explicitly labeled. Public host-path redaction
records the original identity and transformation. Every origin remains execution-unverified:
final file presence does not establish what bytes a command executed. A later scratch edit cannot
replace a retained capture. Historical profiles keep their original snapshot and retry behavior.

Snapshot requests retain their exact saved body through lost acknowledgments. New manifests that
exceed entry, byte or JSON limits retain the complete output and files; B07 adds an explicit bounded selection.
The paired server verifies capture claims against the same execution's immutable computation log.
Focused synthetic native/HTTP tests cover conflicting model text, CRLF, binary data, post-capture
edits, acknowledgment loss, and reconstruction from centrally retained bytes and provenance.

## B05 novelty evidence and dates

V3 native and API request grammars require an explicit material-lead list. Older profiles keep
identical grammar (one later exception: since #46 B03, the provider grammar for `novelty` and `target_resolution`
outputs adds per-outcome branches for every profile, while an input acknowledged earlier keeps its original grammar),
and retained returned receipts are decoded without inventing evidence. An older
acknowledged preparation whose grammar differs is preserved and refused before new inference;
unknown or already returned work is never redispatched to upgrade a schema.

For a versioned v2 evidence-policy receipt, selection and handoff show service-recorded dispatch,
response and assessment times separately
from the model-reported check date. The display explicitly says receipt times do not establish
when each source was fetched. Private lead text and instructions are not printed. A retained v1 policy does not acquire an
invented empty inventory or evidence standing. Large service summaries may mark prose excerpts;
full evidence remains in the private assessment and execution archive. Incomplete
novelty checks still prevent solving, consume the existing bounded search allowance and retain
useful evidence. No new inference stage, model switch or solve permission is introduced.

The paired server's v2 private novelty policy requires full-text comparison and source attribution
for resolved material leads. Abstract-only or inaccessible material leads stay unresolved and
produce `check_incomplete`. Later papers/version chains, exact object classes and proof registries
as leads are covered in the staged instructions; owner publication/activation remains pending.
Selected synthetic native/HTTP checks cover both adapters, lost acknowledgments, exact receipt
replay, date presentation and one execution per task. They are not live novelty research.

## B06 reassessment and current standing

The source-only server operator path appends an audited assessment for an exact version/prior
identity. It cannot erase historical verdicts, reset allowances or start provider work. Current
standing is independent of result correctness, catalog status and run completion. Incomplete
standing requires authorized manual review; private inventories and reasoning are not printed.

Refresh requests the current standing explicitly. Equal workflow revisions may carry a new
assessment head; serialized reads and a journal comparison prevent a slower concurrent response
from overwriting a head another reader already observed. Frozen operation acknowledgments remain
unchanged and never replace this view. An adverse standing halts undispatched preparation and solves, while
server dispatch gates apply to every provider lane. Already issued work and its evidence remain
reconcilable.

Workspace exports append `.ch/novelty/000000000001.json` and subsequent numbered observations,
with a fixed README explaining that the largest number is the most recent export observation.
Publication attempts a fresh service read under an owned lock. A temporary service-read failure
defers this optional observation without invalidating already published research; no fresh standing
is claimed. Authorization, integrity, cancellation and storage errors remain explicit. Repeated
exports of an unchanged head and freshness label preserve the existing observation bytes and time.
Files retain only assessment/version/
prior IDs, verdict, service record time and a labeled client observation time. Private reasons,
leads, evidence refs and operator identities are excluded. No empty inventory is presented as proof
of resolved uncertainty. A retired target is labeled `historical_retired_target`, because the
workflow endpoint cannot refresh that earlier version independently. Original proof files, research
outputs, earlier observations and the workspace manifest remain immutable. An interrupted
publication keeps staging files. A leftover lock produces a specific `publication_locked` error naming
`.ch/novelty/publication.lock` and its recorded process ID when readable. Confirm the writer has stopped,
remove only that lock, then retry `sync`. PID absence is diagnostic, never automatic removal authority.

## B07 runtime input, command evidence and readable exports

New v3 native solve preparations probe `python3 --version` and `python --version` without
inference, shell aliases or installation. The bounded probes use a restricted environment.
The server-owned runtime component records client-probe provenance, available commands,
preference and observation time in the exact acknowledged private user input. It is a claim
about the preparation environment, not independent server certification. A retry of an
acknowledged input restores its original component and timestamp without probing again;
older acknowledged inputs remain byte-for-byte unchanged. API tasks and critiques do not
acquire solve computation or runtime metadata.

Capture still counts every writable file against its pinned budget. Within the explicit
archive capacity, v3 capture retains research-root files before runtime-root files. Public
exports classify files only from a service-bound computation log and its capture provenance.
New runtime-root attachments appear under `runtime/<task>/artifacts`; old exported paths
remain immutable. Legacy unclassified files stay available without invented provenance.

Readable `.ch/commands` summaries label truncated command prefixes, complete public command
length/hash after host-path tokenization, missing durations and output truncation. They identify the execution's authorized
private raw archive where full command text may be retained; the public bounded log does not
certify its availability. Original private command identities may differ from the public hashes. Final captured files never certify executed byte identities.

Named snapshot files remain ordinary readable files. New snapshots reuse the same execution's
public capture artifacts; existing journaled upload labels and frozen manifests take precedence.
When long paths/provenance exceed the manifest capacity, a deterministic bounded snapshot keeps
its result plus selection metadata listing every omitted logical entry and artifact reference.
All file bytes and the full computation log remain centrally retained. Selection omissions do
not become capture omissions or model-returned claims.

Immutable `.ch/exports/<sha256>.json` indexes preserve every public logical artifact/snapshot
reference, provenance, access classification and actual byte path. Only new redundant artifact
copies within one task and classification share a physical copy. Named snapshot files and
previously published duplicates remain unchanged; aliases retain SHA-256/byte length for
verification. Private artifacts remain in the account archive. No database storage migration
or cross-task/access deduplication is performed.

B08 focused installed recovery checks pass for pinned128/live129/final104 and new256/live257/final104,
including disappearing runtime files, lost acknowledgments, restart, transfer-only reconstruction,
default-no unknown-work handling and explicit synthetic abandonment before the remaining critique.
The 256-file bounded-snapshot check retains every computation file in critique context.
The issue #25 closeout receipt records the final paired source identities and accumulated-review
acceptance. Full owner qualification remains pending until exact-source receipts are supplied.
No installed client, owner invocation, live policy or database is changed by this checkpoint.
Invocation 10 remains readable and must never redispatch.

## B08 qualification and recovery procedure

The final issue #25 handoff binds the two candidate commits/trees, the original review bases,
immutable contract digest, migration0008 canonical checksum/file digest and any retained candidate
package. Until that receipt exists, intermediate batches are not installation candidates. A package
from focused tests is **not qualified**. Neither the agent nor the draft PR status supplies owner
full qualification.

Use clean isolated checkouts of those exact candidate commits, Node 24.12+ within the repository's
supported Node 24 range, pinned pnpm, Linux with the documented native sandbox tools, Docker/Mongo,
and adequate owned scratch storage. Keep production/provider credentials outside test environments.
Install dependencies in each checkout with `pnpm install --frozen-lockfile`. In the server checkout,
the owner runs the maintained final commands serially:

```sh
pnpm format:check
pnpm typecheck
pnpm test
pnpm test:integration
pnpm format:test
git diff --check
git status --short
```

In the client checkout, set `CH_QUAL_SERVER` to the clean exact server checkout and
`CH_QUAL_ARTIFACTS` to a new absolute directory under an existing owned private parent:

```sh
COLDHARVEST_TEST_SERVER_ROOT="$CH_QUAL_SERVER" \
COLDHARVEST_TEST_ARTIFACTS="$CH_QUAL_ARTIFACTS" pnpm test:qualify
git diff --check
git status --short
sha256sum "$CH_QUAL_ARTIFACTS/packed.json"
```

Expected results: all maintained checks pass, only documented platform-specific skips are accepted,
disposable databases/workspaces are cleaned, and both source trees stay clean. Record full logs,
exit statuses and every skip alongside exact commits/trees and the retained `packed.json`/tarball
SHA-256 values. The qualification runner builds its own package; an inherited test-package path
cannot substitute. Do not assign an earlier candidate tarball's hash to this newly built artifact.
Failures leave evidence for diagnosis and do not qualify the package.

After qualification and a separate installation approval, install the **retained qualified bytes**
from the matching client source checkout. `CH_QUAL_RECEIPT_SHA` is the approved digest of the actual
retained manifest. An optional absolute `--prefix` selects an explicitly approved installation prefix:

```sh
node scripts/install-qualified.mts --receipt "$CH_QUAL_ARTIFACTS/packed.json" \
  --receipt-sha256 "$CH_QUAL_RECEIPT_SHA"
```

This validates the manifest, tarball and package contents without repacking. `pnpm install:local`
builds a new package and is not an exact-qualified-artifact installation. Preserve existing accounts,
journals, private execution caches and command ownership; do not replace the native provider CLIs.
The build remains unpublished `LOCAL DEVELOPMENT`, fixed to loopback port3030.

Before any normal-database rollout, quiesce writers and export from the server checkout matching
the **currently applied schema**, using `pnpm db:export --out /absolute/new/private/backup`.
Retain its manifest digest and matching quiescent `CH_ARTIFACT_ROOT` copy, the old checkout,
and existing owner recovery folders. Do not use the new-schema checkout to export an old-schema
database. After qualification and explicit rollout approval, the final server checkout supports
`pnpm db:migrate --dry-run`, then separately approved `pnpm db:migrate` and `pnpm db:status`.
Migration0008 is frozen at canonical checksum
`fa889c08451a6f2c582a01339c545c5bb7c592a5f16ba55fc66f349e44fcb201`
(file SHA-256 `5e8266f0941a262a88b22ce847a47b5be5dfda0dadb4ab7a8b0fa5181f0444ff`).
Compare both with the paired handoff; migrations0001–0007 must remain unchanged.
No owner backup, migration, installation or recovery was performed by these tests.

Policy rollout is independent of recovery. Historical invocations keep their old profile and 128-file
limit even after a new policy is activated. The private v2 novelty draft is retained outside Git;
its exact file digest is in the final private handoff. Check it offline with
`pnpm prompts:publish --kind novelty --version VERSION --file PRIVATE_FILE --check` in the server
checkout. After migration and separate staging approval, the same command with `--stage` records
an inactive policy. It does not move the active selector. Obtain actual staged ID/hash references
for the base model, novelty, solve harness and solver seed policies; do not substitute synthetic refs.
Use the exported pure `reliabilityModelPolicyDraft(refs, revision, { openai: true, anthropic: true })`
from `packages/db/dist/index.js`, with the same `refs` shape documented in the server's
`docs/next-version-operator.md`. This produces local-models.v4 and native solve limits of256;
keep both API routes disabled for the deferred computation rollout. Write the resulting JSON to a
new owned0600 private file, then check/stage it with `prompts:publish --kind models`.
Activation omits `--check`/`--stage` and requires its own owner approval; it is not a recovery step.

For non-inference readiness, prepare the existing receipt shape with absolute `modelsFile` and
`baseModelsFile` paths and the exact staged `modelPolicy: { id, sha256 }`. The helper validates file
hashes against those references, uses v3→profile-v2/128 and v4→profile-v3/256, and probes requested
native metadata without starting tasks:

```sh
node scripts/next-readiness.mts --policies "$CH_READINESS_POLICIES" --state "$CH_NEW_READINESS_DIR"
```

Keep its receipt private. `inferenceRequests: 0` and `liveQualified: false` are expected; readiness
is not evidence of provider funding, successful research or live model qualification. Live smoke
remains a separate authorization and issue #8 evidence gate.

### Problem 20: transfer first, critique only by explicit resume

Before acting, verify the account's latest service invocation is
`c405e7f6-3213-48d0-b7dc-cbea3994777e`, run `e5cd43bd-7698-45cf-a178-55aad44b2a3a`.
Its surviving OpenAI result is `5236a7fd-205b-4475-b8d0-e2f59fd7c335`. Compare these identities
read-only with the original private journal and service records; stop if they differ. Invocation10
is retained historical evidence and must never be resumed or redispatched. No command in this
procedure selects an older invocation for provider work.

Preserve the original Problem20 journal/cache, verified recovery folder and backup before transfer.
Keep the original 128 limit, live129/final104 counts, hashes, timestamps and request keys. The
compatibility path accepts the original truthful receipt; editing counters or replacing an input
would destroy that evidence. Confirm its previous worker has stopped and its lease is released or
expired. Do not clear another writer's lock or use a new `go` to recover this invocation.

With the installed qualified package and exact paired server running, use `coldharvest sync`
(or `coldharvest sync --path /absolute/original/recorded/workspace`) first. The explicit path must
be the journal's recorded workspace, not the owner's separate verified recovery folder.
Sync transfers retained bytes, replays exact pending terminal receipts and rebuilds readable
exports; it cannot construct a provider executor or grant a solve. If a transient transfer fails,
preserve the journal and retry the same sync after correcting the named dependency. A lost ACK
reuses the same key/body. A content/integrity conflict requires investigation, not changed evidence.

Verify central failure acceptance, complete acknowledged uploads, unchanged surviving proof bytes,
and the readable workspace's `.ch/exports` alias indexes and `.ch/commands` summaries. Legacy logs
remain unclassified where they lack explicit roots; filenames alone do not establish runtime
provenance. The full authorized private archive retains raw captures and exact prompts separately
from public exports. Readable research can be recovered even while critique remains pending.
`sync --path` also reconstructs a missing recorded workspace from retained central evidence;
preserve an existing conflicting directory and resolve that conflict explicitly before retrying.

Only after inspecting this transfer receipt and separately authorizing the outstanding provider
work, run bare `coldharvest resume`. It reconciles the same account's latest invocation, preserves
both original solve slots, and may start the existing Anthropic critique of the accepted OpenAI
result once the other solve is settled. An accepted failure receipt can still truthfully record an
unknown execution; acknowledgment alone does not settle that slot. It grants no replacement solve,
round two, critic computation or independent certification.
If the latest invocation has changed, stop; there is no argument for selecting Problem20 instead.
If work remains unknown without a retained outcome, inspect the original provider receipt/evidence.
Abandonment is a separate explicit default-no decision because that work might still be running or
billed; never confirm automatically. A late receipt remains evidence and does not reopen a slot.
